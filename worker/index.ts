import * as Sentry from '@sentry/node';
import { getEnv } from '@/lib/env';
import { checkHealth } from '@/lib/health';
import { getLogger } from '@/lib/logger';
import { startMemoryWatchdog } from '@/lib/observability/memory-watchdog';
import { getBoss, Queue } from '@/lib/queue';
import { ensureSearchIndex } from '@/lib/search/init';
import { createHealthServer, resolveWorkerHealthPort } from './health-server';
import { createHeartbeat } from './heartbeat';
import { handleChoreAutoCompleteTick } from './jobs/chore-auto-complete-tick';
import {
  type ClassifyIncomingEmailJob,
  handleClassifyIncomingEmail,
} from './jobs/classify-incoming-email';
import { handleDigestTick } from './jobs/digest-tick';
import { handleEmbedBackfill } from './jobs/embed-backfill';
import { type EmbedContentJob, handleEmbedContent } from './jobs/embed-content';
import {
  type ExtractAttachmentTextJob,
  handleExtractAttachmentText,
} from './jobs/extract-attachment-text';
import { handleNotifyJobs, type NotifyJob } from './jobs/notify';
import { handleNotifyLogSweep } from './jobs/notify-log-sweep';
import { handlePgDump } from './jobs/pg-dump';
import { handleRemindersTick } from './jobs/reminders-tick';
import { handleSearchIndex, type SearchIndexJob } from './jobs/search-index';
import { handleThumbnail, type ThumbnailJob } from './jobs/thumbnail';
import { runRemindersTick, runSearchReindex } from './monitored-jobs';
import { flushSentry, initWorkerSentry } from './sentry';

// Before main(): lib/queue.ts's boss.on('error') reports through this client,
// and getBoss() runs inside main(). Also installs the Pino -> Sentry bridge.
// No SENTRY_DSN makes this a no-op.
initWorkerSentry();

const logger = getLogger('worker.lifecycle');

async function main() {
  // Start the health server before pg-boss so that a worker wedged connecting
  // to Postgres reports unhealthy rather than being unprobeable. Until the
  // first successful beat it answers 503 `starting`.
  const env = getEnv();
  const heartbeat = createHeartbeat({
    // pg-boss 12 has no getQueueSize; getQueue is DB-backed and proves both
    // that the connection works and that the schema is intact.
    probe: async () => {
      const b = await getBoss();
      await b.getQueue(Queue.Notify);
    },
  });
  const healthServer = createHealthServer({
    heartbeat,
    checkDeps: () => checkHealth({ databaseUrl: env.DATABASE_URL, meiliUrl: env.MEILI_HOST }),
  });
  const healthPort = resolveWorkerHealthPort();
  healthServer.listen(healthPort, () => {
    logger.info({ port: healthPort }, 'worker health server listening');
  });

  const boss = await getBoss();

  await boss.work<ThumbnailJob>(Queue.Thumbnail, { batchSize: 2 }, async (jobs) => {
    for (const job of jobs) {
      await handleThumbnail(job.data);
    }
  });

  await boss.schedule(Queue.RemindersTick, '*/5 * * * *');
  // Pings REMINDERS_TICK_HEARTBEAT_URL after each tick that completes.
  await boss.work(Queue.RemindersTick, { batchSize: 1 }, async () => {
    await runRemindersTick({
      enqueue: async (job) => {
        await boss.send(Queue.Notify, job);
      },
    });
  });

  // `includeMetadata` hands the handler retryCount/retryLimit, so it can tell
  // a retryable failure (warn) from the last one (reported).
  await boss.work<NotifyJob>(Queue.Notify, { batchSize: 4, includeMetadata: true }, (jobs) =>
    handleNotifyJobs(jobs, async (data, when) => {
      await boss.send(Queue.Notify, data, { startAfter: when });
    }),
  );

  // Missed-tick recovery: process any reminders that came due during a worker
  // outage. The existing handleRemindersTick scans past-due reminders and the
  // NotificationLog unique constraint deduplicates anything already notified.
  // Failure here is non-fatal: the next scheduled tick (within 5 min) will retry.
  try {
    const result = await handleRemindersTick({
      enqueue: async (job) => {
        await boss.send(Queue.Notify, job);
      },
    });
    logger.info(
      { event: 'startup.tick.recovery', enqueued: result.enqueued },
      'missed-tick recovery complete',
    );
  } catch (e) {
    Sentry.captureException(e);
    logger.error({ err: e }, 'startup tick recovery failed');
    // Do not exit; the next scheduled tick will retry.
  }

  try {
    await ensureSearchIndex();
  } catch (e) {
    Sentry.captureException(e);
    logger.warn({ err: e }, 'search index init failed; nightly reindex will retry');
    // Do not exit. Search is eventually consistent by design (enqueueSearchIndex
    // swallows its errors; the nightly search.reindex rebuilds the index), so a
    // Meilisearch outage must degrade search rather than crash-loop the worker
    // and take every unrelated job — backups, reminders, digests — down with it.
    // This also makes the health contract honest: /api/health reports Meilisearch
    // failures without going unhealthy, which is only meaningful if the worker
    // can actually stay up in that state.
  }

  await boss.work<SearchIndexJob>(Queue.SearchIndex, { batchSize: 4 }, async (jobs) => {
    for (const job of jobs) {
      await handleSearchIndex(job.data);
    }
  });

  await boss.schedule(Queue.SearchReindex, '0 3 * * *');
  // Pings SEARCH_REINDEX_HEARTBEAT_URL after each rebuild that completes.
  await boss.work(Queue.SearchReindex, { batchSize: 1 }, async () => {
    await runSearchReindex();
  });

  // Chore auto-complete — runs hourly; completes overdue CHOREs with autoComplete=true.
  await boss.schedule(Queue.ChoreAutoCompleteTick, '0 * * * *');
  await boss.work(Queue.ChoreAutoCompleteTick, { batchSize: 1 }, async () => {
    await handleChoreAutoCompleteTick();
  });

  // Digest-tick sweeper — runs every 30 min, sends overdue + weekly digests.
  await boss.schedule(Queue.DigestTick, '*/30 * * * *');
  await boss.work(Queue.DigestTick, { batchSize: 1 }, async () => {
    await handleDigestTick();
  });

  // Notification-log sweeper — runs every 5 min, deletes stale 'queued' rows.
  await boss.schedule(Queue.NotifyLogSweep, '*/5 * * * *');
  await boss.work(Queue.NotifyLogSweep, { batchSize: 1 }, async () => {
    await handleNotifyLogSweep();
  });

  // Postgres logical backup — runs daily at 03:00 UTC.
  await boss.schedule(Queue.PgDump, '0 3 * * *');
  await boss.work(Queue.PgDump, { batchSize: 1 }, async () => {
    await handlePgDump();
  });

  // Inbound-email classifier — fired by the /api/inbound-email webhook handler
  // after each new IncomingEmail row is persisted. `batchSize: 1` because a DB
  // error after the model call propagates for a retry, and pg-boss fails EVERY
  // job in a batch when the handler throws: at 4, one email's Postgres blip
  // re-ran (and re-paid the model for) siblings that had already succeeded.
  // The batch never bought parallelism; the handler classifies sequentially.
  // `includeMetadata` hands the handler retryCount/retryLimit, so it can tell
  // a retryable failure (warn) from the last one (reported).
  await boss.work<ClassifyIncomingEmailJob>(
    Queue.ClassifyIncomingEmail,
    { batchSize: 1, includeMetadata: true },
    handleClassifyIncomingEmail,
  );

  // Ask/RAG vector indexer (Plan 4c) — fired by every entity create / update
  // / archive that produces embeddable content, and by the admin Rebuild +
  // startup backfill paths. `batchSize: 1` so we don't fan out parallel
  // Voyage calls — the free tier is 3 RPM and even paid tiers don't benefit
  // from concurrency given our small per-entity payload.
  await boss.work<EmbedContentJob>(Queue.EmbedContent, { batchSize: 1 }, handleEmbedContent);

  // Attachment text extractor (Plan 4c). Reads each uploaded attachment off
  // disk, dispatches by mime type (unpdf for PDFs, Tesseract for images,
  // direct read for text), writes back `extractedText` + flags, and chains
  // an embed-content job. batchSize: 1 because OCR is heavy.
  await boss.work<ExtractAttachmentTextJob>(
    Queue.ExtractAttachmentText,
    { batchSize: 1 },
    handleExtractAttachmentText,
  );

  // Embedding reconciliation (Plan 4c; sweep + stale scan added 2026-09):
  // deletes embeddings of deleted sources, enqueues missing ones, and
  // re-enqueues any whose text changed since they were stored. Idempotent.
  // Fired nightly, by the admin Rebuild button, and by the startup send below.
  // 03:30, clear of the 03:00 pg-dump + search.reindex pair.
  await boss.schedule(Queue.EmbedBackfill, '30 3 * * *');
  await boss.work(Queue.EmbedBackfill, { batchSize: 1 }, async () => {
    await handleEmbedBackfill();
  });

  // Startup backfill — fire-and-forget a one-shot embed-backfill at every
  // boot (and nightly, via the schedule above). With ASK_ENABLED=false it only
  // sweeps orphan embeddings (pure SQL, no Voyage call); gap-fill and the
  // stale-hash pass are gated on Ask. Safe to run unconditionally. Failure is
  // non-fatal: the nightly run and the admin Rebuild button both recover.
  try {
    await boss.send(Queue.EmbedBackfill, {});
    logger.info({ event: 'startup.embed-backfill.kicked' }, 'embed-backfill enqueued');
  } catch (e) {
    Sentry.captureException(e);
    logger.error({ err: e }, 'startup embed-backfill enqueue failed');
  }

  // Memory watchdog (Plan 4c) — Tesseract.js + Voyage batching can push the
  // worker container above its implicit memory budget on a Pi. The watchdog
  // logs a structured warning when RSS crosses 800 MB. Log-only: the Pino ->
  // Sentry bridge forwards error/fatal calls that carry an Error, not warns.
  startMemoryWatchdog({ thresholdMb: 800, intervalMs: 60_000 });

  // First beat now so the container can go healthy without waiting a full
  // interval; the interval keeps it fresh thereafter.
  await heartbeat.beat();
  heartbeat.start();

  logger.info(
    'registered thumbnail, reminders.tick + notify, search.index + search.reindex, pg-dump, notify-log.sweep, digest.tick, chore-auto-complete.tick, incoming-email.classify, embed.content, embed.backfill, attachment.extract-text jobs',
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'received shutdown signal');
    heartbeat.stop();
    healthServer.close();
    await boss.stop({ graceful: true });
    await flushSentry();
    process.exit(0);
  };
  const onSignal = (signal: string) => {
    shutdown(signal).catch(async (e) => {
      logger.error({ err: e }, 'shutdown failed');
      // Same as the startup path below: the bridged event only queues.
      await flushSentry();
      process.exit(1);
    });
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
}

main().catch(async (e) => {
  Sentry.captureException(e);
  logger.error({ err: e }, 'failed to start');
  // captureException only queues. Exiting straight away dropped this event,
  // the one a crash-looping worker most needs to send.
  await flushSentry();
  process.exit(1);
});

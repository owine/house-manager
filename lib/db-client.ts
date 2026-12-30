import {
  type ClientContract,
  definePlugin,
  ORMError,
  type TransactionClientContract,
  ZenStackClient,
} from '@zenstackhq/orm';
import { PostgresDialect } from '@zenstackhq/orm/dialects/postgres';
import { Pool, types } from 'pg';
import { assertCalendarDateWrite } from './calendar-date-guard';
import { getLogger } from './logger';
import { asCalendarDate, type CalendarDate } from './time/tz';
import { schema } from './zenstack/schema';

/**
 * Builds the database client.
 *
 * This module is deliberately a LEAF: it instantiates nothing and reads no env.
 * `lib/db.ts` builds a client at module load from `process.env.DATABASE_URL`, so
 * importing *that* from the integration harness would construct the singleton
 * before the harness has pointed DATABASE_URL at the test container -- the
 * module-load DATABASE_URL trap (see the note in lib/digests/queries.test.ts).
 * The real client, the seed script and the test harnesses import from here.
 */

const log = getLogger('db');

/**
 * Our `DateTime` columns are `timestamp` without a zone and hold UTC, and our day
 * columns are `date`. By default `pg` reads both as LOCAL time.
 *
 * ZenStack fixes that itself (`fixPostgresTimezone`), but by patching `pg`'s
 * process-wide parsers from an un-awaited `import('pg')` whose failure it
 * swallows. A bundle holding a second copy of `pg` would then shift every
 * timestamp by the server's UTC offset without an error. Parsers on our own pool
 * are in place before the first query and cannot miss it.
 */
const PARSERS: Record<number, (value: string) => Date> = {
  [types.builtins.TIMESTAMP]: (v) => new Date(`${v.replace(' ', 'T')}Z`),
  [types.builtins.DATE]: (v) => new Date(`${v}T00:00:00Z`),
};

function createPool(connectionString: string | undefined): Pool {
  const pool = new Pool({
    connectionString,
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
        (format !== 'binary' && PARSERS[oid]) ||
        types.getTypeParser(oid, format as 'text')) as typeof types.getTypeParser,
    },
  } as ConstructorParameters<typeof Pool>[0]);
  // Without a listener, Node treats an idle connection dropping (a Postgres
  // restart) as an uncaught exception and ends the process. The pool has already
  // discarded that connection and opens a new one for the next query.
  // Not `{ err }`: pg hangs the whole client off this error, key material included.
  pool.on('error', (err) =>
    log.warn(
      { code: (err as { code?: unknown }).code, reason: err.message },
      'db: idle connection lost',
    ),
  );
  return pool;
}

/**
 * The calendar-date columns are Postgres `date`, so a time component cannot
 * survive a read, but a write silently TRUNCATES one and stores the wrong day.
 * This makes that throw. See lib/calendar-date-guard.ts.
 *
 * It deliberately does NOT short-circuit in production, unlike
 * `assertCalendarDate` in lib/time/tz.ts. Every write site was fixed before it
 * landed, so a throw in prod means a genuine new bug, which we want to hear about
 * loudly rather than discover six months later as a due date that has quietly
 * walked a week forward.
 */
const calendarDateWriteGuard = definePlugin(schema, {
  id: 'calendar-date-write-guard',
  onQuery: async ({ model, args, proceed }) => {
    // upsert carries its payloads under `create` / `update`.
    const a = args as { data?: unknown; create?: unknown; update?: unknown } | undefined;
    for (const payload of [a?.data, a?.create, a?.update]) {
      if (payload !== undefined) assertCalendarDateWrite(model, payload);
    }
    return proceed(args);
  },
});

/**
 * Strips row values from database errors.
 *
 * ZenStack puts every bound parameter on the error (`sqlParams`), and Postgres'
 * `detail`, on the cause, quotes the offending row. Anything that prints an
 * uncaught error would then print email bodies and session tokens, and Next does
 * so without going through our logger. The message, SQLSTATE, constraint name
 * and parameterised SQL remain.
 *
 * This hook sees raw SQL as well as model queries. Installing one makes ZenStack
 * wrap each single write in its own transaction.
 */
const errorsWithoutValues = definePlugin(schema, {
  id: 'errors-without-values',
  onKyselyQuery: async ({ query, proceed }) => {
    try {
      return await proceed(query);
    } catch (err) {
      if (err instanceof ORMError) {
        err.sqlParams = undefined;
        err.cause = undefined;
      }
      throw err;
    }
  },
});

/** Brand a nullable `date` column. */
const brandNullable = (d: Date | null): CalendarDate | null => (d ? asCalendarDate(d) : null);

/**
 * TYPES ONLY: this plugin is never installed. It brands the calendar-date columns
 * as CalendarDate in the client's result types, so the type flows from the
 * database into the app instead of being re-asserted (or forgotten) at every one
 * of ~30 read sites.
 *
 * ZenStack refuses at runtime to redefine a real column. Nothing is lost: the
 * DATE parser above only ever yields UTC midnight.
 */
const calendarDateBrand = definePlugin(schema, {
  id: 'calendar-date-brand',
  result: {
    reminderTarget: {
      nextDueOn: {
        needs: { nextDueOn: true },
        compute: ({ nextDueOn }) => asCalendarDate(nextDueOn),
      },
    },
    warranty: {
      startsOn: {
        needs: { startsOn: true },
        compute: ({ startsOn }) => asCalendarDate(startsOn),
      },
      endsOn: { needs: { endsOn: true }, compute: ({ endsOn }) => asCalendarDate(endsOn) },
    },
    serviceRecord: {
      performedOn: {
        needs: { performedOn: true },
        compute: ({ performedOn }) => asCalendarDate(performedOn),
      },
    },
    item: {
      purchaseDate: {
        needs: { purchaseDate: true },
        compute: ({ purchaseDate }) => brandNullable(purchaseDate),
      },
    },
    system: {
      installDate: {
        needs: { installDate: true },
        compute: ({ installDate }) => brandNullable(installDate),
      },
    },
    checklist: {
      nextDueOn: {
        needs: { nextDueOn: true },
        compute: ({ nextDueOn }) => brandNullable(nextDueOn),
      },
    },
    itemVendor: {
      contractEndsOn: {
        needs: { contractEndsOn: true },
        compute: ({ contractEndsOn }) => brandNullable(contractEndsOn),
      },
    },
    systemVendor: {
      contractEndsOn: {
        needs: { contractEndsOn: true },
        compute: ({ contractEndsOn }) => brandNullable(contractEndsOn),
      },
    },
    incomingEmail: {
      aiExtractedPerformedOn: {
        needs: { aiExtractedPerformedOn: true },
        compute: ({ aiExtractedPerformedOn }) => brandNullable(aiExtractedPerformedOn),
      },
    },
  },
});

function createGuardedClient(connectionString: string | undefined) {
  return new ZenStackClient(schema, {
    dialect: new PostgresDialect({ pool: createPool(connectionString) }),
    fixPostgresTimezone: false, // see PARSERS
  })
    .$use(calendarDateWriteGuard)
    .$use(errorsWithoutValues);
}

const withBrand = (client: ReturnType<typeof createGuardedClient>) =>
  client.$use(calendarDateBrand);

export type DbClient = ReturnType<typeof withBrand>;

/**
 * The transaction-scoped client `prisma.$transaction(fn)` hands its callback.
 * Helpers that take a `tx` must use this.
 */
export type TransactionClient =
  DbClient extends ClientContract<infer S, infer O, infer Q, infer M, infer R>
    ? TransactionClientContract<S, O, Q, M, R>
    : never;

export function createDbClient(connectionString: string | undefined): DbClient {
  return createGuardedClient(connectionString) as unknown as DbClient;
}

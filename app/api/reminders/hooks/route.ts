// app/api/reminders/hooks/route.ts
//
// Public, token-scoped: the same webhook as `hooks/[token]`, with the token in
// `Authorization: Bearer <token>` instead of the path, so it never appears in
// a URL (Home Assistant logs the full URL of a failed call, and proxies log
// request lines). A missing or malformed header is 401; a well-formed but
// unknown token is the same 404 the path form gives. Export ONLY `POST`.
import { NextResponse } from 'next/server';
import { getLogger } from '@/lib/logger';
import { handleReminderWebhook } from '@/lib/reminders/webhook-handler';

const log = getLogger('reminder-webhook');

// RFC 6750 b64token, which a base64url token always satisfies. No trailing
// ` *`: Headers already trims surrounding whitespace from every value.
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

export async function POST(req: Request) {
  const token = BEARER.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token) {
    log.warn('reminder-webhook: missing or malformed bearer token');
    return NextResponse.json(
      { ok: false, error: 'Missing bearer token' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
    );
  }
  return handleReminderWebhook(req, token);
}

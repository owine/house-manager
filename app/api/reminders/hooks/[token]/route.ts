// app/api/reminders/hooks/[token]/route.ts
//
// Public, token-scoped: the path segment IS the credential. Clients that can
// send headers should prefer `hooks` with `Authorization: Bearer`, which keeps
// the token out of URLs (Home Assistant logs the full URL of a failed call).
// Export ONLY `POST`: Next's route type validation rejects other exports, and
// that fails only at `next build`.
import { handleReminderWebhook } from '@/lib/reminders/webhook-handler';

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handleReminderWebhook(req, token);
}

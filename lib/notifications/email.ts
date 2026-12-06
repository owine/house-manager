import { getEnv } from '@/lib/env';

export type EmailPayload = {
  subject: string;
  text: string;
  html: string;
};

export type SendEmailResult = { ok: true } | { ok: false; reason: string };

const DEFAULT_SENDER_NAME = 'House Manager';

// A bare `FORWARDEMAIL_FROM_ADDRESS` reaches inboxes as just the address, with
// no sender name, so give it one. A value that already has one
// (`Name <addr>`) is the operator's choice and goes out verbatim. ForwardEmail
// passes `from` to Nodemailer, which parses either form. "Has a name" means
// ends in `<addr>`, not merely contains `<`, which a quoted local part may.
const ANGLE_ADDR_AT_END = /<[^<>]+>$/;

function senderWithName(configured: string): string {
  const from = configured.trim();
  return ANGLE_ADDR_AT_END.test(from) ? from : `"${DEFAULT_SENDER_NAME}" <${from}>`;
}

export async function sendEmail(to: string, payload: EmailPayload): Promise<SendEmailResult> {
  const env = getEnv();
  const auth = Buffer.from(`${env.FORWARDEMAIL_API_KEY}:`).toString('base64');
  const res = await fetch('https://api.forwardemail.net/v1/emails', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: senderWithName(env.FORWARDEMAIL_FROM_ADDRESS),
      to,
      subject: payload.subject,
      text: payload.text,
      html: payload.html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return { ok: false, reason: `${res.status} ${res.statusText}: ${body.slice(0, 200)}` };
  }
  return { ok: true };
}

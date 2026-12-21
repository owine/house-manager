import { createHash, randomBytes } from 'node:crypto';

/** 24 random bytes → 32 base64url chars. Same generator as User.icsToken. */
export function generateWebhookToken(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * What ReminderWebhook.tokenHash stores. A plain sha256 is enough: the token is
 * 192 bits of randomness, so there is nothing for a salt or KDF to protect, and
 * a unique-index lookup on the hash gives an attacker no usable timing signal.
 */
export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

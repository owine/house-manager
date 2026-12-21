import { describe, expect, it } from 'vitest';
import { generateWebhookToken, hashWebhookToken } from './webhook-token';

describe('webhook tokens', () => {
  it('generates 32-char base64url tokens (192 bits) that differ each call', () => {
    const a = generateWebhookToken();
    const b = generateWebhookToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });

  it('hashes to a stable 64-char lowercase hex sha256', () => {
    const h = hashWebhookToken('abc');
    expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashWebhookToken('abc')).toBe(h);
  });
});

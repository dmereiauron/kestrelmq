import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DeliveriesByStatusCounts, type DeliveryStatus, verifyWebhookSignature } from './index.js';

const NOW = 1_800_000_000;
const payload = '{"orderId":"ord_1"}';
const newSecret = randomBytes(32).toString('hex');
const oldSecret = randomBytes(32).toString('hex');

function sign(secret: string, ts: number = NOW): string {
  return `v1=${createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')}`;
}

describe('PROCESSING status typing', () => {
  it('is part of DeliveryStatus and the status counts', () => {
    const status = 'PROCESSING' satisfies DeliveryStatus;
    const key = 'PROCESSING' satisfies keyof DeliveriesByStatusCounts;
    expect(status).toBe(key);
  });
});

describe('verifyWebhookSignature', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const rotated = `t=${NOW},${sign(newSecret)},${sign(oldSecret)}`;

  it.each([newSecret, oldSecret])('accepts either signature of a rotated header', (secret) => {
    expect(verifyWebhookSignature({ payload, signatureHeader: rotated, secret })).toBe(true);
  });

  it('accepts the Core split headers with a byte payload', () => {
    expect(
      verifyWebhookSignature({
        payload: Buffer.from(payload),
        signatureHeader: `${sign(newSecret)},${sign(oldSecret)}`,
        timestamp: String(NOW),
        secret: oldSecret,
      }),
    ).toBe(true);
  });

  it('enforces the default and custom tolerance in both directions', () => {
    const check = (ts: number, toleranceSec?: number): boolean =>
      verifyWebhookSignature({
        payload,
        signatureHeader: `t=${ts},${sign(newSecret, ts)}`,
        secret: newSecret,
        toleranceSec,
      });
    expect(check(NOW - 300)).toBe(true);
    expect(check(NOW - 301)).toBe(false);
    expect(check(NOW + 301)).toBe(false);
    expect(check(NOW - 301, 600)).toBe(true);
    expect(check(NOW - 11, 10)).toBe(false);
  });

  it('rejects tampered payloads, timestamps and wrong secrets', () => {
    const base = { payload, signatureHeader: rotated, secret: newSecret };
    expect(verifyWebhookSignature({ ...base, payload: `${payload} ` })).toBe(false);
    expect(verifyWebhookSignature({ ...base, signatureHeader: rotated.replace(`t=${NOW}`, `t=${NOW - 1}`) })).toBe(false);
    expect(verifyWebhookSignature({ ...base, secret: 'x'.repeat(32) })).toBe(false);
  });

  it('rejects malformed or ambiguous input', () => {
    const base = { payload, secret: newSecret };
    for (const signatureHeader of ['', sign(newSecret), `t=${NOW}`, `t=abc,${sign(newSecret)}`, `t=${NOW},v1=zz`]) {
      expect(verifyWebhookSignature({ ...base, signatureHeader })).toBe(false);
    }
    expect(verifyWebhookSignature({ ...base, signatureHeader: rotated, timestamp: NOW - 1 })).toBe(false);
    expect(verifyWebhookSignature({ ...base, signatureHeader: rotated, toleranceSec: Number.NaN })).toBe(false);
  });
});

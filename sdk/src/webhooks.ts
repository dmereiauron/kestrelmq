import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

export interface VerifyWebhookSignatureInput {
  /** Raw request body exactly as received. */
  readonly payload: string | Uint8Array;
  /** `v1=<hex>[,v1=<hex>]`, optionally prefixed with `t=<unix seconds>,`. */
  readonly signatureHeader: string;
  readonly secret: string;
  /** `X-KestrelMQ-Timestamp` value; required when the signature header has no `t=`. */
  readonly timestamp?: string | number;
  /** Maximum clock difference in seconds, in either direction. */
  readonly toleranceSec?: number;
}

export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): boolean {
  const { payload, signatureHeader, secret, toleranceSec = DEFAULT_WEBHOOK_TOLERANCE_SEC } = input;
  if (secret.length === 0 || !Number.isFinite(toleranceSec) || toleranceSec < 0) {
    return false;
  }

  const parts = signatureHeader.split(',').map((part) => part.trim());
  const headerTimestamps = parts.filter((part) => part.startsWith('t=')).map((part) => part.slice(2));
  const explicit = input.timestamp === undefined ? [] : [String(input.timestamp)];
  const [rawTimestamp, ...others] = [...headerTimestamps, ...explicit];
  // Conflicting timestamps are ambiguous, so reject them.
  if (
    rawTimestamp === undefined ||
    !/^\d+$/.test(rawTimestamp) ||
    others.some((other) => other !== rawTimestamp)
  ) {
    return false;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(rawTimestamp)) > toleranceSec) {
    return false;
  }

  const expected = createHmac('sha256', secret).update(`${rawTimestamp}.`).update(payload).digest();

  let matched = false;
  for (const part of parts) {
    const hex = /^v1=([0-9a-fA-F]{64})$/.exec(part)?.[1];
    if (hex !== undefined && timingSafeEqual(Buffer.from(hex, 'hex'), expected)) {
      matched = true;
    }
  }
  return matched;
}

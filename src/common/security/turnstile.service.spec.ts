import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { CAPTCHA_FAILED_MESSAGE, TURNSTILE_VERIFY_URL, TurnstileService } from './turnstile.service.js';

function build(secret: string | undefined): TurnstileService {
  const config = { get: () => secret } as unknown as ConfigService<EnvConfig, true>;
  return new TurnstileService(config);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('TurnstileService', () => {
  const secret = randomBytes(16).toString('hex');
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('bypasses verification when TURNSTILE_SECRET_KEY is unset', async () => {
    const service = build(undefined);
    expect(service.enabled).toBe(false);
    await expect(service.verify(undefined, '203.0.113.7')).resolves.toBeUndefined();
    await expect(service.verify('anything')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a valid token and posts secret, response and remoteip to siteverify with a timeout', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }));
    await expect(build(secret).verify('good-token', '203.0.113.7')).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TURNSTILE_VERIFY_URL);
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = init.body as URLSearchParams;
    expect(body.get('secret')).toBe(secret);
    expect(body.get('response')).toBe('good-token');
    expect(body.get('remoteip')).toBe('203.0.113.7');
  });

  it('omits remoteip when no client IP is known', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }));
    await build(secret).verify('good-token');
    const body = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as URLSearchParams;
    expect(body.has('remoteip')).toBe(false);
  });

  it('rejects with 400 when siteverify returns success=false', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: false, 'error-codes': ['invalid-input-response'] }));
    const attempt = build(secret).verify('bad-token');
    await expect(attempt).rejects.toThrow(BadRequestException);
    await expect(attempt).rejects.toThrow(CAPTCHA_FAILED_MESSAGE);
  });

  it.each([undefined, '', '   '])('rejects with 400 without calling siteverify when token is %j', async (token) => {
    await expect(build(secret).verify(token)).rejects.toThrow(CAPTCHA_FAILED_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed on non-2xx responses and network/timeout errors', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }, 500));
    await expect(build(secret).verify('tok')).rejects.toThrow(BadRequestException);

    fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    await expect(build(secret).verify('tok')).rejects.toThrow(CAPTCHA_FAILED_MESSAGE);
  });
});

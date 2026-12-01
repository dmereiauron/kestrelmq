import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { CsrfOriginMiddleware } from './csrf-origin.middleware.js';

function build(origins = 'https://app.kestrelmq.dev, http://localhost:3001'): CsrfOriginMiddleware {
  return new CsrfOriginMiddleware({
    get: () => origins,
  } as unknown as ConfigService<EnvConfig, true>);
}

function run(
  mw: CsrfOriginMiddleware,
  init: { method?: string; headers?: Record<string, string>; cookies?: Record<string, string> },
): { passed: boolean; error?: unknown } {
  const next = vi.fn();
  const req = {
    method: init.method ?? 'POST',
    headers: init.headers ?? {},
    cookies: init.cookies,
  } as unknown as Request;
  try {
    mw.use(req, {} as Response, next);
  } catch (error: unknown) {
    return { passed: false, error };
  }
  return { passed: next.mock.calls.length === 1 };
}

const cookies = { kmq_access: 'jwt' };

describe('CsrfOriginMiddleware', () => {
  it('rejects cookie-authenticated mutating requests with untrusted, missing, or opaque origin', () => {
    const mw = build();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = run(mw, { method, cookies, headers: { origin: 'https://evil.example' } });
      expect(res.passed).toBe(false);
      expect(res.error).toBeInstanceOf(ForbiddenException);
      expect((res.error as ForbiddenException).message).toBe('CSRF origin validation failed');
    }
    expect(run(mw, { cookies }).error).toBeInstanceOf(ForbiddenException);
    expect(run(mw, { cookies, headers: { origin: 'null' } }).error).toBeInstanceOf(ForbiddenException);
    expect(
      run(mw, { cookies: { kmq_refresh: 'jwt' }, headers: { origin: 'http://app.kestrelmq.dev' } }).error,
    ).toBeInstanceOf(ForbiddenException);
    // Untrusted Origin is not rescued by a trusted Referer
    expect(
      run(mw, {
        cookies,
        headers: { origin: 'https://evil.example', referer: 'https://app.kestrelmq.dev/x' },
      }).error,
    ).toBeInstanceOf(ForbiddenException);
  });

  it('allows allowlisted Origin, or Referer origin when Origin is absent', () => {
    const mw = build();
    expect(run(mw, { cookies, headers: { origin: 'https://app.kestrelmq.dev' } }).passed).toBe(true);
    expect(run(mw, { cookies, headers: { origin: 'http://localhost:3001' } }).passed).toBe(true);
    expect(
      run(mw, { cookies, headers: { referer: 'https://app.kestrelmq.dev/settings?x=1' } }).passed,
    ).toBe(true);
    expect(run(mw, { cookies, headers: { referer: 'https://evil.example/' } }).passed).toBe(false);
  });

  it('skips safe methods, header-credentialed requests, and cookie-less requests', () => {
    const mw = build();
    const evil = { origin: 'https://evil.example' };
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(run(mw, { method, cookies, headers: evil }).passed).toBe(true);
    }
    expect(run(mw, { cookies, headers: { ...evil, authorization: 'Bearer abc' } }).passed).toBe(true);
    expect(run(mw, { cookies, headers: { ...evil, 'x-api-key': 'kmq_live_x' } }).passed).toBe(true);
    expect(run(mw, { headers: evil }).passed).toBe(true);
    expect(run(mw, { cookies: {}, headers: evil }).passed).toBe(true);
  });

  it('allows everything when CORS_ORIGINS contains a wildcard', () => {
    expect(run(build('*'), { cookies, headers: { origin: 'https://evil.example' } }).passed).toBe(true);
  });
});

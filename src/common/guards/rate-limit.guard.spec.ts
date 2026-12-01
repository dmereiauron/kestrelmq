import {
  type ExecutionContext,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';
import type { RedisService, SlidingWindowRateLimitResult } from '../redis/redis.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';

function createHarness(overrides?: {
  windowMs?: number;
  max?: number;
  rateLimitResult?: SlidingWindowRateLimitResult;
}) {
  const headers = new Map<string, string>();
  const setHeader = vi.fn((name: string, value: string) => {
    headers.set(name, value);
  });

  const checkSlidingWindowRateLimit = vi.fn().mockResolvedValue(
    overrides?.rateLimitResult ?? {
      allowed: true,
      currentCount: 1,
      retryAfterMs: 0,
    },
  );

  const configMap: Record<string, number> = {
    RATE_LIMIT_WINDOW_MS: overrides?.windowMs ?? 60_000,
    RATE_LIMIT_MAX: overrides?.max ?? 60,
  };

  const configService = {
    get: vi.fn((key: string) => configMap[key]),
  } as unknown as ConfigService<EnvConfig, true>;

  const guard = new RateLimitGuard(
    { checkSlidingWindowRateLimit } as unknown as RedisService,
    configService,
  );

  function buildContext(workspaceId?: string): ExecutionContext {
    const req = { workspaceId } as AuthenticatedRequest;
    const res = { setHeader } as unknown as Response;
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ExecutionContext;
  }

  return { guard, headers, checkSlidingWindowRateLimit, buildContext };
}

describe('RateLimitGuard', () => {
  it('throws UnauthorizedException when workspaceId is missing from request context', async () => {
    const { guard, buildContext } = createHarness();

    await expect(guard.canActivate(buildContext(undefined))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('applies the single configured RATE_LIMIT_MAX and sets X-RateLimit headers', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const { guard, headers, checkSlidingWindowRateLimit, buildContext } = createHarness({
      max: 600,
      windowMs: 60_000,
      rateLimitResult: { allowed: true, currentCount: 200, retryAfterMs: 0 },
    });

    await expect(guard.canActivate(buildContext(workspaceId))).resolves.toBe(true);

    expect(checkSlidingWindowRateLimit).toHaveBeenCalledWith(
      `ratelimit:workspace:${workspaceId}`,
      600,
      60_000,
    );
    const nowSec = Math.floor(Date.now() / 1_000);
    expect(headers.get('X-RateLimit-Limit')).toBe('600');
    expect(headers.get('X-RateLimit-Remaining')).toBe('400');
    expect(Number(headers.get('X-RateLimit-Reset'))).toBeGreaterThanOrEqual(nowSec + 59);
    expect(headers.has('Retry-After')).toBe(false);
  });

  it('throws 429 Too Many Requests with X-RateLimit-Remaining=0 and Retry-After header when quota is exceeded', async () => {
    const workspaceId = '55555555-5555-4555-8555-555555555555';
    const { guard, headers, buildContext } = createHarness({
      max: 60,
      rateLimitResult: { allowed: false, currentCount: 60, retryAfterMs: 4_250 },
    });

    let caughtError: unknown;
    try {
      await guard.canActivate(buildContext(workspaceId));
    } catch (error: unknown) {
      caughtError = error;
    }

    const nowSec = Math.floor(Date.now() / 1_000);
    expect(caughtError).toBeInstanceOf(HttpException);
    expect((caughtError as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(headers.get('X-RateLimit-Limit')).toBe('60');
    expect(headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(Number(headers.get('X-RateLimit-Reset'))).toBeGreaterThanOrEqual(nowSec + 4);
    expect(headers.get('Retry-After')).toBe('5');
  });
});

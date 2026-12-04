import {
  type ExecutionContext,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { RateLimit } from '../decorators/rate-limit.decorator.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';
import type { RedisService, SlidingWindowRateLimitResult } from '../redis/redis.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';

function createHarness(overrides?: {
  windowMs?: number;
  max?: number;
  authWindowMs?: number;
  authMax?: number;
  inboundWindowMs?: number;
  inboundMax?: number;
  withReflector?: boolean;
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
    AUTH_RATE_LIMIT_WINDOW_MS: overrides?.authWindowMs ?? 60_000,
    AUTH_RATE_LIMIT_MAX: overrides?.authMax ?? 20,
    INBOUND_RATE_LIMIT_WINDOW_MS: overrides?.inboundWindowMs ?? 60_000,
    INBOUND_RATE_LIMIT_MAX: overrides?.inboundMax ?? 600,
  };

  const configService = {
    get: vi.fn((key: string) => configMap[key]),
  } as unknown as ConfigService<EnvConfig, true>;

  const reflector = overrides?.withReflector ? new Reflector() : undefined;

  const guard = new RateLimitGuard(
    { checkSlidingWindowRateLimit } as unknown as RedisService,
    configService,
    reflector,
  );

  function buildContext(options?: {
    workspaceId?: string;
    ip?: string;
    remoteAddress?: string;
    handler?: () => void;
    controllerClass?: object;
  }): ExecutionContext {
    const req = {
      workspaceId: options?.workspaceId,
      ip: options?.ip,
      socket: options?.remoteAddress ? { remoteAddress: options.remoteAddress } : undefined,
    } as unknown as AuthenticatedRequest;
    const res = { setHeader } as unknown as Response;
    const defaultHandler = (): void => undefined;
    class DefaultController {}
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
      getHandler: () => options?.handler ?? defaultHandler,
      getClass: () => options?.controllerClass ?? DefaultController,
    } as unknown as ExecutionContext;
  }

  return { guard, headers, checkSlidingWindowRateLimit, buildContext };
}

describe('RateLimitGuard', () => {
  it('throws UnauthorizedException when workspaceId is missing from request context', async () => {
    const { guard, buildContext } = createHarness();

    await expect(guard.canActivate(buildContext())).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('applies the single configured RATE_LIMIT_MAX and sets X-RateLimit headers', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const { guard, headers, checkSlidingWindowRateLimit, buildContext } = createHarness({
      max: 600,
      windowMs: 60_000,
      rateLimitResult: { allowed: true, currentCount: 200, retryAfterMs: 0 },
    });

    await expect(guard.canActivate(buildContext({ workspaceId }))).resolves.toBe(true);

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
      await guard.canActivate(buildContext({ workspaceId }));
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

  it('enforces per-IP auth bucket rate limits and sets X-RateLimit headers', async () => {
    class FakeAuthController {
      @RateLimit({ scope: 'ip', bucket: 'auth' })
      login(): void {}
    }

    const { guard, headers, checkSlidingWindowRateLimit, buildContext } = createHarness({
      withReflector: true,
      authWindowMs: 30_000,
      authMax: 20,
      rateLimitResult: { allowed: true, currentCount: 3, retryAfterMs: 0 },
    });

    await expect(
      guard.canActivate(
        buildContext({
          ip: '203.0.113.5',
          handler: FakeAuthController.prototype.login,
          controllerClass: FakeAuthController,
        }),
      ),
    ).resolves.toBe(true);

    expect(checkSlidingWindowRateLimit).toHaveBeenCalledWith(
      'ratelimit:ip:auth:203.0.113.5',
      20,
      30_000,
    );
    expect(headers.get('X-RateLimit-Limit')).toBe('20');
    expect(headers.get('X-RateLimit-Remaining')).toBe('17');
  });

  it('enforces per-IP inbound bucket rate limits independently from auth bucket', async () => {
    class FakeInboundController {
      @RateLimit({ scope: 'ip', bucket: 'inbound' })
      receiveWebhook(): void {}
    }

    const { guard, headers, checkSlidingWindowRateLimit, buildContext } = createHarness({
      withReflector: true,
      inboundWindowMs: 45_000,
      inboundMax: 600,
      rateLimitResult: { allowed: true, currentCount: 50, retryAfterMs: 0 },
    });

    await expect(
      guard.canActivate(
        buildContext({
          ip: '203.0.113.5',
          handler: FakeInboundController.prototype.receiveWebhook,
          controllerClass: FakeInboundController,
        }),
      ),
    ).resolves.toBe(true);

    expect(checkSlidingWindowRateLimit).toHaveBeenCalledWith(
      'ratelimit:ip:inbound:203.0.113.5',
      600,
      45_000,
    );
    expect(headers.get('X-RateLimit-Limit')).toBe('600');
    expect(headers.get('X-RateLimit-Remaining')).toBe('550');
  });

  it('normalizes IPv6-mapped IPv4 addresses and falls back to socket remoteAddress or unknown', async () => {
    class FakeAuthController {
      @RateLimit({ scope: 'ip', bucket: 'auth' })
      register(): void {}
    }

    const { guard, checkSlidingWindowRateLimit, buildContext } = createHarness({
      withReflector: true,
    });

    await guard.canActivate(
      buildContext({
        ip: '::ffff:192.0.2.1',
        handler: FakeAuthController.prototype.register,
        controllerClass: FakeAuthController,
      }),
    );
    expect(checkSlidingWindowRateLimit).toHaveBeenLastCalledWith(
      'ratelimit:ip:auth:192.0.2.1',
      20,
      60_000,
    );

    await guard.canActivate(
      buildContext({
        remoteAddress: '::FFFF:127.0.0.1',
        handler: FakeAuthController.prototype.register,
        controllerClass: FakeAuthController,
      }),
    );
    expect(checkSlidingWindowRateLimit).toHaveBeenLastCalledWith(
      'ratelimit:ip:auth:127.0.0.1',
      20,
      60_000,
    );

    await guard.canActivate(
      buildContext({
        handler: FakeAuthController.prototype.register,
        controllerClass: FakeAuthController,
      }),
    );
    expect(checkSlidingWindowRateLimit).toHaveBeenLastCalledWith(
      'ratelimit:ip:auth:unknown',
      20,
      60_000,
    );
  });

  it('rounds Retry-After up to at least 1 second on sub-second retryAfterMs in IP scope', async () => {
    class FakeAuthController {
      @RateLimit({ scope: 'ip', bucket: 'auth' })
      login(): void {}
    }

    const { guard, headers, buildContext } = createHarness({
      withReflector: true,
      authMax: 5,
      rateLimitResult: { allowed: false, currentCount: 5, retryAfterMs: 250 },
    });

    let caughtError: unknown;
    try {
      await guard.canActivate(
        buildContext({
          ip: '198.51.100.10',
          handler: FakeAuthController.prototype.login,
          controllerClass: FakeAuthController,
        }),
      );
    } catch (error: unknown) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(HttpException);
    expect((caughtError as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(headers.get('X-RateLimit-Limit')).toBe('5');
    expect(headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(headers.get('Retry-After')).toBe('1');
  });
});

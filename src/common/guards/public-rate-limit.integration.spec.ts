import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { AuthCookieService } from '../../modules/auth/auth-cookie.service.js';
import { AuthController } from '../../modules/auth/auth.controller.js';
import { AuthService } from '../../modules/auth/auth.service.js';
import { InboundGatewayController } from '../../modules/inbound/inbound-gateway.controller.js';
import { InboundService } from '../../modules/inbound/inbound.service.js';
import { HttpExceptionFilter } from '../filters/http-exception.filter.js';
import { RedisService, type SlidingWindowRateLimitResult } from '../redis/redis.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';

function createInMemorySlidingWindow(): (
  key: string,
  maxRequests: number,
  windowMs: number,
) => Promise<SlidingWindowRateLimitResult> {
  const counts = new Map<string, number>();
  return async (key: string, maxRequests: number, windowMs: number) => {
    const current = counts.get(key) ?? 0;
    if (current >= maxRequests) {
      return {
        allowed: false,
        currentCount: current,
        retryAfterMs: windowMs,
      };
    }
    const next = current + 1;
    counts.set(key, next);
    return {
      allowed: true,
      currentCount: next,
      retryAfterMs: 0,
    };
  };
}

async function createTestApp(options: {
  trustProxy: boolean;
  authMax: number;
  inboundMax: number;
}): Promise<{ app: NestExpressApplication; baseUrl: string }> {
  const configMap: Record<string, unknown> = {
    RATE_LIMIT_WINDOW_MS: 60_000,
    RATE_LIMIT_MAX: 100,
    AUTH_RATE_LIMIT_WINDOW_MS: 60_000,
    AUTH_RATE_LIMIT_MAX: options.authMax,
    INBOUND_RATE_LIMIT_WINDOW_MS: 60_000,
    INBOUND_RATE_LIMIT_MAX: options.inboundMax,
    TRUST_PROXY: options.trustProxy,
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [AuthController, InboundGatewayController],
    providers: [
      Reflector,
      RateLimitGuard,
      {
        provide: APP_FILTER,
        useClass: HttpExceptionFilter,
      },
      {
        provide: ConfigService,
        useValue: {
          get: vi.fn((key: string) => configMap[key]),
        } as unknown as ConfigService<EnvConfig, true>,
      },
      {
        provide: RedisService,
        useValue: {
          checkSlidingWindowRateLimit: vi.fn(createInMemorySlidingWindow()),
        } as unknown as RedisService,
      },
      {
        provide: JwtService,
        useValue: {} as unknown as JwtService,
      },
      {
        provide: AuthService,
        useValue: {
          register: vi.fn().mockResolvedValue({
            accessToken: 'acc',
            refreshToken: 'ref',
            expiresIn: 900,
            tokenType: 'Bearer',
            user: { id: 'u1', email: 'a@example.com', name: 'A' },
          }),
          login: vi.fn().mockResolvedValue({
            accessToken: 'acc',
            refreshToken: 'ref',
            expiresIn: 900,
            tokenType: 'Bearer',
            user: { id: 'u1', email: 'a@example.com', name: 'A' },
          }),
        } as unknown as AuthService,
      },
      {
        provide: AuthCookieService,
        useValue: {
          setSession: vi.fn(),
          clearSession: vi.fn(),
        } as unknown as AuthCookieService,
      },
      {
        provide: InboundService,
        useValue: {
          receiveWebhook: vi.fn().mockResolvedValue({
            status: 'accepted',
            eventId: 'evt-1',
            buffered: false,
          }),
        } as unknown as InboundService,
      },
    ],
  }).compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
  if (options.trustProxy) {
    app.set('trust proxy', 1);
  }
  app.setGlobalPrefix('v1');
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { app, baseUrl: `http://127.0.0.1:${port}` };
}

describe('Public IP Rate Limiting (HTTP Integration)', () => {
  const apps: NestExpressApplication[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) {
        await app.close();
      }
    }
  });

  it('enforces independent auth and inbound IP buckets and returns RFC 9457 429 with Retry-After', async () => {
    const { app, baseUrl } = await createTestApp({
      trustProxy: false,
      authMax: 2,
      inboundMax: 2,
    });
    apps.push(app);

    const r1 = await fetch(`${baseUrl}/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!', name: 'A' }),
    });
    expect(r1.status).toBe(201);
    expect(r1.headers.get('x-ratelimit-limit')).toBe('2');
    expect(r1.headers.get('x-ratelimit-remaining')).toBe('1');

    const r2 = await fetch(`${baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-ratelimit-remaining')).toBe('0');

    // 3rd auth request exceeds AUTH_RATE_LIMIT_MAX=2, even with spoofed X-Forwarded-For when TRUST_PROXY=false
    const r3 = await fetch(`${baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.77',
      },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
    });
    expect(r3.status).toBe(429);
    expect(r3.headers.get('content-type')).toContain('application/problem+json');
    expect(r3.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const problem = (await r3.json()) as { status: number; type: string };
    expect(problem.status).toBe(429);
    expect(problem.type).toBe('https://errors.kestrelmq.dev/too-many-requests');

    // Inbound bucket for the same IP is independent and still allows 2 requests
    const in1 = await fetch(`${baseUrl}/v1/inbound/stripe-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(in1.status).toBe(200);
    expect(in1.headers.get('x-ratelimit-limit')).toBe('2');
    expect(in1.headers.get('x-ratelimit-remaining')).toBe('1');

    const in2 = await fetch(`${baseUrl}/v1/inbound/stripe-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(in2.status).toBe(200);

    const in3 = await fetch(`${baseUrl}/v1/inbound/stripe-test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(in3.status).toBe(429);
    expect(in3.headers.get('content-type')).toContain('application/problem+json');
    expect(Number(in3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('uses X-Forwarded-For client IP when TRUST_PROXY=true', async () => {
    const { app, baseUrl } = await createTestApp({
      trustProxy: true,
      authMax: 1,
      inboundMax: 5,
    });
    apps.push(app);

    const ip1First = await fetch(`${baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
    });
    expect(ip1First.status).toBe(200);

    const ip1Second = await fetch(`${baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
    });
    expect(ip1Second.status).toBe(429);

    const ip2First = await fetch(`${baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.11' },
      body: JSON.stringify({ email: 'a@example.com', password: 'Password123!' }),
    });
    expect(ip2First.status).toBe(200);
  });
});

import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import {
  SANDBOX_MAX_BODY_CHARS,
  SANDBOX_MAX_STORED_REQUESTS,
  SANDBOX_TIMEOUT_DELAY_MS,
  SandboxService,
} from './sandbox.service.js';

const WORKSPACE_ID = '8d0f6f7e-2b0c-4f6e-9a55-0b6a3f1c2d11';

describe('SandboxService', () => {
  let kv: Map<string, string>;
  let lists: Map<string, string[]>;
  let rateAllowed: boolean;
  let workspaceExists: boolean;
  let service: SandboxService;
  let sign: (body: string, secret: string) => Record<string, string>;
  const signingSecret = randomBytes(24).toString('hex');

  beforeEach(() => {
    kv = new Map();
    lists = new Map();
    rateAllowed = true;
    workspaceExists = true;
    const redis = {
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      setEx: vi.fn(async (k: string, _ttl: number, v: string) => {
        kv.set(k, v);
      }),
      checkSlidingWindowRateLimit: vi.fn(async () => ({ allowed: rateAllowed, currentCount: 1, retryAfterMs: 0 })),
      eval: vi.fn(async (_s: string, keys: readonly string[], args: readonly (string | number)[]) => {
        const list = lists.get(keys[0]!) ?? [];
        list.unshift(String(args[0]));
        lists.set(keys[0]!, list.slice(0, Number(args[1])));
        return 1;
      }),
      getClient: () => ({
        lrange: vi.fn(async (k: string, start: number, stop: number) => (lists.get(k) ?? []).slice(start, stop + 1)),
      }),
    } as unknown as RedisService;
    const prisma = {
      workspace: { findUnique: vi.fn(async () =>
        workspaceExists
          ? {
              id: WORKSPACE_ID,
              webhookSigningSecret: signingSecret,
              previousSigningSecretEncrypted: null,
              previousSigningSecretExpiresAt: null,
            }
          : null,
      ) },
    } as unknown as PrismaService;
    const crypto = new CryptoService({ get: () => randomBytes(32).toString('hex') } as never);
    service = new SandboxService(prisma, redis, crypto);
    sign = (body, secret) => {
      const { timestamp, signature } = crypto.signWebhookPayload(body, secret);
      return { 'x-kestrelmq-timestamp': String(timestamp), 'x-kestrelmq-signature': signature };
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const incoming = (overrides: Partial<{ body: string; headers: Record<string, string> }> = {}) => ({
    method: 'POST',
    headers: {
      'x-kestrelmq-signature': 'sig',
      'x-kestrelmq-delivery-id': 'del-1',
      authorization: 'Bearer secret',
      cookie: 'a=b',
      ...overrides.headers,
    },
    body: overrides.body ?? '{"hello":"world"}',
  });

  it('defaults to mode 200 and answers { received: true, mode: "200" }', async () => {
    expect(await service.getConfig(WORKSPACE_ID)).toEqual({ mode: '200' });
    const plan = await service.receive(WORKSPACE_ID, incoming());
    expect(plan).toMatchObject({ status: 200, headers: {}, body: { received: true, mode: '200', signatureValid: null } });
  });

  it('reports signatureValid for genuine, forged and unsigned requests', async () => {
    const body = '{"hello":"world"}';
    const genuine = await service.receive(WORKSPACE_ID, incoming({ body, headers: sign(body, signingSecret) }));
    expect(genuine.body).toMatchObject({ signatureValid: true, method: 'POST', body });
    expect(JSON.stringify(genuine.body)).not.toContain(signingSecret);

    const forged = await service.receive(
      WORKSPACE_ID,
      incoming({ body, headers: sign(body, 'another-workspace-secret') }),
    );
    expect(forged.body).toMatchObject({ signatureValid: false });
  });

  it('simulates 500 and 429 (with Retry-After: 5)', async () => {
    await service.updateConfig(WORKSPACE_ID, '500');
    expect((await service.receive(WORKSPACE_ID, incoming())).status).toBe(500);

    await service.updateConfig(WORKSPACE_ID, '429');
    const limited = await service.receive(WORKSPACE_ID, incoming());
    expect(limited.status).toBe(429);
    expect(limited.headers).toEqual({ 'Retry-After': '5' });
  });

  it('simulates a timeout by delaying 12s', async () => {
    vi.useFakeTimers();
    await service.updateConfig(WORKSPACE_ID, 'timeout');
    let settled = false;
    const pending = service.receive(WORKSPACE_ID, incoming()).then((plan) => {
      settled = true;
      return plan;
    });
    await vi.advanceTimersByTimeAsync(SANDBOX_TIMEOUT_DELAY_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).body).toMatchObject({ received: true, mode: 'timeout' });
  });

  it('stops waiting when the caller disconnects mid-delay', async () => {
    vi.useFakeTimers();
    await service.updateConfig(WORKSPACE_ID, 'timeout');
    const abort = new AbortController();
    const pending = service.receive(WORKSPACE_ID, { ...incoming(), signal: abort.signal });
    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('?simulate= overrides the workspace config; without it the config applies', async () => {
    await service.updateConfig(WORKSPACE_ID, '500');
    expect((await service.receive(WORKSPACE_ID, { ...incoming(), simulate: '200' })).status).toBe(200);
    expect((await service.receive(WORKSPACE_ID, { ...incoming(), simulate: '429' })).status).toBe(429);
    expect((await service.receive(WORKSPACE_ID, incoming())).status).toBe(500);
    expect((await service.receive(WORKSPACE_ID, { ...incoming(), simulate: '' })).status).toBe(500);
    // override does not mutate stored config
    expect(await service.getConfig(WORKSPACE_ID)).toEqual({ mode: '500' });
    const [latest, second] = await service.listRequests(WORKSPACE_ID);
    expect(latest).toMatchObject({ mode: '500', statusCode: 500 });
    expect(second).toMatchObject({ mode: '500', statusCode: 500 });
  });

  it('rejects an invalid ?simulate= value with 400 and records nothing', async () => {
    await expect(
      service.receive(WORKSPACE_ID, { ...incoming(), simulate: 'bogus' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await service.listRequests(WORKSPACE_ID)).toHaveLength(0);
  });

  it('records requests (newest first, max 20) and never stores credential headers', async () => {
    await service.updateConfig(WORKSPACE_ID, '500');
    for (let i = 0; i < SANDBOX_MAX_STORED_REQUESTS + 5; i += 1) {
      await service.receive(WORKSPACE_ID, incoming({ body: `{"n":${i}}` }));
    }
    const stored = await service.listRequests(WORKSPACE_ID);
    expect(stored).toHaveLength(SANDBOX_MAX_STORED_REQUESTS);
    expect(stored[0]?.body).toBe(`{"n":${SANDBOX_MAX_STORED_REQUESTS + 4}}`);
    expect(stored[0]).toMatchObject({ statusCode: 500, mode: '500', method: 'POST' });
    expect(stored[0]?.headers['x-kestrelmq-signature']).toBe('sig');
    expect(stored[0]?.headers['x-kestrelmq-delivery-id']).toBe('del-1');
    expect(stored[0]?.headers['authorization']).toBe('[REDACTED]');
    expect(stored[0]?.headers['cookie']).toBe('[REDACTED]');
    expect(typeof stored[0]?.receivedAt).toBe('string');
  });

  it('truncates oversized bodies', async () => {
    await service.receive(WORKSPACE_ID, incoming({ body: 'x'.repeat(SANDBOX_MAX_BODY_CHARS + 10) }));
    const [entry] = await service.listRequests(WORKSPACE_ID);
    expect(entry?.body).toHaveLength(SANDBOX_MAX_BODY_CHARS);
    expect(entry?.bodyTruncated).toBe(true);
  });

  it('rejects unknown workspaces with 404 and rate-limited callers with 429 (nothing recorded)', async () => {
    workspaceExists = false;
    await expect(service.receive(WORKSPACE_ID, incoming())).rejects.toBeInstanceOf(NotFoundException);
    workspaceExists = true;
    rateAllowed = false;
    await expect(service.receive(WORKSPACE_ID, incoming())).rejects.toMatchObject({
      constructor: HttpException,
    });
    expect(await service.listRequests(WORKSPACE_ID)).toHaveLength(0);
  });

  it('falls back to 200 on corrupt stored config', async () => {
    kv.set(`${SandboxService.CONFIG_KEY_PREFIX}${WORKSPACE_ID}`, '{not json');
    expect(await service.getConfig(WORKSPACE_ID)).toEqual({ mode: '200' });
  });
});

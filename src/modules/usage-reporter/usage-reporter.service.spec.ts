import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import {
  DRAIN_USAGE_LUA,
  USAGE_FLUSH_INTERVAL_MS,
  USAGE_MAX_WORKSPACES_PER_BATCH,
  USAGE_PENDING_INDEX_KEY,
  type UsageBatchPayload,
  UsageReporterService,
  usagePendingKey,
} from './usage-reporter.service.js';

const URL_ = 'https://cloud.example.com/usage';
const SECRET = 'usage-secret-value';
const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';

/** In-memory Redis double mirroring DRAIN_USAGE_LUA (SPOP + GET + DEL) and the MULTI INCRBY/SADD path. */
function createFakeRedis() {
  const counters = new Map<string, number>();
  const index = new Set<string>();

  const evalMock = vi.fn(async (script: string, keys: readonly string[], args: readonly (string | number)[]) => {
    expect(script).toBe(DRAIN_USAGE_LUA);
    expect(keys).toEqual([USAGE_PENDING_INDEX_KEY]);
    const limit = Number(args[0]);
    const popped = [...index].slice(0, limit);
    const out: string[] = [];
    for (const id of popped) {
      index.delete(id);
      const key = usagePendingKey(id);
      const value = counters.get(key);
      counters.delete(key);
      if (value !== undefined) {
        out.push(id, String(value));
      }
    }
    return out;
  });

  const exec = vi.fn(async () => []);
  const multi = vi.fn(() => {
    const ops: (() => void)[] = [];
    const chain = {
      incrby: (key: string, by: number) => {
        ops.push(() => counters.set(key, (counters.get(key) ?? 0) + by));
        return chain;
      },
      sadd: (_key: string, member: string) => {
        ops.push(() => index.add(member));
        return chain;
      },
      exec: async () => {
        await exec();
        for (const op of ops) op();
        return [];
      },
    };
    return chain;
  });

  const redis = { eval: evalMock, getClient: () => ({ multi }) } as unknown as RedisService;
  return { redis, counters, index, evalMock, multi, exec };
}

function build(config: { url?: string | undefined; secret?: string | undefined } = { url: URL_, secret: SECRET }) {
  const fake = createFakeRedis();
  const values: Record<string, unknown> = {
    CLOUD_USAGE_WEBHOOK_URL: config.url,
    CLOUD_USAGE_SECRET: config.secret,
  };
  const service = new UsageReporterService(fake.redis, {
    get: (key: string) => values[key],
  } as unknown as ConfigService<EnvConfig, true>);
  return { service, ...fake };
}

describe('UsageReporterService', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('disabled (CLOUD_USAGE_WEBHOOK_URL unset)', () => {
    it('records nothing, never flushes and never starts a timer', async () => {
      vi.useFakeTimers();
      const { service, multi, evalMock } = build({ url: undefined, secret: undefined });

      expect(service.enabled).toBe(false);
      service.onModuleInit();
      await service.recordDelivery(WS_A);
      vi.advanceTimersByTime(USAGE_FLUSH_INTERVAL_MS * 3);
      await expect(service.flush()).resolves.toEqual({
        batches: 0,
        reportedWorkspaces: 0,
        reportedDeliveries: 0,
        failedBatches: 0,
      });

      expect(multi).not.toHaveBeenCalled();
      expect(evalMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('treats an empty URL string as disabled', () => {
      expect(build({ url: '', secret: undefined }).service.enabled).toBe(false);
    });
  });

  describe('recording', () => {
    it('increments usage:pending:{coreWorkspaceId} and indexes the workspace', async () => {
      const { service, counters, index } = build();

      await service.recordDelivery(WS_A);
      await service.recordDelivery(WS_A);
      await service.recordDelivery(WS_B);

      expect(counters.get(`usage:pending:${WS_A}`)).toBe(2);
      expect(counters.get(`usage:pending:${WS_B}`)).toBe(1);
      expect([...index].sort()).toEqual([WS_A, WS_B]);
    });

    it('never throws when Redis fails', async () => {
      const { service, exec } = build();
      exec.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.recordDelivery(WS_A)).resolves.toBeUndefined();
    });
  });

  describe('flush', () => {
    it('drains counters atomically and POSTs one batch with x-cloud-secret', async () => {
      const { service, counters, index } = build();
      fetchMock.mockResolvedValue({ ok: true, status: 200 });
      await service.recordDelivery(WS_A, 3);
      await service.recordDelivery(WS_B);

      const result = await service.flush();

      expect(result).toEqual({ batches: 1, reportedWorkspaces: 2, reportedDeliveries: 4, failedBatches: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe(URL_);
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({
        'content-type': 'application/json',
        'x-cloud-secret': SECRET,
      });
      const payload = JSON.parse(init.body as string) as UsageBatchPayload;
      expect(payload.batchId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
      expect([...payload.deliveries].sort((a, b) => a.coreWorkspaceId.localeCompare(b.coreWorkspaceId))).toEqual([
        { coreWorkspaceId: WS_A, count: 3 },
        { coreWorkspaceId: WS_B, count: 1 },
      ]);
      // Drained: nothing left to double-report.
      expect(counters.size).toBe(0);
      expect(index.size).toBe(0);
    });

    it('does not call the webhook when there is nothing pending', async () => {
      const { service } = build();

      await expect(service.flush()).resolves.toMatchObject({ batches: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('omits x-cloud-secret when CLOUD_USAGE_SECRET is unset', async () => {
      const { service } = build({ url: URL_, secret: undefined });
      fetchMock.mockResolvedValue({ ok: true, status: 204 });
      await service.recordDelivery(WS_A);

      await service.flush();

      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(init.headers).not.toHaveProperty('x-cloud-secret');
    });

    it('re-queues counts on a 5xx response so no usage is lost, and reports them on the next flush', async () => {
      const { service, counters, index } = build();
      await service.recordDelivery(WS_A, 5);
      await service.recordDelivery(WS_B, 2);
      fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });

      const failed = await service.flush();

      expect(failed).toMatchObject({ batches: 1, failedBatches: 1, reportedDeliveries: 0 });
      expect(counters.get(usagePendingKey(WS_A))).toBe(5);
      expect(counters.get(usagePendingKey(WS_B))).toBe(2);
      expect([...index].sort()).toEqual([WS_A, WS_B]);

      // New deliveries recorded while the control plane was down merge with the re-queued counts.
      await service.recordDelivery(WS_A);
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

      const recovered = await service.flush();

      expect(recovered).toMatchObject({ failedBatches: 0, reportedDeliveries: 8 });
      const retryPayload = JSON.parse(
        (fetchMock.mock.calls[1]![1] as RequestInit).body as string,
      ) as UsageBatchPayload;
      expect(retryPayload.deliveries.find((d) => d.coreWorkspaceId === WS_A)?.count).toBe(6);
      expect(counters.size).toBe(0);
    });

    it('re-queues counts on a network error or timeout', async () => {
      const { service, counters } = build();
      await service.recordDelivery(WS_A, 4);
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

      const result = await service.flush();

      expect(result).toMatchObject({ failedBatches: 1 });
      expect(counters.get(usagePendingKey(WS_A))).toBe(4);
    });

    it('re-queues on 4xx too (e.g. a wrong secret) so usage survives until the operator fixes it', async () => {
      const { service, counters } = build();
      await service.recordDelivery(WS_A, 2);
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401 });

      await service.flush();

      expect(counters.get(usagePendingKey(WS_A))).toBe(2);
    });

    it('stops after a failed batch instead of hammering an unreachable control plane', async () => {
      const { service } = build();
      for (let i = 0; i < USAGE_MAX_WORKSPACES_PER_BATCH + 10; i += 1) {
        await service.recordDelivery(`ws-${i}`);
      }
      fetchMock.mockResolvedValue({ ok: false, status: 500 });

      const result = await service.flush();

      expect(result.batches).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('splits more than the per-batch workspace limit across several POSTs', async () => {
      const { service, counters } = build();
      const total = USAGE_MAX_WORKSPACES_PER_BATCH + 25;
      for (let i = 0; i < total; i += 1) {
        await service.recordDelivery(`ws-${i}`);
      }
      fetchMock.mockResolvedValue({ ok: true, status: 200 });

      const result = await service.flush();

      expect(result).toMatchObject({ batches: 2, reportedWorkspaces: total, failedBatches: 0 });
      const sizes = fetchMock.mock.calls.map(
        ([, init]) => (JSON.parse((init as RequestInit).body as string) as UsageBatchPayload).deliveries.length,
      );
      expect(sizes).toEqual([USAGE_MAX_WORKSPACES_PER_BATCH, 25]);
      expect(counters.size).toBe(0);
    });

    it('shares one in-flight flush between concurrent callers (no double report)', async () => {
      const { service } = build();
      await service.recordDelivery(WS_A);
      let release: (value: { ok: boolean; status: number }) => void = () => undefined;
      fetchMock.mockReturnValue(
        new Promise((resolve) => {
          release = resolve;
        }),
      );

      const first = service.flush();
      const second = service.flush();
      release({ ok: true, status: 200 });
      await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('survives a Redis failure while draining', async () => {
      const { service, evalMock } = build();
      evalMock.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.flush()).resolves.toMatchObject({ batches: 0, failedBatches: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('scheduling', () => {
    it('flushes every 60 seconds once enabled and stops on destroy', async () => {
      vi.useFakeTimers();
      const { service } = build();
      fetchMock.mockResolvedValue({ ok: true, status: 200 });
      service.onModuleInit();

      await service.recordDelivery(WS_A);
      await vi.advanceTimersByTimeAsync(USAGE_FLUSH_INTERVAL_MS - 1);
      expect(fetchMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await service.recordDelivery(WS_B);
      await service.onModuleDestroy(); // final flush on shutdown
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await service.recordDelivery(WS_A);
      await vi.advanceTimersByTimeAsync(USAGE_FLUSH_INTERVAL_MS * 2);
      expect(fetchMock).toHaveBeenCalledTimes(2); // timer cleared
    });
  });
});

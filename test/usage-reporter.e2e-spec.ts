import type { ConfigService } from '@nestjs/config';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisService } from '../src/common/redis/redis.service.js';
import type { EnvConfig } from '../src/config/env.validation.js';
import {
  ACK_USAGE_LUA,
  USAGE_INFLIGHT_KEY,
  USAGE_MAX_COUNT_PER_WORKSPACE,
  USAGE_PENDING_INDEX_KEY,
  type UsageBatchPayload,
  UsageReporterService,
  usagePendingKey,
} from '../src/modules/usage-reporter/usage-reporter.service.js';

const WS = '11111111-1111-4111-8111-111111111111';

describe('UsageReporterService against real Redis', () => {
  let container: StartedRedisContainer | undefined;
  let redis: RedisService;
  const fetchMock = vi.fn();

  const config = (values: Record<string, string>) =>
    ({ get: (key: string) => values[key] }) as unknown as ConfigService<EnvConfig, true>;
  const createService = () =>
    new UsageReporterService(redis, config({ CLOUD_USAGE_WEBHOOK_URL: 'https://cloud.example.com/usage' }));
  const sent = (call: number): UsageBatchPayload =>
    JSON.parse((fetchMock.mock.calls[call]![1] as RequestInit).body as string) as UsageBatchPayload;
  const clear = async () => {
    const keys = await redis.getClient().keys('usage:*');
    if (keys.length > 0) {
      await redis.getClient().del(...keys);
    }
  };

  beforeAll(async () => {
    let url = process.env['REDIS_URL'];
    if (url === undefined || url === '') {
      container = await new RedisContainer('redis:8.2-alpine').start();
      url = container.getConnectionUrl();
    }
    redis = new RedisService(config({ REDIS_URL: url }));
    await redis.onModuleInit();
  });

  beforeEach(async () => {
    await clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await clear();
    await redis.getClient().quit();
    await container?.stop();
  });

  it('replays the stored batch from a new instance, then sends later usage separately', async () => {
    const first = createService();
    await first.recordDelivery(WS, 3);
    fetchMock.mockResolvedValueOnce({ status: 502 });
    await first.flush();
    await first.recordDelivery(WS, 2);
    expect(await redis.getClient().ttl(USAGE_INFLIGHT_KEY)).toBe(-1);

    fetchMock.mockResolvedValue({ status: 200 });
    await createService().flush();

    expect((fetchMock.mock.calls[1]![1] as RequestInit).body).toBe((fetchMock.mock.calls[0]![1] as RequestInit).body);
    expect(sent(2).batchId).not.toBe(sent(0).batchId);
    expect(sent(2).deliveries).toEqual([{ coreWorkspaceId: WS, count: 2 }]);
    expect(await redis.getClient().exists(USAGE_INFLIGHT_KEY, usagePendingKey(WS))).toBe(0);
  });

  it('does not delete a different in-flight batch on a stale acknowledgement', async () => {
    const body = JSON.stringify({ batchId: 'current' });
    await redis.getClient().set(USAGE_INFLIGHT_KEY, body);

    expect(await redis.eval(ACK_USAGE_LUA, [USAGE_INFLIGHT_KEY], ['stale'])).toBe(0);
    expect(await redis.get(USAGE_INFLIGHT_KEY)).toBe(body);
    expect(await redis.eval(ACK_USAGE_LUA, [USAGE_INFLIGHT_KEY], ['current'])).toBe(1);
  });

  it('splits counts above the per-workspace cap without loss', async () => {
    const service = createService();
    await service.recordDelivery(WS, USAGE_MAX_COUNT_PER_WORKSPACE + 7);
    fetchMock.mockResolvedValue({ status: 200 });

    await service.flush();
    expect(await redis.get(usagePendingKey(WS))).toBe('7');
    expect(await redis.getClient().sismember(USAGE_PENDING_INDEX_KEY, WS)).toBe(1);
    await service.flush();

    expect([sent(0), sent(1)].map((batch) => batch.deliveries[0]!.count)).toEqual([USAGE_MAX_COUNT_PER_WORKSPACE, 7]);
    expect(await redis.getClient().exists(usagePendingKey(WS))).toBe(0);
  });

  it('keeps an unreadable in-flight value under a corrupt key', async () => {
    await redis.getClient().set(USAGE_INFLIGHT_KEY, '{broken');

    await createService().flush();

    const [key] = await redis.getClient().keys(`${USAGE_INFLIGHT_KEY}:corrupt:*`);
    expect(await redis.get(key!)).toBe('{broken');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

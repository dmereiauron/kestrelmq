import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import { WORKSPACE_ALERT_JOB_NAMES } from '../../common/queue/queue.constants.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { CircuitBreakerService, circuitBreakerFailuresKey } from './circuit-breaker.service.js';

function build(threshold: number) {
  const counters = new Map<string, number>();
  const incrWithTtl = vi.fn(async (key: string) => {
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return next;
  });
  const del = vi.fn(async (...keys: string[]) => {
    for (const key of keys) {
      counters.delete(key);
    }
    return keys.length;
  });
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const add = vi.fn().mockResolvedValue({});
  const service = new CircuitBreakerService(
    { integration: { updateMany } } as unknown as PrismaService,
    { incrWithTtl, del } as unknown as RedisService,
    { get: () => threshold } as unknown as ConfigService<EnvConfig, true>,
    { add } as unknown as Queue,
  );
  return { service, counters, incrWithTtl, del, updateMany, add };
}

describe('CircuitBreakerService', () => {
  const integration = { id: randomUUID(), workspaceId: randomUUID(), name: 'Orders hook' };
  let harness: ReturnType<typeof build>;

  beforeEach(() => {
    harness = build(3);
  });

  it('uses the kmq:cb:failures:{integrationId} Redis key', async () => {
    await harness.service.recordFailure(integration, 'HTTP 503');
    expect(harness.incrWithTtl).toHaveBeenCalledWith(`kmq:cb:failures:${integration.id}`, expect.any(Number));
    expect(circuitBreakerFailuresKey(integration.id)).toBe(`kmq:cb:failures:${integration.id}`);
  });

  it('auto-pauses at the threshold, records reason/timestamp and dispatches one deduplicated alert', async () => {
    expect(await harness.service.recordFailure(integration, 'HTTP 503')).toBe(false);
    expect(await harness.service.recordFailure(integration, 'HTTP 503')).toBe(false);
    expect(harness.updateMany).not.toHaveBeenCalled();

    expect(await harness.service.recordFailure(integration, 'Webhook endpoint responded with HTTP 503')).toBe(true);

    expect(harness.updateMany).toHaveBeenCalledWith({
      where: { id: integration.id, isActive: true },
      data: {
        isActive: false,
        pausedAt: expect.any(Date),
        pausedReason: expect.stringContaining('3 consecutive delivery failures'),
      },
    });
    expect(harness.counters.has(circuitBreakerFailuresKey(integration.id))).toBe(false);
    expect(harness.add).toHaveBeenCalledTimes(1);
    const [name, payload, opts] = harness.add.mock.calls[0]! as [
      string,
      { integrationId: string; consecutiveFailures: number; pausedAt: string },
      { jobId: string },
    ];
    expect(name).toBe(WORKSPACE_ALERT_JOB_NAMES.INTEGRATION_PAUSED);
    expect(payload).toMatchObject({ integrationId: integration.id, consecutiveFailures: 3 });
    expect(opts.jobId).toBe(`integration-paused:${integration.id}:${Date.parse(payload.pausedAt)}`);
  });

  it('does not pause or alert twice when another worker already paused the integration', async () => {
    harness.updateMany.mockResolvedValueOnce({ count: 0 });
    for (let i = 0; i < 3; i += 1) {
      await harness.service.recordFailure(integration, 'timeout');
    }
    expect(harness.add).not.toHaveBeenCalled();
  });

  it('reset() (2xx delivery or manual resume) restarts the consecutive count from zero', async () => {
    await harness.service.recordFailure(integration, 'HTTP 500');
    await harness.service.recordFailure(integration, 'HTTP 500');
    await harness.service.reset(integration.id);
    expect(harness.counters.size).toBe(0);

    await harness.service.recordFailure(integration, 'HTTP 500');
    await harness.service.recordFailure(integration, 'HTTP 500');
    expect(harness.updateMany).not.toHaveBeenCalled();
  });

  it('is disabled when CIRCUIT_BREAKER_THRESHOLD=0', async () => {
    const disabled = build(0);
    expect(disabled.service.enabled).toBe(false);
    for (let i = 0; i < 100; i += 1) {
      expect(await disabled.service.recordFailure(integration, 'HTTP 500')).toBe(false);
    }
    expect(disabled.incrWithTtl).not.toHaveBeenCalled();
    expect(disabled.updateMany).not.toHaveBeenCalled();
  });

  it('never throws when Redis or the database fails', async () => {
    harness.incrWithTtl.mockRejectedValueOnce(new Error('redis down'));
    await expect(harness.service.recordFailure(integration, 'x')).resolves.toBe(false);
    harness.del.mockRejectedValueOnce(new Error('redis down'));
    await expect(harness.service.reset(integration.id)).resolves.toBeUndefined();
  });
});

import { BadRequestException, HttpException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { AlertJobPayload } from './alert.types.js';
import { AlertsService, DLQ_ALERT_DEBOUNCE_SEC } from './alerts.service.js';

describe('AlertsService', () => {
  const add = vi.fn();
  const setNxEx = vi.fn();
  const compareAndDel = vi.fn();
  const findUnique = vi.fn();
  let service: AlertsService;
  const input = { workspaceId: 'ws1', deliveryId: 'd1', eventName: 'order.created', error: 'boom' };

  beforeEach(() => {
    vi.resetAllMocks();
    add.mockResolvedValue({});
    const keys = new Set<string>();
    setNxEx.mockImplementation(async (key: string) => {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    });
    service = new AlertsService(
      { add } as unknown as Queue<AlertJobPayload, unknown, string>,
      { setNxEx, compareAndDel } as unknown as RedisService,
      { workspace: { findUnique } } as unknown as PrismaService,
    );
  });

  it('enqueues one DLQ alert per workspace and event name inside the window', async () => {
    for (let i = 0; i < 100; i += 1) {
      await service.enqueueDlqAlert({ ...input, deliveryId: `d${i}` });
    }
    await service.enqueueDlqAlert({ ...input, eventName: 'order.paid' });
    expect(add).toHaveBeenCalledTimes(2);
    expect(setNxEx).toHaveBeenCalledWith(expect.any(String), DLQ_ALERT_DEBOUNCE_SEC, expect.any(String));
  });

  it('releases the window and does not throw when the enqueue fails', async () => {
    add.mockRejectedValue(new Error('redis down'));
    await expect(service.enqueueDlqAlert(input)).resolves.toBeUndefined();
    expect(compareAndDel).toHaveBeenCalledTimes(1);
  });

  it('requires a saved URL for a test alert and rate limits repeats', async () => {
    findUnique.mockResolvedValueOnce({ alertWebhookUrl: null });
    await expect(service.enqueueTestAlert('ws1')).rejects.toThrow(BadRequestException);

    findUnique.mockResolvedValue({ alertWebhookUrl: 'https://example.com/h' });
    await service.enqueueTestAlert('ws1');
    await expect(service.enqueueTestAlert('ws1')).rejects.toThrow(HttpException);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('uses a stable job id for quota alerts', async () => {
    await service.enqueueQuotaAlert('ws1', {
      type: 'quota.warning',
      periodKey: '2026-12',
      used: 8000,
      limit: 10000,
    });
    expect(add.mock.calls[0]?.[2]).toEqual({ jobId: 'quota.warning_ws1_2026-12_10000' });
  });
});

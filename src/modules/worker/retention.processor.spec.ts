import type { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  type CleanupDeliveryAttemptsJobPayload,
  MAINTENANCE_JOB_NAMES,
} from '../../common/queue/queue.constants.js';
import type { EnvConfig } from '../../config/env.validation.js';
import { DeliveryStatus } from '../../generated/prisma/enums.js';
import {
  DAILY_RETENTION_CRON,
  type RetentionCleanupResult,
  RetentionProcessor,
  resolveRetentionCutoff,
  TERMINAL_DELIVERY_STATUSES,
} from './retention.processor.js';

function createHarness(retentionDays = 30, windows: (number | null)[] = [null]) {
  const findMany = vi.fn().mockResolvedValue([]);
  const deleteMany = vi.fn(async (args: { where: { id: { in: string[] } } }) => ({
    count: args.where.id.in.length,
  }));
  const deliveryFindMany = vi.fn().mockResolvedValue([]);
  const deliveryDeleteMany = vi.fn(async (args: { where: { id: { in: string[] } } }) => ({
    count: args.where.id.in.length,
  }));
  const upsertJobScheduler = vi.fn().mockResolvedValue({});
  const workspaceUpdateMany = vi.fn().mockResolvedValue({ count: 0 });

  const processor = new RetentionProcessor(
    {
      deliveryAttempt: {
        findMany,
        deleteMany,
      },
      delivery: {
        findMany: deliveryFindMany,
        deleteMany: deliveryDeleteMany,
      },
      workspace: {
        updateMany: workspaceUpdateMany,
        findMany: vi.fn().mockResolvedValue(windows.map((days) => ({ retentionDays: days }))),
      },
    } as unknown as PrismaService,
    { get: () => retentionDays } as unknown as ConfigService<EnvConfig, true>,
    {
      upsertJobScheduler,
    } as unknown as Queue<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>,
  );

  return {
    processor,
    findMany,
    deleteMany,
    deliveryFindMany,
    deliveryDeleteMany,
    upsertJobScheduler,
    workspaceUpdateMany,
  };
}

describe('RetentionProcessor expired signing secret cleanup', () => {
  it('nulls out rotation-grace secrets whose window has elapsed', async () => {
    const { processor, workspaceUpdateMany } = createHarness();
    const nowMs = Date.parse('2026-12-01T12:00:00.000Z');

    await processor.process({ data: { nowMs } } as unknown as Job<
      CleanupDeliveryAttemptsJobPayload,
      RetentionCleanupResult,
      string
    >);

    expect(workspaceUpdateMany).toHaveBeenCalledWith({
      where: { previousSigningSecretExpiresAt: { lte: new Date(nowMs) } },
      data: { previousSigningSecretEncrypted: null, previousSigningSecretExpiresAt: null },
    });
  });
});

describe('RetentionProcessor', () => {
  it('registers daily cleanup-delivery-attempts repeatable job scheduler on module init', async () => {
    const { processor, upsertJobScheduler } = createHarness();

    await processor.onModuleInit();

    expect(upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(upsertJobScheduler).toHaveBeenCalledWith(
      MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
      { pattern: DAILY_RETENTION_CRON },
      {
        name: MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
        data: {},
        opts: {
          attempts: 3,
          removeOnComplete: { count: 30 },
          removeOnFail: { count: 100 },
        },
      },
    );
  });

  it('purges expired delivery_attempts and terminal deliveries older than RETENTION_DAYS in bounded batches', async () => {
    const { processor, findMany, deleteMany, deliveryFindMany, deliveryDeleteMany } = createHarness(30);
    deliveryFindMany.mockResolvedValueOnce([{ id: 'd-1' }]).mockResolvedValueOnce([]);
    const fixedNow = Date.parse('2026-11-27T03:00:00.000Z');

    // 5 expired attempts across 3 batches of size 2 ([2, 2, 1]).
    findMany
      .mockResolvedValueOnce([{ id: 'f-1' }, { id: 'f-2' }])
      .mockResolvedValueOnce([{ id: 'f-3' }, { id: 'f-4' }])
      .mockResolvedValueOnce([{ id: 'f-5' }]);

    const result = await processor.process({
      name: MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
      data: { nowMs: fixedNow, batchSize: 2, maxBatches: 10 },
    } as unknown as Job<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>);

    expect(result).toEqual({ totalDeleted: 5, totalDeliveriesDeleted: 1 });

    const cutoff = new Date('2026-10-28T03:00:00.000Z');
    expect(findMany.mock.calls[0]?.[0]).toEqual({
      where: {
        createdAt: { lt: cutoff },
        delivery: {
          createdAt: { lt: cutoff },
          status: { in: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED, DeliveryStatus.CANCELED] },
          workspace: { retentionDays: null },
        },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(deleteMany).toHaveBeenCalledTimes(3);
    expect(deliveryFindMany).toHaveBeenCalledTimes(1);
    expect(deliveryDeleteMany).toHaveBeenCalledTimes(1);
  });

  it('honours a custom RETENTION_DAYS value and only targets terminal statuses', () => {
    const now = Date.parse('2026-11-27T03:00:00.000Z');

    expect(resolveRetentionCutoff(7, now).toISOString()).toBe('2026-11-20T03:00:00.000Z');
    expect(resolveRetentionCutoff(30, now).toISOString()).toBe('2026-10-28T03:00:00.000Z');
    expect([...TERMINAL_DELIVERY_STATUSES].sort()).toEqual(
      [DeliveryStatus.CANCELED, DeliveryStatus.DELIVERED, DeliveryStatus.FAILED].sort(),
    );
  });

  it('applies each workspace retention window separately', async () => {
    const { processor, findMany } = createHarness(30, [7, 30, null]);
    const nowMs = Date.parse('2026-11-27T03:00:00.000Z');

    await processor.process({ data: { nowMs } } as unknown as Job<
      CleanupDeliveryAttemptsJobPayload,
      RetentionCleanupResult,
      string
    >);

    const applied = findMany.mock.calls.map((call) => {
      const { where } = call[0] as {
        where: { createdAt: { lt: Date }; delivery: { workspace: { retentionDays: number | null } } };
      };
      return [where.delivery.workspace.retentionDays, where.createdAt.lt.toISOString().slice(0, 10)];
    });
    expect(applied).toEqual([
      [7, '2026-11-20'],
      [30, '2026-10-28'],
      [null, '2026-10-28'],
    ]);
  });

  it('performs no deletes when nothing expired and respects the maxBatches ceiling', async () => {
    const emptyHarness = createHarness();
    const emptyResult = await emptyHarness.processor.process({
      name: MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
      data: { nowMs: Date.now() },
    } as unknown as Job<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>);
    expect(emptyResult.totalDeleted).toBe(0);
    expect(emptyHarness.deleteMany).not.toHaveBeenCalled();

    const cappedHarness = createHarness();
    cappedHarness.findMany.mockResolvedValue([{ id: 'row-a' }, { id: 'row-b' }]);
    const cappedResult = await cappedHarness.processor.process({
      name: MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
      data: { nowMs: Date.now(), batchSize: 2, maxBatches: 2 },
    } as unknown as Job<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>);

    // 2 batches * 2 rows = 4 rows max
    expect(cappedResult.totalDeleted).toBe(4);
    expect(cappedHarness.deleteMany).toHaveBeenCalledTimes(2);
    expect(cappedResult.totalDeliveriesDeleted).toBe(0);
  });
});

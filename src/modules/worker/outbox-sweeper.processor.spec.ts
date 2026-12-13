import type { RedisService } from '../../common/redis/redis.service.js';
import type { Job, Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  DELIVERY_JOB_NAMES,
  KESTREL_BACKOFF_TYPE,
  OUTBOX_SWEEPER_JOB_NAMES,
} from '../../common/queue/queue.constants.js';
import { DeliveryStatus, EventDirection } from '../../generated/prisma/enums.js';
import {
  OUTBOX_SWEEP_BATCH_SIZE,
  OUTBOX_SWEEPER_SCHEDULER_ID,
  OutboxSweeperProcessor,
} from './outbox-sweeper.processor.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');

function createHarness(rows: unknown[] = []) {
  const findMany = vi.fn().mockResolvedValue(rows);
  const addBulk = vi.fn().mockResolvedValue([]);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const getJob = vi.fn().mockResolvedValue(undefined);
  const upsertJobScheduler = vi.fn().mockResolvedValue({});
  const setNxEx = vi.fn().mockResolvedValue(true);
  const processor = new OutboxSweeperProcessor(
    { delivery: { findMany, updateMany } } as unknown as PrismaService,
    { upsertJobScheduler } as unknown as Queue,
    { addBulk, getJob } as unknown as Queue,
    { setNxEx } as unknown as RedisService,
  );
  const run = (data: Record<string, unknown> = { nowMs: NOW_MS }) =>
    processor.process({ data } as unknown as Job);
  return { processor, setNxEx, findMany, addBulk, updateMany, getJob, upsertJobScheduler, run };
}

describe('OutboxSweeperProcessor', () => {
  it('registers a 60s repeatable scheduler named outbox-sweeper-cron', async () => {
    const { processor, upsertJobScheduler } = createHarness();
    await processor.onModuleInit();
    expect(upsertJobScheduler).toHaveBeenCalledWith(
      OUTBOX_SWEEPER_SCHEDULER_ID,
      { every: 60_000 },
      expect.objectContaining({ name: OUTBOX_SWEEPER_JOB_NAMES.SWEEP_PENDING_DELIVERIES }),
    );
    expect(OUTBOX_SWEEPER_SCHEDULER_ID).toBe('outbox-sweeper-cron');
  });

  it('queries stranded rows of every recoverable status, least recently touched first, bounded to 200', async () => {
    const { findMany, run } = createHarness();
    await run();
    const args = findMany.mock.calls[0]?.[0] as {
      where: { updatedAt: { lt: Date }; OR: { status: string }[] };
      orderBy: unknown;
      take: number;
    };
    expect(args.where.updatedAt.lt.getTime()).toBe(NOW_MS - 30_000);
    expect(new Set(args.where.OR.map((c) => c.status))).toEqual(
      new Set([
        DeliveryStatus.PENDING,
        DeliveryStatus.RETRYING,
        DeliveryStatus.SCHEDULED,
        DeliveryStatus.PROCESSING,
      ]),
    );
    expect(args.orderBy).toEqual({ updatedAt: 'asc' });
    expect(args.take).toBe(OUTBOX_SWEEP_BATCH_SIZE);
    expect(OUTBOX_SWEEP_BATCH_SIZE).toBe(200);
  });

  it('does not touch the delivery queue when nothing is stale', async () => {
    const { addBulk, run } = createHarness([]);
    await expect(run()).resolves.toEqual({ scanned: 0, requeued: 0 });
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('re-enqueues stale rows with deterministic jobId = delivery.id so existing jobs are deduplicated', async () => {
    const { addBulk, run } = createHarness([
      {
        id: 'd-1',
        workspaceId: 'w-1',
        eventId: 'e-1',
        maxAttempts: 5,
        attemptCount: 0,
        event: { direction: EventDirection.OUTBOUND },
      },
      {
        id: 'd-2',
        workspaceId: 'w-1',
        eventId: 'e-2',
        maxAttempts: 3,
        attemptCount: 0,
        event: { direction: EventDirection.INBOUND },
      },
    ]);

    await expect(run()).resolves.toEqual({ scanned: 2, requeued: 2 });

    expect(addBulk).toHaveBeenCalledWith([
      {
        name: DELIVERY_JOB_NAMES.DELIVER_OUTBOUND,
        data: { deliveryId: 'd-1', workspaceId: 'w-1', eventId: 'e-1' },
        opts: { jobId: 'd-1', attempts: 5, backoff: { type: KESTREL_BACKOFF_TYPE } },
      },
      {
        name: DELIVERY_JOB_NAMES.DELIVER_INBOUND,
        data: { deliveryId: 'd-2', workspaceId: 'w-1', eventId: 'e-2' },
        opts: { jobId: 'd-2', attempts: 3, backoff: { type: KESTREL_BACKOFF_TYPE } },
      },
    ]);
  });

  it('is safe to run repeatedly: each tick reuses the same jobIds', async () => {
    const row = {
      id: 'd-1',
      workspaceId: 'w-1',
      eventId: 'e-1',
      maxAttempts: 5,
        attemptCount: 0,
      event: { direction: EventDirection.OUTBOUND },
    };
    const { addBulk, run } = createHarness([row]);
    await run();
    await run();
    const ids = addBulk.mock.calls.map(
      (call) => (call[0] as { opts: { jobId: string } }[])[0]?.opts.jobId,
    );
    expect(ids).toEqual(['d-1', 'd-1']);
  });

  const stranded = (status: string) => ({
    id: 'd-1',
    status,
    workspaceId: 'w-1',
    eventId: 'e-1',
    attemptCount: 1,
    maxAttempts: 5,
    event: { direction: EventDirection.OUTBOUND },
  });

  it('leaves a delivery with a live job alone', async () => {
    const { addBulk, getJob, run } = createHarness([stranded(DeliveryStatus.PENDING)]);
    getJob.mockResolvedValue({ getState: async () => 'waiting' });
    await expect(run()).resolves.toEqual({ scanned: 1, requeued: 0 });
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('replaces a finished job and releases an abandoned PROCESSING row', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const { addBulk, getJob, updateMany, run } = createHarness([
      stranded(DeliveryStatus.PROCESSING),
    ]);
    getJob.mockResolvedValue({ getState: async () => 'completed', remove });
    await expect(run()).resolves.toEqual({ scanned: 1, requeued: 1 });
    expect(remove).toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'd-1', status: DeliveryStatus.PROCESSING },
      data: { status: DeliveryStatus.RETRYING },
    });
    expect(addBulk).toHaveBeenCalled();
  });
});

it('limits bulk dispatch globally and preserves the outbox on contention', async () => {
  const { processor, findMany, addBulk, setNxEx, updateMany } = createHarness([
    { id: 'd', workspaceId: 'w', eventId: 'e', event: { direction: 'INBOUND' }, attemptCount: 2, maxAttempts: 5 },
  ]);
  const tick = { name: 'dispatch-bulk-replay', data: {} } as unknown as Job;
  setNxEx.mockResolvedValueOnce(false);
  await processor.process(tick);
  expect(addBulk).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
  await processor.process(tick);
  expect(setNxEx).toHaveBeenCalledWith('kmq:bulk-replay:dispatch', 1, '1');
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    take: 10, where: { status: 'PENDING', bulkReplayPending: true },
  }));
  expect(addBulk).toHaveBeenCalledWith([expect.objectContaining({
    name: 'deliver-inbound', opts: expect.objectContaining({ jobId: 'd', attempts: 7 }),
  })]);
});

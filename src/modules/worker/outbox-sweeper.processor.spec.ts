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
  const upsertJobScheduler = vi.fn().mockResolvedValue({});
  const processor = new OutboxSweeperProcessor(
    { delivery: { findMany } } as unknown as PrismaService,
    { upsertJobScheduler } as unknown as Queue,
    { addBulk } as unknown as Queue,
  );
  const run = (data: Record<string, unknown> = { nowMs: NOW_MS }) =>
    processor.process({ data } as unknown as Job);
  return { processor, findMany, addBulk, upsertJobScheduler, run };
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

  it('queries PENDING deliveries older than 30s, oldest first, bounded to 200', async () => {
    const { findMany, run } = createHarness();
    await run();
    const args = findMany.mock.calls[0]?.[0] as {
      where: { status: string; createdAt: { lt: Date } };
      orderBy: unknown;
      take: number;
    };
    expect(args.where.status).toBe(DeliveryStatus.PENDING);
    expect(args.where.createdAt.lt.getTime()).toBe(NOW_MS - 30_000);
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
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
        event: { direction: EventDirection.OUTBOUND },
      },
      {
        id: 'd-2',
        workspaceId: 'w-1',
        eventId: 'e-2',
        maxAttempts: 3,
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
});

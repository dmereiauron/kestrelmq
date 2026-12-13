import { RedisService } from '../../common/redis/redis.service.js';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, type OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { CLAIMABLE_STATUSES, removeDeliveryJob } from '../../common/queue/delivery-jobs.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  DELIVERIES_QUEUE,
  DELIVERY_JOB_NAMES,
  type DeliveryJobPayload,
  KESTREL_BACKOFF_TYPE,
  OUTBOX_SWEEPER_JOB_NAMES,
  OUTBOX_SWEEPER_QUEUE,
  type OutboxSweepJobPayload,
} from '../../common/queue/queue.constants.js';
import { DeliveryStatus, EventDirection } from '../../generated/prisma/enums.js';

const BULK_REPLAY = 'dispatch-bulk-replay';
const BULK_LIMIT = 10;

export const OUTBOX_SWEEPER_SCHEDULER_ID = 'outbox-sweeper-cron' as const;
export const OUTBOX_SWEEP_INTERVAL_MS = 60_000;
export const OUTBOX_STALE_AFTER_MS = 30_000;
export const OUTBOX_SWEEP_BATCH_SIZE = 200;
/** A `PROCESSING` row older than this belongs to a dead worker (provider timeout is 10s). */
export const PROCESSING_LEASE_MS = 5 * 60_000;

export interface OutboxSweepResult {
  /** Stale deliveries found this tick. */
  readonly scanned: number;
  /** Jobs actually re-submitted (rows with a live job are left alone). */
  readonly requeued: number;
}

/**
 * Recovers deliveries that have no live BullMQ job: `PENDING` rows whose enqueue was lost, overdue
 * `SCHEDULED`/`RETRYING` rows, and `PROCESSING` rows abandoned by a dead worker. Jobs use
 * `jobId = delivery.id`; a waiting, delayed or active job is left untouched, a finished one is replaced.
 */
@Processor(OUTBOX_SWEEPER_QUEUE, { concurrency: 1 })
export class OutboxSweeperProcessor extends WorkerHost implements OnModuleInit {
  readonly #logger = new Logger(OutboxSweeperProcessor.name);
  readonly #prismaService: PrismaService;
  readonly #sweeperQueue: Queue<OutboxSweepJobPayload, OutboxSweepResult, string>;
  readonly #deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>;

  constructor(
    prismaService: PrismaService,
    @InjectQueue(OUTBOX_SWEEPER_QUEUE)
    sweeperQueue: Queue<OutboxSweepJobPayload, OutboxSweepResult, string>,
    @InjectQueue(DELIVERIES_QUEUE) deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>,
    private readonly redis: RedisService,
  ) {
    super();
    this.#prismaService = prismaService;
    this.#sweeperQueue = sweeperQueue;
    this.#deliveriesQueue = deliveriesQueue;
  }

  async onModuleInit(): Promise<void> {
    await this.#sweeperQueue.upsertJobScheduler(BULK_REPLAY, { every: 1000 }, {
      name: BULK_REPLAY, data: {},
    });
    await this.#sweeperQueue.upsertJobScheduler(
      OUTBOX_SWEEPER_SCHEDULER_ID,
      { every: OUTBOX_SWEEP_INTERVAL_MS },
      {
        name: OUTBOX_SWEEPER_JOB_NAMES.SWEEP_PENDING_DELIVERIES,
        data: {},
      },
    );
  }

  override async process(
    job: Job<OutboxSweepJobPayload, OutboxSweepResult, string>,
  ): Promise<OutboxSweepResult> {
    const bulk = job.name === BULK_REPLAY;
    const nowMs = job.data?.nowMs ?? Date.now();
    const batchSize = Math.max(1, job.data?.batchSize ?? OUTBOX_SWEEP_BATCH_SIZE);
    const cutoff = new Date(nowMs - OUTBOX_STALE_AFTER_MS);

    const stale = await this.#prismaService.delivery.findMany({
      where: bulk ? {
        status: DeliveryStatus.PENDING, bulkReplayPending: true,
      } : {
        NOT: { status: DeliveryStatus.PENDING, bulkReplayPending: true },
        updatedAt: { lt: cutoff },
        OR: [
          { status: DeliveryStatus.PENDING },
          { status: DeliveryStatus.RETRYING, nextRetryAt: { lt: cutoff } },
          { status: DeliveryStatus.SCHEDULED, nextRetryAt: { lt: cutoff } },
          {
            status: DeliveryStatus.SCHEDULED,
            nextRetryAt: null,
            event: { scheduledFor: { lt: cutoff } },
          },
          {
            status: DeliveryStatus.PROCESSING,
            updatedAt: { lt: new Date(nowMs - PROCESSING_LEASE_MS) },
          },
        ],
      },
      select: {
        id: true,
        status: true,
        workspaceId: true,
        eventId: true,
        updatedAt: true,
        attemptCount: true,
        maxAttempts: true,
        event: { select: { direction: true } },
      },
      orderBy: bulk ? [{ updatedAt: 'asc' }, { id: 'asc' }] : { updatedAt: 'asc' },
      take: bulk ? BULK_LIMIT : batchSize,
    });

    const orphaned: typeof stale = [];
    const queued: string[] = [];
    for (const delivery of stale) {
      const existing = await this.#deliveriesQueue.getJob(delivery.id);
      if (existing) {
        const state = await existing.getState();
        if (state !== 'completed' && state !== 'failed' && state !== 'unknown') {
          queued.push(delivery.id);
          continue;
        }
        await removeDeliveryJob(this.#deliveriesQueue, delivery.id);
      }
      if (delivery.status === DeliveryStatus.PROCESSING) {
        const released = await this.#prismaService.delivery.updateMany({
          where: { id: delivery.id, status: DeliveryStatus.PROCESSING },
          data: { status: DeliveryStatus.RETRYING },
        });
        if (released.count === 0) {
          continue;
        }
      }
      orphaned.push(delivery);
    }

    // Rotate rows that are merely backlogged to the end, so they cannot starve orphaned ones.
    if (!bulk && queued.length > 0) {
      await this.#prismaService.delivery.updateMany({
        where: { id: { in: queued }, status: { in: [...CLAIMABLE_STATUSES] } },
        data: { updatedAt: new Date(nowMs) },
      });
    }

    if (orphaned.length === 0) {
      return { scanned: stale.length, requeued: 0 };
    }

    // Reserve one global batch immediately before enqueue, after queue state checks.
    if (bulk && !(await this.redis.setNxEx('kmq:bulk-replay:dispatch', 1, '1'))) {
      return { scanned: stale.length, requeued: 0 };
    }
    await this.#deliveriesQueue.addBulk(
      orphaned.map((delivery) => ({
        name:
          delivery.event.direction === EventDirection.INBOUND
            ? DELIVERY_JOB_NAMES.DELIVER_INBOUND
            : DELIVERY_JOB_NAMES.DELIVER_OUTBOUND,
        data: {
          deliveryId: delivery.id,
          workspaceId: delivery.workspaceId,
          eventId: delivery.eventId,
        },
        opts: {
          jobId: delivery.id,
          // `attempts` is compared with the cumulative attempt number; replays get a fresh budget.
          attempts:
            !bulk && delivery.attemptCount < delivery.maxAttempts
              ? delivery.maxAttempts
              : delivery.attemptCount + delivery.maxAttempts,
          backoff: { type: KESTREL_BACKOFF_TYPE },
        },
      })),
    );

    if (bulk) {
      for (const { id, workspaceId, updatedAt } of orphaned) {
        await this.#prismaService.delivery.updateMany({
          where: { id, workspaceId, updatedAt, bulkReplayPending: true, status: DeliveryStatus.PENDING },
          data: { bulkReplayPending: false },
        });
      }
      return { scanned: stale.length, requeued: orphaned.length };
    }
    this.#logger.warn(`Outbox sweeper re-submitted ${orphaned.length} stranded deliveries`);
    return { scanned: stale.length, requeued: orphaned.length };
  }
}

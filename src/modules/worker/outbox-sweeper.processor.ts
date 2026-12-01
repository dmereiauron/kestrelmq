import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, type OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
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

export const OUTBOX_SWEEPER_SCHEDULER_ID = 'outbox-sweeper-cron' as const;
export const OUTBOX_SWEEP_INTERVAL_MS = 60_000;
export const OUTBOX_STALE_AFTER_MS = 30_000;
export const OUTBOX_SWEEP_BATCH_SIZE = 200;

export interface OutboxSweepResult {
  /** Stale `PENDING` deliveries found this tick. */
  readonly scanned: number;
  /** Jobs submitted to the delivery queue (BullMQ ignores ids that already exist). */
  readonly requeued: number;
}

/**
 * Transactional-outbox recovery: a delivery row is committed before its BullMQ job is enqueued, so a crash or
 * Redis outage in between leaves a `PENDING` row without a job. This sweeper re-enqueues such rows. Jobs use the
 * deterministic `jobId = delivery.id`, so BullMQ drops the add when a job for that delivery already exists.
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
  ) {
    super();
    this.#prismaService = prismaService;
    this.#sweeperQueue = sweeperQueue;
    this.#deliveriesQueue = deliveriesQueue;
  }

  async onModuleInit(): Promise<void> {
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
    const nowMs = job.data?.nowMs ?? Date.now();
    const batchSize = Math.max(1, job.data?.batchSize ?? OUTBOX_SWEEP_BATCH_SIZE);
    const cutoff = new Date(nowMs - OUTBOX_STALE_AFTER_MS);

    const stale = await this.#prismaService.delivery.findMany({
      where: { status: DeliveryStatus.PENDING, createdAt: { lt: cutoff } },
      select: {
        id: true,
        workspaceId: true,
        eventId: true,
        maxAttempts: true,
        event: { select: { direction: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    if (stale.length === 0) {
      return { scanned: 0, requeued: 0 };
    }

    await this.#deliveriesQueue.addBulk(
      stale.map((delivery) => ({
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
          attempts: delivery.maxAttempts,
          backoff: { type: KESTREL_BACKOFF_TYPE },
        },
      })),
    );

    this.#logger.warn(`Outbox sweeper re-submitted ${stale.length} stale PENDING deliveries`);
    return { scanned: stale.length, requeued: stale.length };
  }
}

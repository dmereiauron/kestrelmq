import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, type OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  type CleanupDeliveryAttemptsJobPayload,
  MAINTENANCE_JOB_NAMES,
  MAINTENANCE_QUEUE,
} from '../../common/queue/queue.constants.js';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../../config/env.validation.js';
import { DeliveryStatus } from '../../generated/prisma/enums.js';

export const DAILY_RETENTION_CRON = '0 3 * * *' as const;
export const DEFAULT_RETENTION_BATCH_SIZE = 1_000;
export const DEFAULT_MAX_BATCHES = 100;

const MS_PER_DAY = 24 * 60 * 60 * 1_000;

export const TERMINAL_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  DeliveryStatus.DELIVERED,
  DeliveryStatus.FAILED,
  DeliveryStatus.CANCELED,
];

/** Rows created before this instant are past the retention window. */
export function resolveRetentionCutoff(retentionDays: number, nowMs: number): Date {
  return new Date(nowMs - retentionDays * MS_PER_DAY);
}

export interface RetentionCleanupResult {
  /** Deleted `delivery_attempts`. */
  readonly totalDeleted: number;
  /** Deleted terminal `deliveries`. */
  readonly totalDeliveriesDeleted: number;
}

@Processor(MAINTENANCE_QUEUE, {
  concurrency: 1,
})
export class RetentionProcessor extends WorkerHost implements OnModuleInit {
  readonly #logger = new Logger(RetentionProcessor.name);
  readonly #prismaService: PrismaService;
  readonly #maintenanceQueue: Queue<
    CleanupDeliveryAttemptsJobPayload,
    RetentionCleanupResult,
    string
  >;

  readonly #retentionDays: number;

  constructor(
    prismaService: PrismaService,
    configService: ConfigService<EnvConfig, true>,
    @InjectQueue(MAINTENANCE_QUEUE)
    maintenanceQueue: Queue<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>,
  ) {
    super();
    this.#prismaService = prismaService;
    this.#retentionDays = configService.get('RETENTION_DAYS', { infer: true });
    this.#maintenanceQueue = maintenanceQueue;
  }

  async onModuleInit(): Promise<void> {
    await this.#maintenanceQueue.upsertJobScheduler(
      MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
      {
        pattern: DAILY_RETENTION_CRON,
      },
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
  }

  override async process(
    job: Job<CleanupDeliveryAttemptsJobPayload, RetentionCleanupResult, string>,
  ): Promise<RetentionCleanupResult> {
    const nowMs = job.data?.nowMs ?? Date.now();
    const batchSize = Math.max(1, job.data?.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE);
    const maxBatches = Math.max(1, job.data?.maxBatches ?? DEFAULT_MAX_BATCHES);

    let totalDeleted = 0;
    let totalDeliveriesDeleted = 0;

    // One pass per distinct retention window; workspaces without one use `RETENTION_DAYS`.
    const windows = await this.#prismaService.workspace.findMany({
      distinct: ['retentionDays'],
      select: { retentionDays: true },
    });

    for (const { retentionDays } of windows) {
      const cutoffDate = resolveRetentionCutoff(retentionDays ?? this.#retentionDays, nowMs);
      const expiredDeliveryWhere = {
        createdAt: { lt: cutoffDate },
        status: { in: [...TERMINAL_DELIVERY_STATUSES] },
        workspace: { retentionDays },
      };

      // Attempts first, in bounded batches, so the delivery delete never cascades a huge set.
      for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
        const expiredBatch = await this.#prismaService.deliveryAttempt.findMany({
          where: { createdAt: { lt: cutoffDate }, delivery: expiredDeliveryWhere },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
          take: batchSize,
        });
        if (expiredBatch.length === 0) {
          break;
        }
        const { count } = await this.#prismaService.deliveryAttempt.deleteMany({
          where: { id: { in: expiredBatch.map((item) => item.id) } },
        });
        totalDeleted += count;
        if (expiredBatch.length < batchSize) {
          break;
        }
      }

      for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
        const expiredBatch = await this.#prismaService.delivery.findMany({
          where: expiredDeliveryWhere,
          select: { id: true },
          orderBy: { createdAt: 'asc' },
          take: batchSize,
        });
        if (expiredBatch.length === 0) {
          break;
        }
        const { count } = await this.#prismaService.delivery.deleteMany({
          where: { id: { in: expiredBatch.map((item) => item.id) } },
        });
        totalDeliveriesDeleted += count;
        if (expiredBatch.length < batchSize) {
          break;
        }
      }
    }

    // Expired rotation-grace secrets are already ignored lazily at signing time; null them out here.
    const { count: expiredSecretsCleared } = await this.#prismaService.workspace.updateMany({
      where: { previousSigningSecretExpiresAt: { lte: new Date(nowMs) } },
      data: { previousSigningSecretEncrypted: null, previousSigningSecretExpiresAt: null },
    });

    this.#logger.log(
      JSON.stringify({
        job: MAINTENANCE_JOB_NAMES.CLEANUP_DELIVERY_ATTEMPTS,
        totalDeleted,
        totalDeliveriesDeleted,
        expiredSecretsCleared,
      }),
    );

    return { totalDeleted, totalDeliveriesDeleted };
  }
}

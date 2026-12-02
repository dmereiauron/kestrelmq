import 'reflect-metadata';
import { getQueueToken, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { PrismaService } from './common/prisma/prisma.service.js';
import {
  DELIVERIES_DLQ_QUEUE,
  DELIVERIES_QUEUE,
  MAINTENANCE_QUEUE,
  OUTBOX_SWEEPER_QUEUE,
} from './common/queue/queue.constants.js';
import { RedisService } from './common/redis/redis.service.js';
import type { EnvConfig } from './config/env.validation.js';
import {
  GracefulShutdown,
  registerShutdownHandlers,
  type ShutdownStep,
} from './modules/worker/graceful-shutdown.js';
import { UsageReporterService } from './modules/usage-reporter/usage-reporter.service.js';
import { DeliveryProcessor } from './modules/worker/delivery.processor.js';
import { OutboxSweeperProcessor } from './modules/worker/outbox-sweeper.processor.js';
import { RetentionProcessor } from './modules/worker/retention.processor.js';
import { WorkerModule } from './modules/worker/worker.module.js';

const logger = new Logger('WorkerBootstrap');

async function bootstrapWorker(): Promise<void> {
  const appContext = await NestFactory.createApplicationContext(WorkerModule);
  const configService = appContext.get<ConfigService<EnvConfig, true>>(ConfigService);

  const processors: readonly WorkerHost[] = [
    appContext.get(DeliveryProcessor),
    appContext.get(RetentionProcessor),
    appContext.get(OutboxSweeperProcessor),
  ];
  const queues = [
    DELIVERIES_QUEUE,
    DELIVERIES_DLQ_QUEUE,
    MAINTENANCE_QUEUE,
    OUTBOX_SWEEPER_QUEUE,
  ].map((name) =>
    appContext.get<Queue>(getQueueToken(name), { strict: false }),
  );
  const prismaService = appContext.get(PrismaService);
  const redisService = appContext.get(RedisService);
  const usageReporter = appContext.get(UsageReporterService, { strict: false });

  // Dependency order: stop consuming (waits for in-flight jobs) -> usage flush -> queues -> Prisma -> Redis -> context.
  const steps: readonly ShutdownStep[] = [
    {
      name: 'bullmq-workers',
      close: async (force) => {
        await Promise.all(processors.map((processor) => processor.worker.close(force)));
      },
    },
    {
      name: 'usage-flush',
      close: async (force) => {
        if (!force) {
          await usageReporter.shutdown();
        }
      },
    },
    {
      name: 'bullmq-queues',
      close: async () => {
        await Promise.all(queues.map((queue) => queue.close()));
      },
    },
    { name: 'prisma', close: () => prismaService.$disconnect() },
    { name: 'redis', close: () => redisService.onApplicationShutdown() },
    { name: 'nest-context', close: () => appContext.close() },
  ];

  const shutdown = new GracefulShutdown({
    steps,
    timeoutMs: configService.get('WORKER_SHUTDOWN_TIMEOUT_MS', { infer: true }),
    logger,
  });
  registerShutdownHandlers(process, shutdown);

  logger.log('KestrelMQ background delivery worker started (no HTTP listener).');
}

void bootstrapWorker();

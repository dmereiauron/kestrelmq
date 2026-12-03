import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ConnectionOptions } from 'bullmq';
import type { EnvConfig } from '../../config/env.validation.js';
import { QueueBackpressureService } from './queue-backpressure.service.js';
import {
  ALERTS_QUEUE,
  DEFAULT_DELIVERY_MAX_ATTEMPTS,
  DELIVERIES_DLQ_QUEUE,
  DELIVERIES_QUEUE,
  KESTREL_BACKOFF_TYPE,
  MAINTENANCE_QUEUE,
  OUTBOX_SWEEPER_QUEUE,
} from './queue.constants.js';

export function buildBullConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const port = parsed.port.length > 0 ? Number(parsed.port) : 6379;
  const dbSegment = parsed.pathname.replace(/^\//, '');
  const db =
    dbSegment.length > 0 && /^\d+$/.test(dbSegment) ? Number.parseInt(dbSegment, 10) : undefined;

  const username = parsed.username.length > 0 ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password.length > 0 ? decodeURIComponent(parsed.password) : undefined;

  return {
    host: parsed.hostname || '127.0.0.1',
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<EnvConfig, true>) => ({
        connection: buildBullConnectionOptions(configService.get('REDIS_URL', { infer: true })),
      }),
    }),
    BullModule.registerQueue(
      {
        name: DELIVERIES_QUEUE,
        defaultJobOptions: {
          attempts: DEFAULT_DELIVERY_MAX_ATTEMPTS,
          backoff: {
            type: KESTREL_BACKOFF_TYPE,
          },
          removeOnComplete: {
            count: 1000,
            age: 86_400,
          },
          removeOnFail: false,
        },
      },
      {
        name: DELIVERIES_DLQ_QUEUE,
        defaultJobOptions: {
          removeOnComplete: false,
          removeOnFail: false,
        },
      },
      {
        name: OUTBOX_SWEEPER_QUEUE,
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: { count: 10 },
          removeOnFail: { count: 50 },
        },
      },
      {
        name: ALERTS_QUEUE,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 5_000 },
          // Completed ids are kept for a while so a retried enqueue with the same dedupe key is a no-op.
          removeOnComplete: { age: 86_400, count: 1000 },
          removeOnFail: { age: 7 * 86_400 },
        },
      },
      {
        name: MAINTENANCE_QUEUE,
        defaultJobOptions: {
          attempts: 3,
          removeOnComplete: {
            count: 30,
          },
          removeOnFail: {
            count: 100,
          },
        },
      },
    ),
  ],
  providers: [QueueBackpressureService],
  exports: [BullModule, QueueBackpressureService],
})
export class QueueModule {}

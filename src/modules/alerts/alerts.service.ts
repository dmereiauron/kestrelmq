import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { ALERT_JOB_NAMES, ALERTS_QUEUE } from '../../common/queue/queue.constants.js';
import { RedisService } from '../../common/redis/redis.service.js';
import {
  type AlertEvent,
  type AlertJobPayload,
  MAX_ALERT_ERROR_CHARS,
  type QuotaAlertType,
} from './alert.types.js';

export const DLQ_ALERT_DEBOUNCE_SEC = 300;
export const TEST_ALERT_COOLDOWN_SEC = 10;

export interface QuotaAlertInput {
  readonly type: QuotaAlertType;
  readonly periodKey: string;
  readonly used: number;
  readonly limit: number;
}

@Injectable()
export class AlertsService {
  readonly #logger = new Logger(AlertsService.name);
  readonly #queue: Queue<AlertJobPayload, unknown, string>;
  readonly #redisService: RedisService;
  readonly #prismaService: PrismaService;

  constructor(
    @InjectQueue(ALERTS_QUEUE) queue: Queue<AlertJobPayload, unknown, string>,
    redisService: RedisService,
    prismaService: PrismaService,
  ) {
    this.#queue = queue;
    this.#redisService = redisService;
    this.#prismaService = prismaService;
  }

  /**
   * At most one alert per workspace and event name per window, so a downstream outage does not flood the
   * destination. Never throws: alerting must not affect delivery bookkeeping.
   */
  async enqueueDlqAlert(input: {
    readonly workspaceId: string;
    readonly deliveryId: string;
    readonly eventName: string;
    readonly error: string;
  }): Promise<void> {
    const eventHash = createHash('sha256').update(input.eventName).digest('hex').slice(0, 32);
    const key = `alert:debounce:dlq:${input.workspaceId}:${eventHash}`;
    try {
      const token = randomUUID();
      if (!(await this.#redisService.setNxEx(key, DLQ_ALERT_DEBOUNCE_SEC, token))) {
        return;
      }
      try {
        await this.#add({
          type: 'dlq.threshold',
          workspaceId: input.workspaceId,
          deliveryId: input.deliveryId,
          eventName: input.eventName,
          error: input.error.slice(0, MAX_ALERT_ERROR_CHARS),
          timestamp: new Date().toISOString(),
        });
      } catch (error: unknown) {
        // Give the window back so the next failure can still alert.
        await this.#redisService.compareAndDel(key, token);
        throw error;
      }
    } catch (error: unknown) {
      this.#logger.error(
        `Failed to enqueue DLQ alert for delivery ${input.deliveryId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async enqueueTestAlert(workspaceId: string): Promise<void> {
    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: { alertWebhookUrl: true },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }
    if (!workspace.alertWebhookUrl) {
      throw new BadRequestException('Save an alert webhook URL before sending a test alert');
    }
    const allowed = await this.#redisService.setNxEx(
      `alert:test:${workspaceId}`,
      TEST_ALERT_COOLDOWN_SEC,
      '1',
    );
    if (!allowed) {
      throw new HttpException(
        'A test alert was sent moments ago; try again shortly',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await this.#add({ type: 'alert.test', workspaceId, timestamp: new Date().toISOString() });
  }

  /** One job per workspace, month and level, so a retried control-plane request does not alert twice. */
  async enqueueQuotaAlert(workspaceId: string, input: QuotaAlertInput): Promise<void> {
    await this.#add(
      {
        type: input.type,
        workspaceId,
        periodKey: input.periodKey,
        used: input.used,
        limit: input.limit,
        timestamp: new Date().toISOString(),
      },
      `${input.type}_${workspaceId}_${input.periodKey}_${input.limit}`,
    );
  }

  async #add(event: AlertEvent, jobId?: string): Promise<void> {
    await this.#queue.add(
      ALERT_JOB_NAMES.SEND_ALERT,
      { event },
      jobId !== undefined ? { jobId } : {},
    );
  }
}

import type { ReplayFailedDto } from './dto/replay-failed.dto.js';
import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, HttpException, Logger, Injectable, NotFoundException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  DELIVERIES_QUEUE,
  DELIVERY_JOB_NAMES,
  type DeliveryJobPayload,
  KESTREL_BACKOFF_TYPE,
} from '../../common/queue/queue.constants.js';
import { maskSensitiveData } from '../../common/utils/mask-sensitive.util.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  DeliveryStatus,
  EventDirection,
  type IntegrationChannel,
  type IntegrationProvider,
  type TriggerSource,
} from '../../generated/prisma/enums.js';
import type { ListDeliveriesQueryDto } from './dto/list-deliveries-query.dto.js';
import { decodeDeliveryCursor, encodeDeliveryCursor } from './utils/delivery-cursor.util.js';

export const DEFAULT_DELIVERIES_PAGE_LIMIT = 20;
export const MAX_DELIVERIES_PAGE_LIMIT = 100;

const CANCELABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  DeliveryStatus.PENDING,
  DeliveryStatus.SCHEDULED,
  DeliveryStatus.RETRYING,
  DeliveryStatus.PAUSED,
]);

export interface DeliveryListItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventId: string;
  readonly routingRuleId: string | null;
  readonly integrationId: string | null;
  readonly status: DeliveryStatus;
  readonly triggeredBy: TriggerSource;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly event: {
    readonly id: string;
    readonly eventName: string;
    readonly direction: EventDirection;
    readonly scheduledFor: Date | null;
    readonly createdAt: Date;
  };
  readonly integration: {
    readonly id: string;
    readonly name: string;
    readonly channel: IntegrationChannel;
    readonly provider: IntegrationProvider;
  } | null;
}

export interface PaginatedDeliveriesResponse {
  readonly data: readonly DeliveryListItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface DeliveryAttemptAuditItem {
  readonly id: string;
  readonly deliveryId: string;
  readonly attemptNumber: number;
  readonly requestPayload: unknown;
  readonly responseStatus: number | null;
  readonly responseBody: string | null;
  readonly errorMessage: string | null;
  readonly durationMs: number;
  readonly createdAt: Date;
}

export interface DeliveryDetailResponse extends DeliveryListItem {
  readonly event: {
    readonly id: string;
    readonly eventName: string;
    readonly direction: EventDirection;
    readonly recipient: unknown;
    readonly payload: unknown;
    readonly scheduledFor: Date | null;
    readonly schemaWarnings: Prisma.JsonValue | null;
    readonly inboundSourceId: string | null;
    readonly createdAt: Date;
  };
  readonly integration: {
    readonly id: string;
    readonly name: string;
    readonly channel: IntegrationChannel;
    readonly provider: IntegrationProvider;
    readonly isActive: boolean;
  } | null;
  readonly routingRule: {
    readonly id: string;
    readonly eventName: string;
    readonly templateId: string | null;
    readonly targetOverride: string | null;
    readonly condition: Prisma.JsonValue | null;
    readonly payloadTransform: string | null;
    readonly isActive: boolean;
  } | null;
  readonly attempts: readonly DeliveryAttemptAuditItem[];
}

export interface ReplayDeliveryResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventId: string;
  readonly status: DeliveryStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: Date | null;
  readonly replayed: true;
  readonly jobId: string;
}

export interface CancelDeliveryResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventId: string;
  readonly status: DeliveryStatus;
  readonly nextRetryAt: Date | null;
  readonly canceled: true;
  readonly removedFromQueue: boolean;
}

@Injectable()
export class DeliveriesService {
  readonly #prismaService: PrismaService;
  readonly #deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>;

  constructor(
    prismaService: PrismaService,
    @InjectQueue(DELIVERIES_QUEUE) deliveriesQueue: Queue<DeliveryJobPayload, unknown, string>,
  ) {
    this.#prismaService = prismaService;
    this.#deliveriesQueue = deliveriesQueue;
  }

  async listDeliveries(
    workspaceId: string,
    query: ListDeliveriesQueryDto,
  ): Promise<PaginatedDeliveriesResponse> {
    const effectiveLimit = Math.min(
      MAX_DELIVERIES_PAGE_LIMIT,
      Math.max(1, query.limit ?? DEFAULT_DELIVERIES_PAGE_LIMIT),
    );

    const decodedCursor = query.cursor !== undefined ? decodeDeliveryCursor(query.cursor) : null;
    const trimmedEventName = query.eventName?.trim();

    let searchIds: string[] | undefined;
    if (query.q !== undefined) {
      const term = query.q;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(term);
      const matches = await this.#prismaService.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT d.id FROM deliveries d JOIN events e ON e.id = d.event_id
        WHERE d.workspace_id = ${workspaceId}::uuid AND e.workspace_id = ${workspaceId}::uuid
          AND (
            strpos(lower(e.event_name), lower(${term})) > 0
            OR e.idempotency_key = ${term}
            OR ${uuid ? Prisma.sql`(e.id = ${term}::uuid OR d.id = ${term}::uuid)` : Prisma.sql`FALSE`}
            OR lower(d.status::text) = lower(${term})
            OR (jsonb_typeof(e.payload) = 'object' AND e.payload ? ${term})
          )
          ${query.status !== undefined ? Prisma.sql`AND d.status::text = ${query.status}` : Prisma.empty}
          ${query.integrationId !== undefined ? Prisma.sql`AND d.integration_id = ${query.integrationId}::uuid` : Prisma.empty}
          ${trimmedEventName ? Prisma.sql`AND e.event_name = ${trimmedEventName}` : Prisma.empty}
          ${decodedCursor ? Prisma.sql`AND (d.created_at < ${decodedCursor.createdAt} OR (d.created_at = ${decodedCursor.createdAt} AND d.id < ${decodedCursor.id}::uuid))` : Prisma.empty}
        ORDER BY d.created_at DESC, d.id DESC LIMIT ${effectiveLimit + 1}
      `);
      searchIds = matches.map(({ id }) => id);
    }

    const rows = await this.#prismaService.delivery.findMany({
      where: {
        workspaceId,
        ...(searchIds !== undefined ? { id: { in: searchIds }, event: { workspaceId } } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.integrationId !== undefined ? { integrationId: query.integrationId } : {}),
        ...(trimmedEventName && trimmedEventName.length > 0
          ? { event: { eventName: trimmedEventName, ...(searchIds !== undefined ? { workspaceId } : {}) } }
          : {}),
        ...(decodedCursor !== null
          ? {
              OR: [
                { createdAt: { lt: decodedCursor.createdAt } },
                {
                  createdAt: decodedCursor.createdAt,
                  id: { lt: decodedCursor.id },
                },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: effectiveLimit + 1,
      omit: { bulkReplayPending: true },
      include: {
        event: {
          select: {
            id: true,
            eventName: true,
            direction: true,
            scheduledFor: true,
            createdAt: true,
          },
        },
        integration: {
          select: {
            id: true,
            name: true,
            channel: true,
            provider: true,
          },
        },
      },
    });

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeDeliveryCursor({ createdAt: lastRow.createdAt, id: lastRow.id })
        : null;

    return {
      data: pageRows,
      nextCursor,
      hasMore,
    };
  }

  async getDeliveryById(
    workspaceId: string,
    deliveryId: string,
  ): Promise<DeliveryDetailResponse> {
    const delivery = await this.#prismaService.delivery.findFirst({
      where: {
        id: deliveryId,
        workspaceId,
      },
      include: {
        event: {
          select: {
            id: true,
            eventName: true,
            direction: true,
            recipient: true,
            payload: true,
            scheduledFor: true,
            schemaWarnings: true,
            inboundSourceId: true,
            createdAt: true,
          },
        },
        integration: {
          select: {
            id: true,
            name: true,
            channel: true,
            provider: true,
            isActive: true,
          },
        },
        routingRule: {
          select: {
            id: true,
            eventName: true,
            templateId: true,
            targetOverride: true,
            condition: true,
            payloadTransform: true,
            isActive: true,
          },
        },
        attempts: {
          orderBy: [{ attemptNumber: 'asc' }, { createdAt: 'asc' }],
        },
      },
    });

    if (!delivery) {
      throw new NotFoundException('Delivery not found');
    }

    return {
      id: delivery.id,
      workspaceId: delivery.workspaceId,
      eventId: delivery.eventId,
      routingRuleId: delivery.routingRuleId,
      integrationId: delivery.integrationId,
      status: delivery.status,
      triggeredBy: delivery.triggeredBy,
      attemptCount: delivery.attemptCount,
      maxAttempts: delivery.maxAttempts,
      nextRetryAt: delivery.nextRetryAt,
      deliveredAt: delivery.deliveredAt,
      createdAt: delivery.createdAt,
      updatedAt: delivery.updatedAt,
      event: {
        id: delivery.event.id,
        eventName: delivery.event.eventName,
        direction: delivery.event.direction,
        recipient: maskSensitiveData(delivery.event.recipient),
        payload: maskSensitiveData(delivery.event.payload),
        scheduledFor: delivery.event.scheduledFor,
        schemaWarnings: delivery.event.schemaWarnings,
        inboundSourceId: delivery.event.inboundSourceId,
        createdAt: delivery.event.createdAt,
      },
      integration: delivery.integration,
      routingRule: delivery.routingRule,
      attempts: delivery.attempts.map((attempt) => ({
        id: attempt.id,
        deliveryId: attempt.deliveryId,
        attemptNumber: attempt.attemptNumber,
        requestPayload: maskSensitiveData(attempt.requestPayload),
        responseStatus: attempt.responseStatus,
        responseBody: attempt.responseBody,
        errorMessage: attempt.errorMessage,
        durationMs: attempt.durationMs,
        createdAt: attempt.createdAt,
      })),
    };
  }

  async replayFailed(workspaceId: string, filters: ReplayFailedDto, triggeredBy: TriggerSource) {
    const from = filters.from ? new Date(filters.from) : undefined;
    const to = filters.to ? new Date(filters.to) : undefined;
    if ((from && !Number.isFinite(+from)) || (to && !Number.isFinite(+to)) || (from && to && from > to)) {
      throw new BadRequestException('Invalid replay time window');
    }
    const workspace = await this.#prismaService.workspace.findUniqueOrThrow({
      where: { id: workspaceId }, select: { isSuspended: true },
    });
    if (workspace.isSuspended) {
      throw new HttpException({ code: 'WORKSPACE_SUSPENDED', message: 'Workspace suspended' }, 402);
    }
    const pattern = filters.eventName;
    // Prisma startsWith uses LIKE. Treat underscores as literal event name characters.
    const eventName = pattern?.endsWith('*')
      ? { startsWith: pattern.slice(0, -1).replaceAll('_', '\\_') }
      : pattern;
    const { count: accepted } = await this.#prismaService.delivery.updateMany({
      where: {
        workspaceId, status: DeliveryStatus.FAILED,
        ...(pattern && { event: { workspaceId, eventName } }),
        createdAt: { ...(from && { gte: from }), ...(to && { lte: to }) },
      },
      data: { status: DeliveryStatus.PENDING, bulkReplayPending: true, nextRetryAt: null, triggeredBy },
    });
    Logger.log({ audit: 'delivery.bulk_replay', workspaceId, triggeredBy, accepted }, DeliveriesService.name);
    return { accepted };
  }

  async replayDelivery(
    workspaceId: string,
    deliveryId: string,
    triggeredBy: TriggerSource = 'api',
  ): Promise<ReplayDeliveryResponse> {
    const existing = await this.#prismaService.delivery.findFirst({
      where: {
        id: deliveryId,
        workspaceId,
      },
      include: {
        event: {
          select: {
            id: true,
            direction: true,
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException('Delivery not found');
    }

    if (existing.status === DeliveryStatus.PROCESSING) {
      throw new BadRequestException('Cannot replay a delivery while it is being sent');
    }

    await this.#removeJobByIdSafely(existing.id);

    const updated = await this.#prismaService.delivery.update({
      where: { id: existing.id, workspaceId },
      data: {
        status: DeliveryStatus.PENDING,
        bulkReplayPending: false,
        nextRetryAt: null,
        triggeredBy,
      },
      select: {
        id: true,
        workspaceId: true,
        eventId: true,
        status: true,
        attemptCount: true,
        maxAttempts: true,
        nextRetryAt: true,
      },
    });

    const jobName =
      existing.event.direction === EventDirection.INBOUND
        ? DELIVERY_JOB_NAMES.DELIVER_INBOUND
        : DELIVERY_JOB_NAMES.DELIVER_OUTBOUND;
    const replayJobId = existing.id;
    const totalAttemptsBudget = updated.attemptCount + updated.maxAttempts;

    await this.#deliveriesQueue.add(
      jobName,
      {
        deliveryId: updated.id,
        workspaceId: updated.workspaceId,
        eventId: updated.eventId,
      },
      {
        jobId: replayJobId,
        attempts: totalAttemptsBudget,
        backoff: {
          type: KESTREL_BACKOFF_TYPE,
        },
      },
    );

    return {
      id: updated.id,
      workspaceId: updated.workspaceId,
      eventId: updated.eventId,
      status: updated.status,
      attemptCount: updated.attemptCount,
      maxAttempts: updated.maxAttempts,
      nextRetryAt: updated.nextRetryAt,
      replayed: true,
      jobId: replayJobId,
    };
  }

  async cancelDelivery(
    workspaceId: string,
    deliveryId: string,
  ): Promise<CancelDeliveryResponse> {
    const existing = await this.#prismaService.delivery.findFirst({
      where: {
        id: deliveryId,
        workspaceId,
      },
      select: {
        id: true,
        workspaceId: true,
        eventId: true,
        status: true,
      },
    });

    if (!existing) {
      throw new NotFoundException('Delivery not found');
    }

    if (!CANCELABLE_STATUSES.has(existing.status)) {
      throw new BadRequestException(
        `Cannot cancel delivery in ${existing.status} status; only uncompleted deliveries (PENDING, SCHEDULED, RETRYING, PAUSED) can be canceled`,
      );
    }

    const updated = await this.#prismaService.delivery.updateMany({
      where: {
        id: existing.id,
        workspaceId,
        status: {
          in: [...CANCELABLE_STATUSES],
        },
      },
      data: {
        status: DeliveryStatus.CANCELED,
        nextRetryAt: null,
      },
    });

    if (updated.count === 0) {
      const latest = await this.#prismaService.delivery.findFirst({
        where: { id: existing.id, workspaceId },
        select: { status: true },
      });
      if (!latest) {
        throw new NotFoundException('Delivery not found');
      }
      throw new BadRequestException(
        `Cannot cancel delivery in ${latest.status} status; delivery already reached a terminal state`,
      );
    }

    const removedFromQueue = await this.#removeJobByIdSafely(existing.id);

    return {
      id: existing.id,
      workspaceId: existing.workspaceId,
      eventId: existing.eventId,
      status: DeliveryStatus.CANCELED,
      nextRetryAt: null,
      canceled: true,
      removedFromQueue,
    };
  }

  async #removeJobByIdSafely(jobId: string): Promise<boolean> {
    try {
      const job = await this.#deliveriesQueue.getJob(jobId);
      if (!job) {
        return false;
      }

      if (typeof job.getState === 'function') {
        const state = await job.getState();
        if (state === 'completed' || state === 'failed' || state === 'active') {
          return false;
        }
      }

      await job.remove();
      return true;
    } catch {
      return false;
    }
  }
}

import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, type Queue, UnrecoverableError } from 'bullmq';
import { performance } from 'node:perf_hooks';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  DELIVERIES_DLQ_QUEUE,
  DELIVERIES_QUEUE,
  type DeliveryJobPayload,
  DLQ_JOB_NAMES,
  type DlqJobPayload,
} from '../../common/queue/queue.constants.js';
import { CLAIMABLE_STATUSES } from '../../common/queue/delivery-jobs.js';
import { RedisService } from '../../common/redis/redis.service.js';
import {
  maskSensitiveData,
  maskSensitiveJsonString,
} from '../../common/utils/mask-sensitive.util.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  DeliveryStatus,
  EventDirection,
  IntegrationChannel,
  IntegrationProvider,
} from '../../generated/prisma/enums.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { CircuitBreakerService } from '../integrations/circuit-breaker.service.js';
import {
  DEFAULT_INTEGRATION_MAX_CONCURRENCY,
  IntegrationsService,
} from '../integrations/integrations.service.js';
import {
  ProviderConfigurationError,
  ProviderDeliveryError,
  ProviderSsrfBlockedError,
} from '../providers/errors/provider-delivery.error.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import type { ProviderCredentials } from '../providers/schemas/provider-credentials.schema.js';
import { resolveActivePreviousSecret } from '../workspaces/utils/previous-signing-secret.util.js';
import { RulesService } from '../rules/rules.service.js';
import { TemplateResolutionError, TemplatesService } from '../templates/templates.service.js';
import { TUNNEL_DEFAULT_SENTINEL_URL, tunnelDeliveryId } from '../tunnel/tunnel.constants.js';
import { UsageReporterService } from '../usage-reporter/usage-reporter.service.js';
import type { SignedRequest } from '../providers/interfaces/notification-provider.interface.js';
import { computeBackoffDelayMs, kestrelBackoffStrategy } from './utils/backoff.util.js';

const MAX_STORED_RESPONSE_BODY_CHARS = 16_384;
const INBOUND_EGRESS_WINDOW_MS = 1_000;
export const INTEGRATION_CONCURRENCY_DELAY_MS = 1_000 as const;
export const INTEGRATION_CONCURRENCY_SAFETY_TTL_MS = 60_000 as const;

export function integrationConcurrencyKey(integrationId: string): string {
  return `kmq:concurrency:integration:${integrationId}`;
}

interface WorkspaceSigningFields {
  readonly webhookSigningSecret: string;
  readonly previousSigningSecretEncrypted: string | null;
  readonly previousSigningSecretExpiresAt: Date | null;
}

interface ClassifiedDeliveryError {
  readonly retryable: boolean;
  readonly statusCode: number | null;
  readonly responseBody: string | null;
  readonly durationMs: number;
  readonly message: string;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asOptionalPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function toSafePrismaJsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  const masked = maskSensitiveData(value);
  return JSON.parse(JSON.stringify(masked)) as Prisma.InputJsonObject;
}

/**
 * Keeps the signature headers and exact body for the dashboard's signature verifier. A body that carries
 * sensitive keys is stored masked and flagged, since it can no longer reproduce the signature.
 */
export function recordSignedRequest(snapshot: Record<string, unknown>): (signed: SignedRequest) => void {
  return ({ headers, rawBody }) => {
    let rawBodyRedacted = false;
    let storedBody = rawBody;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      const masked = JSON.stringify(maskSensitiveData(parsed));
      if (masked !== JSON.stringify(parsed)) {
        rawBodyRedacted = true;
        storedBody = masked;
      }
    } catch {
      // Non-JSON bodies have no keys to mask.
    }
    snapshot['signedRequest'] = { headers, rawBody: storedBody, rawBodyRedacted };
  };
}

function truncateOptionalText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value.length <= MAX_STORED_RESPONSE_BODY_CHARS) {
    return value;
  }
  return `${value.slice(0, MAX_STORED_RESPONSE_BODY_CHARS)}...[truncated]`;
}

function sanitizeResponseBody(value: string | null | undefined): string | null {
  const masked = maskSensitiveJsonString(value, { maskPii: true });
  return truncateOptionalText(masked);
}

/**
 * Circuit-breaker failures: timeouts/network errors, 5xx, and terminal (non-retryable) endpoint responses.
 * Configuration, SSRF and template errors are not endpoint-health signals and never count.
 */
function countsTowardCircuitBreaker(error: unknown): boolean {
  return (
    error instanceof ProviderDeliveryError &&
    (error.statusCode === null || error.statusCode >= 500 || !error.retryable)
  );
}

function classifyDeliveryError(
  error: unknown,
  fallbackDurationMs: number,
): ClassifiedDeliveryError {
  if (error instanceof ProviderDeliveryError) {
    return {
      retryable: error.retryable,
      statusCode: error.statusCode,
      responseBody: error.responseBody,
      durationMs: error.durationMs,
      message: error.message,
    };
  }

  if (
    error instanceof ProviderConfigurationError ||
    error instanceof TemplateResolutionError ||
    error instanceof UnrecoverableError
  ) {
    return {
      retryable: false,
      statusCode: null,
      responseBody: null,
      durationMs: fallbackDurationMs,
      message: error.message,
    };
  }

  const rawMessage =
    error instanceof Error ? error.message : 'Unexpected transient delivery worker failure';

  return {
    retryable: true,
    statusCode: null,
    responseBody: null,
    durationMs: fallbackDurationMs,
    message: rawMessage,
  };
}

@Processor(DELIVERIES_QUEUE, {
  concurrency: 10,
  settings: {
    backoffStrategy: kestrelBackoffStrategy,
  },
})
export class DeliveryProcessor extends WorkerHost {
  readonly #logger = new Logger(DeliveryProcessor.name);
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;
  readonly #integrationsService: IntegrationsService;
  readonly #templatesService: TemplatesService;
  readonly #rulesService: RulesService;
  readonly #providerFactory: ProviderFactory;
  readonly #dlqQueue: Queue<DlqJobPayload, unknown, string>;
  readonly #cryptoService: CryptoService;
  readonly #circuitBreaker: CircuitBreakerService;
  readonly #usageReporter: UsageReporterService;
  readonly #alertsService: AlertsService;

  constructor(
    prismaService: PrismaService,
    redisService: RedisService,
    integrationsService: IntegrationsService,
    templatesService: TemplatesService,
    rulesService: RulesService,
    providerFactory: ProviderFactory,
    @InjectQueue(DELIVERIES_DLQ_QUEUE) dlqQueue: Queue<DlqJobPayload, unknown, string>,
    cryptoService: CryptoService,
    circuitBreaker: CircuitBreakerService,
    usageReporter: UsageReporterService,
    alertsService: AlertsService,
  ) {
    super();
    this.#prismaService = prismaService;
    this.#redisService = redisService;
    this.#integrationsService = integrationsService;
    this.#templatesService = templatesService;
    this.#rulesService = rulesService;
    this.#providerFactory = providerFactory;
    this.#dlqQueue = dlqQueue;
    this.#cryptoService = cryptoService;
    this.#circuitBreaker = circuitBreaker;
    this.#usageReporter = usageReporter;
    this.#alertsService = alertsService;
  }

  override async process(
    job: Job<DeliveryJobPayload, unknown, string>,
    token?: string,
  ): Promise<void> {
    const delivery = await this.#prismaService.delivery.findUnique({
      where: { id: job.data.deliveryId },
      include: {
        workspace: {
          select: {
            webhookSigningSecret: true,
            previousSigningSecretEncrypted: true,
            previousSigningSecretExpiresAt: true,
            alertWebhookUrl: true,
            dlqAlertsEnabled: true,
          },
        },
        event: {
          include: {
            inboundSource: true,
          },
        },
        routingRule: {
          include: {
            template: true,
          },
        },
        integration: true,
      },
    });

    if (!delivery) {
      this.#logger.warn(`Skipping missing delivery record: ${job.data.deliveryId}`);
      return;
    }

    if (
      delivery.status === DeliveryStatus.DELIVERED ||
      delivery.status === DeliveryStatus.CANCELED
    ) {
      return;
    }

    const isInboundPaused =
      delivery.event.direction === EventDirection.INBOUND &&
      delivery.event.inboundSource?.isPaused === true;

    if (delivery.status === DeliveryStatus.PAUSED || isInboundPaused) {
      if (delivery.status !== DeliveryStatus.PAUSED) {
        await this.#prismaService.delivery.updateMany({
          where: { id: delivery.id, status: { in: [...CLAIMABLE_STATUSES] } },
          data: { status: DeliveryStatus.PAUSED },
        });
      }
      return;
    }

    if (
      delivery.event.direction === EventDirection.INBOUND &&
      delivery.event.inboundSource !== null
    ) {
      const egressRate = await this.#redisService.checkSlidingWindowRateLimit(
        `ratelimit:inbound:egress:${delivery.event.inboundSource.id}`,
        delivery.event.inboundSource.maxRatePerSec,
        INBOUND_EGRESS_WINDOW_MS,
      );

      if (!egressRate.allowed && token !== undefined && typeof job.moveToDelayed === 'function') {
        await job.moveToDelayed(Date.now() + egressRate.retryAfterMs, token);
        throw new DelayedError();
      }
    }

    let acquiredConcurrency: { readonly key: string; readonly slotToken: string } | null = null;
    if (delivery.event.direction === EventDirection.OUTBOUND && delivery.integration?.isActive) {
      const maxConcurrency =
        delivery.integration.maxConcurrency ?? DEFAULT_INTEGRATION_MAX_CONCURRENCY;
      const concurrencyKey = integrationConcurrencyKey(delivery.integration.id);
      const slot = await this.#redisService.acquireConcurrencySlot(
        concurrencyKey,
        maxConcurrency,
        INTEGRATION_CONCURRENCY_SAFETY_TTL_MS,
      );

      if (!slot.acquired) {
        if (typeof job.moveToDelayed === 'function') {
          await job.moveToDelayed(Date.now() + INTEGRATION_CONCURRENCY_DELAY_MS, token);
        }
        throw new DelayedError();
      }

      acquiredConcurrency = { key: concurrencyKey, slotToken: slot.slotToken };
    }

    try {
      const attemptNumber = Math.max(delivery.attemptCount + 1, job.attemptsMade + 1);
      const maxAllowedAttempts = job.opts.attempts ?? delivery.maxAttempts;
      const payloadObj = asPlainObject(delivery.event.payload);
      const recipientObj = asOptionalPlainObject(delivery.event.recipient);

      const requestSnapshot: Record<string, unknown> = {
        eventId: delivery.event.id,
        eventName: delivery.event.eventName,
        direction: delivery.event.direction,
        payload: payloadObj,
      };

      // Atomic claim: only one job can move the row into PROCESSING, so duplicates never send twice.
      const claim = await this.#prismaService.delivery.updateMany({
        where: { id: delivery.id, status: { in: [...CLAIMABLE_STATUSES] } },
        data: { status: DeliveryStatus.PROCESSING, nextRetryAt: null },
      });
      if (claim.count === 0) {
        this.#logger.debug(`Skipping delivery already claimed or finished: ${delivery.id}`);
        return;
      }

      const startedAt = performance.now();

      try {
        const sendResult =
          delivery.event.direction === EventDirection.INBOUND
            ? await this.#executeInboundForwarding(delivery, payloadObj, requestSnapshot)
            : await this.#executeOutboundDelivery(
                delivery,
                payloadObj,
                recipientObj,
                requestSnapshot,
              );

        const safeRequestPayload = toSafePrismaJsonObject(requestSnapshot);

        await this.#prismaService.$transaction(async (tx) => {
          await tx.deliveryAttempt.create({
            data: {
              deliveryId: delivery.id,
              attemptNumber,
              requestPayload: safeRequestPayload,
              responseStatus: sendResult.statusCode,
              responseBody: sanitizeResponseBody(sendResult.responseBody),
              errorMessage: null,
              durationMs: sendResult.durationMs,
            },
          });

          await tx.delivery.update({
            where: { id: delivery.id },
            data: {
              status: DeliveryStatus.DELIVERED,
              attemptCount: attemptNumber,
              deliveredAt: new Date(),
              nextRetryAt: null,
            },
          });
        });

        await this.#usageReporter.recordDelivery(delivery.workspaceId);

        if (delivery.event.direction === EventDirection.OUTBOUND && delivery.integration) {
          await this.#circuitBreaker.reset(delivery.integration.id);
        }
      } catch (error: unknown) {
        if (error instanceof DelayedError) {
          throw error;
        }

        const fallbackDurationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const classified = classifyDeliveryError(error, fallbackDurationMs);
        if (error instanceof ProviderSsrfBlockedError) {
          this.#logger.warn(
            JSON.stringify({
              audit: 'ssrf.delivery_blocked',
              deliveryId: delivery.id,
              workspaceId: delivery.workspaceId,
              eventId: delivery.eventId,
              reason: error.reason,
              hostname: error.hostname,
              blockedAddress: error.blockedAddress,
              attemptNumber,
            }),
          );
        }
        const safeRequestPayload = toSafePrismaJsonObject(requestSnapshot);

        if (
          delivery.event.direction === EventDirection.OUTBOUND &&
          delivery.integration &&
          countsTowardCircuitBreaker(error)
        ) {
          await this.#circuitBreaker.recordFailure(
            {
              id: delivery.integration.id,
              workspaceId: delivery.workspaceId,
              name: delivery.integration.name,
            },
            classified.message,
          );
        }

        if (!classified.retryable) {
          await this.#recordFailedAttempt({
            deliveryId: delivery.id,
            attemptNumber,
            requestPayload: safeRequestPayload,
            status: DeliveryStatus.FAILED,
            nextRetryAt: null,
            classified,
          });

          await this.#enqueueDlqSafely({
            deliveryId: delivery.id,
            workspaceId: delivery.workspaceId,
            eventId: delivery.eventId,
            errorMessage: classified.message,
            statusCode: classified.statusCode,
            attemptsMade: attemptNumber,
            failedAt: new Date().toISOString(),
          });

          await this.#alertDeadLetter(delivery, classified.message);

          throw new UnrecoverableError(classified.message);
        }

        const hasRemainingRetries = attemptNumber < maxAllowedAttempts;

        if (hasRemainingRetries) {
          const nextDelayMs = computeBackoffDelayMs(attemptNumber);
          const nextRetryAt = new Date(Date.now() + nextDelayMs);

          await this.#recordFailedAttempt({
            deliveryId: delivery.id,
            attemptNumber,
            requestPayload: safeRequestPayload,
            status: DeliveryStatus.RETRYING,
            nextRetryAt,
            classified,
          });

          throw error instanceof Error ? error : new Error(classified.message);
        }

        await this.#recordFailedAttempt({
          deliveryId: delivery.id,
          attemptNumber,
          requestPayload: safeRequestPayload,
          status: DeliveryStatus.FAILED,
          nextRetryAt: null,
          classified,
        });

        await this.#enqueueDlqSafely({
          deliveryId: delivery.id,
          workspaceId: delivery.workspaceId,
          eventId: delivery.eventId,
          errorMessage: classified.message,
          statusCode: classified.statusCode,
          attemptsMade: attemptNumber,
          failedAt: new Date().toISOString(),
        });

        await this.#alertDeadLetter(delivery, classified.message);

        throw error instanceof Error ? error : new Error(classified.message);
      }
    } finally {
      if (acquiredConcurrency !== null) {
        await this.#releaseConcurrencySlotSafely(
          acquiredConcurrency.key,
          acquiredConcurrency.slotToken,
        );
      }
    }
  }

  async #executeOutboundDelivery(
    delivery: {
      readonly id: string;
      readonly workspaceId: string;
      readonly workspace: WorkspaceSigningFields;
      readonly event: { readonly id: string; readonly eventName: string };
      readonly routingRule: {
        readonly targetOverride: string | null;
        readonly payloadTransform?: string | null;
        readonly template: {
          readonly subjectTemplate: string | null;
          readonly bodyTemplate: string;
        } | null;
      } | null;
      readonly integration: {
        readonly id: string;
        readonly name: string;
        readonly channel: IntegrationChannel;
        readonly provider: IntegrationProvider;
        readonly encryptedCredentials: string;
        readonly iv: string;
        readonly authTag: string;
        readonly isActive: boolean;
      } | null;
    },
    payloadObj: Record<string, unknown>,
    recipientObj: Record<string, unknown> | undefined,
    requestSnapshot: Record<string, unknown>,
  ) {
    if (
      delivery.integration === null &&
      delivery.routingRule === null &&
      delivery.id === tunnelDeliveryId(delivery.event.id)
    ) {
      requestSnapshot['channel'] = IntegrationChannel.WEBHOOK;
      requestSnapshot['provider'] = IntegrationProvider.CUSTOM_WEBHOOK;
      requestSnapshot['target'] = TUNNEL_DEFAULT_SENTINEL_URL;
      requestSnapshot['subject'] = null;

      const adapter = this.#providerFactory.getProvider(IntegrationProvider.CUSTOM_WEBHOOK);
      return adapter.send({
        credentials: { url: TUNNEL_DEFAULT_SENTINEL_URL },
        target: TUNNEL_DEFAULT_SENTINEL_URL,
        content: {
          body: JSON.stringify(payloadObj),
        },
        metadata: {
          workspaceId: delivery.workspaceId,
          onSigned: recordSignedRequest(requestSnapshot),
          eventId: delivery.event.id,
          eventName: delivery.event.eventName,
          deliveryId: delivery.id,
          direction: EventDirection.OUTBOUND,
          workspaceSigningSecret: delivery.workspace.webhookSigningSecret,
          previousSigningSecret: this.#resolvePreviousSecret(delivery.workspace),
        },
      });
    }

    const integration = delivery.integration;
    if (!integration || !integration.isActive) {
      throw new ProviderConfigurationError(
        integration?.provider ?? IntegrationProvider.CUSTOM_WEBHOOK,
        'Target integration is missing or inactive',
      );
    }

    let credentials: ProviderCredentials;
    try {
      credentials = this.#integrationsService.decryptIntegrationCredentials(integration);
    } catch (error: unknown) {
      if (error instanceof ProviderConfigurationError) {
        throw error;
      }
      throw new ProviderConfigurationError(
        integration.provider,
        'Failed to decrypt or validate integration credentials',
      );
    }

    const content = this.#templatesService.resolveContent({
      channel: integration.channel,
      template: delivery.routingRule?.template ?? null,
      payloadTransform: delivery.routingRule?.payloadTransform ?? null,
      payload: payloadObj,
      recipient: recipientObj,
      eventMetadata: {
        eventId: delivery.event.id,
        eventName: delivery.event.eventName,
      },
    });

    const target = this.#rulesService.resolveRecipientTarget({
      channel: integration.channel,
      targetOverride: delivery.routingRule?.targetOverride ?? null,
      recipient: recipientObj,
      payload: payloadObj,
    });

    requestSnapshot['channel'] = integration.channel;
    requestSnapshot['provider'] = integration.provider;
    requestSnapshot['target'] = target ?? null;
    requestSnapshot['subject'] = content.subject ?? null;

    const adapter = this.#providerFactory.getProvider(integration.provider);
    return adapter.send({
      credentials,
      target,
      content,
      metadata: {
        workspaceId: delivery.workspaceId,
        onSigned: recordSignedRequest(requestSnapshot),
        eventId: delivery.event.id,
        eventName: delivery.event.eventName,
        deliveryId: delivery.id,
        direction: EventDirection.OUTBOUND,
        workspaceSigningSecret: delivery.workspace.webhookSigningSecret,
        previousSigningSecret: this.#resolvePreviousSecret(delivery.workspace),
      },
    });
  }

  async #executeInboundForwarding(
    delivery: {
      readonly id: string;
      readonly workspaceId: string;
      readonly workspace: WorkspaceSigningFields;
      readonly event: {
        readonly id: string;
        readonly eventName: string;
        readonly inboundSource: {
          readonly id: string;
          readonly targetUrl: string;
        } | null;
      };
    },
    payloadObj: Record<string, unknown>,
    requestSnapshot: Record<string, unknown>,
  ) {
    const inboundSource = delivery.event.inboundSource;
    if (!inboundSource) {
      throw new ProviderConfigurationError(
        IntegrationProvider.CUSTOM_WEBHOOK,
        'Inbound source configuration is missing for inbound delivery',
      );
    }

    requestSnapshot['provider'] = IntegrationProvider.CUSTOM_WEBHOOK;
    requestSnapshot['targetUrl'] = inboundSource.targetUrl;

    const adapter = this.#providerFactory.getProvider(IntegrationProvider.CUSTOM_WEBHOOK);
    return adapter.send({
      credentials: { url: inboundSource.targetUrl },
      target: inboundSource.targetUrl,
      content: {
        body: JSON.stringify(payloadObj),
      },
      metadata: {
        workspaceId: delivery.workspaceId,
        onSigned: recordSignedRequest(requestSnapshot),
        eventId: delivery.event.id,
        eventName: delivery.event.eventName,
        deliveryId: delivery.id,
        direction: EventDirection.INBOUND,
        workspaceSigningSecret: delivery.workspace.webhookSigningSecret,
        previousSigningSecret: this.#resolvePreviousSecret(delivery.workspace),
      },
    });
  }

  async #recordFailedAttempt(params: {
    readonly deliveryId: string;
    readonly attemptNumber: number;
    readonly requestPayload: Prisma.InputJsonObject;
    readonly status: DeliveryStatus;
    readonly nextRetryAt: Date | null;
    readonly classified: ClassifiedDeliveryError;
  }): Promise<void> {
    await this.#prismaService.$transaction(async (tx) => {
      await tx.deliveryAttempt.create({
        data: {
          deliveryId: params.deliveryId,
          attemptNumber: params.attemptNumber,
          requestPayload: params.requestPayload,
          responseStatus: params.classified.statusCode,
          responseBody: sanitizeResponseBody(params.classified.responseBody),
          errorMessage: truncateOptionalText(params.classified.message),
          durationMs: params.classified.durationMs,
        },
      });

      await tx.delivery.update({
        where: { id: params.deliveryId },
        data: {
          status: params.status,
          attemptCount: params.attemptNumber,
          nextRetryAt: params.nextRetryAt,
        },
      });
    });
  }

  #resolvePreviousSecret(workspace: WorkspaceSigningFields): string | undefined {
    try {
      return resolveActivePreviousSecret(workspace, (packed) => this.#cryptoService.decrypt(packed));
    } catch {
      // An undecryptable previous secret must never block delivery; fall back to the current secret only.
      this.#logger.warn('Ignoring undecryptable previous webhook signing secret');
      return undefined;
    }
  }

  /** Never throws: `AlertsService` logs and swallows its own failures. */
  async #alertDeadLetter(
    delivery: {
      readonly id: string;
      readonly workspaceId: string;
      readonly workspace: {
        readonly alertWebhookUrl: string | null;
        readonly dlqAlertsEnabled: boolean;
      };
      readonly event: { readonly eventName: string };
    },
    errorMessage: string,
  ): Promise<void> {
    if (!delivery.workspace.alertWebhookUrl || !delivery.workspace.dlqAlertsEnabled) {
      return;
    }
    await this.#alertsService.enqueueDlqAlert({
      workspaceId: delivery.workspaceId,
      deliveryId: delivery.id,
      eventName: delivery.event.eventName,
      error: errorMessage,
    });
  }

  async #releaseConcurrencySlotSafely(key: string, slotToken: string): Promise<void> {
    try {
      await this.#redisService.releaseConcurrencySlot(key, slotToken);
    } catch (error: unknown) {
      this.#logger.warn(
        `Failed to release integration concurrency slot (${key}): ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async #enqueueDlqSafely(payload: DlqJobPayload): Promise<void> {
    try {
      await this.#dlqQueue.add(DLQ_JOB_NAMES.DEAD_LETTER_DELIVERY, payload, {
        jobId: `dlq:${payload.deliveryId}:${payload.attemptsMade}`,
      });
    } catch (dlqError: unknown) {
      this.#logger.error(
        JSON.stringify({
          message: 'Failed to enqueue dead-letter delivery record',
          deliveryId: payload.deliveryId,
          error: maskSensitiveData(dlqError, { maskPii: true }),
        }),
      );
    }
  }
}

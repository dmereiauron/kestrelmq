import { tunnelDeliveryId } from '../tunnel/tunnel.constants.js';
import { DelayedError, type Job, type Queue, UnrecoverableError } from 'bullmq';
import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type {
  DeliveryJobPayload,
  DlqJobPayload,
} from '../../common/queue/queue.constants.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import { REDACTED_VALUE } from '../../common/utils/mask-sensitive.util.js';
import {
  DeliveryStatus,
  EventDirection,
  IntegrationChannel,
  IntegrationProvider,
} from '../../generated/prisma/enums.js';
import type { CircuitBreakerService } from '../integrations/circuit-breaker.service.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import {
  ProviderConfigurationError,
  ProviderDeliveryError,
  ProviderSsrfBlockedError,
} from '../providers/errors/provider-delivery.error.js';
import type {
  NotificationProvider,
  ProviderSendResult,
} from '../providers/interfaces/notification-provider.interface.js';
import type { ProviderFactory } from '../providers/provider.factory.js';
import { RulesService } from '../rules/rules.service.js';
import { TemplatesService } from '../templates/templates.service.js';
import type { UsageReporterService } from '../usage-reporter/usage-reporter.service.js';
import type { AlertsService } from '../alerts/alerts.service.js';
import {
  DeliveryProcessor,
  INTEGRATION_CONCURRENCY_DELAY_MS,
  INTEGRATION_CONCURRENCY_SAFETY_TTL_MS,
  integrationConcurrencyKey, recordSignedRequest } from './delivery.processor.js';

const dlqAlertMock = vi.fn().mockResolvedValue(undefined);

function makeJob(
  data: DeliveryJobPayload,
  options?: {
    attemptsMade?: number;
    maxAttempts?: number;
    moveToDelayed?: ReturnType<typeof vi.fn>;
  },
): Job<DeliveryJobPayload, unknown, string> {
  return {
    id: data.deliveryId,
    name: 'deliver-outbound',
    data,
    attemptsMade: options?.attemptsMade ?? 0,
    opts: {
      attempts: options?.maxAttempts ?? 5,
    },
    moveToDelayed: options?.moveToDelayed ?? vi.fn(),
  } as unknown as Job<DeliveryJobPayload, unknown, string>;
}

describe('DeliveryProcessor (@Processor("deliveries"))', () => {
  let deliveryFindUniqueMock: ReturnType<typeof vi.fn>;
  let deliveryUpdateMock: ReturnType<typeof vi.fn>;
  let claimMock: ReturnType<typeof vi.fn>;
  let attemptCreateMock: ReturnType<typeof vi.fn>;
  let egressRateLimitMock: ReturnType<typeof vi.fn>;
  let acquireConcurrencyMock: ReturnType<typeof vi.fn>;
  let releaseConcurrencyMock: ReturnType<typeof vi.fn>;
  let decryptCredentialsMock: ReturnType<typeof vi.fn>;
  let providerSendMock: ReturnType<typeof vi.fn>;
  let dlqAddMock: ReturnType<typeof vi.fn>;
  let decryptSecretMock: ReturnType<typeof vi.fn>;
  let breakerFailureMock: ReturnType<typeof vi.fn>;
  let breakerResetMock: ReturnType<typeof vi.fn>;
  let recordUsageMock: ReturnType<typeof vi.fn>;

  let templatesService: TemplatesService;
  let rulesService: RulesService;
  let processor: DeliveryProcessor;

  beforeEach(() => {
    dlqAlertMock.mockClear();
    deliveryFindUniqueMock = vi.fn();
    decryptSecretMock = vi.fn();
    breakerFailureMock = vi.fn().mockResolvedValue(false);
    breakerResetMock = vi.fn().mockResolvedValue(undefined);
    recordUsageMock = vi.fn().mockResolvedValue(undefined);
    deliveryUpdateMock = vi.fn().mockResolvedValue({});
    attemptCreateMock = vi.fn().mockResolvedValue({});
    claimMock = vi.fn().mockResolvedValue({ count: 1 });

    const txClient = {
      deliveryAttempt: { create: attemptCreateMock },
      delivery: { update: deliveryUpdateMock },
    };

    const prismaService = {
      delivery: {
        findUnique: deliveryFindUniqueMock,
        update: deliveryUpdateMock,
        updateMany: claimMock,
      },
      $transaction: vi.fn(async (cb: (tx: typeof txClient) => Promise<unknown>) => cb(txClient)),
    } as unknown as PrismaService;

    egressRateLimitMock = vi.fn().mockResolvedValue({
      allowed: true,
      currentCount: 1,
      retryAfterMs: 0,
    });
    acquireConcurrencyMock = vi.fn().mockResolvedValue({
      acquired: true,
      inFlight: 1,
      slotToken: 'slot-token-default',
    });
    releaseConcurrencyMock = vi.fn().mockResolvedValue(undefined);
    const redisService = {
      checkSlidingWindowRateLimit: egressRateLimitMock,
      acquireConcurrencySlot: acquireConcurrencyMock,
      releaseConcurrencySlot: releaseConcurrencyMock,
    } as unknown as RedisService;

    decryptCredentialsMock = vi.fn();
    const integrationsService = {
      decryptIntegrationCredentials: decryptCredentialsMock,
    } as unknown as IntegrationsService;

    templatesService = new TemplatesService({} as unknown as PrismaService);
    rulesService = new RulesService({} as unknown as PrismaService);

    providerSendMock = vi.fn();
    const mockAdapter = {
      provider: IntegrationProvider.MAILGUN,
      channel: IntegrationChannel.EMAIL,
      send: providerSendMock,
      testConnection: vi.fn(),
    } as unknown as NotificationProvider;

    const providerFactory = {
      getProvider: vi.fn().mockReturnValue(mockAdapter),
    } as unknown as ProviderFactory;

    dlqAddMock = vi.fn().mockResolvedValue({});
    const dlqQueue = {
      add: dlqAddMock,
    } as unknown as Queue<DlqJobPayload, unknown, string>;

    processor = new DeliveryProcessor(
      prismaService,
      redisService,
      integrationsService,
      templatesService,
      rulesService,
      providerFactory,
      dlqQueue,
      { decrypt: decryptSecretMock } as unknown as CryptoService,
      {
        recordFailure: breakerFailureMock,
        reset: breakerResetMock,
      } as unknown as CircuitBreakerService,
      { recordDelivery: recordUsageMock } as unknown as UsageReporterService,
      { enqueueDlqAlert: dlqAlertMock } as unknown as AlertsService,
    );
  });

  it('executes outbound delivery, compiles Handlebars template, masks sensitive audit keys, and marks DELIVERED', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const integrationId = randomUUID();
    const signingSecret = randomBytes(24).toString('hex');
    const mailgunKey = randomBytes(16).toString('hex');
    const sensitivePayloadToken = randomBytes(12).toString('hex');

    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: { email: 'customer@kestrelmq.dev' },
        payload: {
          orderId: 'ORD-77',
          customerName: 'Grace',
          resetToken: sensitivePayloadToken,
        },
        inboundSource: null,
      },
      routingRule: {
        targetOverride: null,
        template: {
          subjectTemplate: 'Receipt for {{orderId}}',
          bodyTemplate: '<h1>Hello {{customerName}}</h1>',
        },
      },
      integration: {
        id: integrationId,
        channel: IntegrationChannel.EMAIL,
        provider: IntegrationProvider.MAILGUN,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });

    decryptCredentialsMock.mockReturnValueOnce({
      apiKey: mailgunKey,
      domain: 'mg.kestrelmq.dev',
      fromEmail: 'noreply@kestrelmq.dev',
    });

    const sendResult: ProviderSendResult = {
      provider: IntegrationProvider.MAILGUN,
      statusCode: 200,
      responseBody: JSON.stringify({
        id: '<msg@mg.kestrelmq.dev>',
        upstreamSecret: sensitivePayloadToken,
        email: 'customer@kestrelmq.dev',
      }),
      durationMs: 84,
    };
    providerSendMock.mockResolvedValueOnce(sendResult);

    await processor.process(makeJob({ deliveryId, workspaceId, eventId }));

    expect(providerSendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'customer@kestrelmq.dev',
        content: {
          subject: 'Receipt for ORD-77',
          body: '<h1>Hello Grace</h1>',
          html: '<h1>Hello Grace</h1>',
        },
      }),
    );

    expect(attemptCreateMock).toHaveBeenCalledOnce();
    const attemptData = attemptCreateMock.mock.calls[0]![0] as {
      data: {
        attemptNumber: number;
        responseStatus: number;
        responseBody: string | null;
        errorMessage: string | null;
        requestPayload: { payload: { resetToken: string } };
      };
    };
    expect(attemptData.data.attemptNumber).toBe(1);
    expect(attemptData.data.responseStatus).toBe(200);
    expect(attemptData.data.errorMessage).toBeNull();
    expect(attemptData.data.requestPayload.payload.resetToken).toBe(REDACTED_VALUE);
    expect(JSON.parse(attemptData.data.responseBody!)).toEqual({
      id: '<msg@mg.kestrelmq.dev>',
      upstreamSecret: REDACTED_VALUE,
      email: REDACTED_VALUE,
    });

    expect(deliveryUpdateMock).toHaveBeenCalledWith({
      where: { id: deliveryId },
      data: expect.objectContaining({
        status: DeliveryStatus.DELIVERED,
        attemptCount: 1,
        nextRetryAt: null,
        deliveredAt: expect.any(Date),
      }),
    });
    expect(recordUsageMock).toHaveBeenCalledTimes(1);
    expect(recordUsageMock).toHaveBeenCalledWith(workspaceId);
    expect(dlqAddMock).not.toHaveBeenCalled();
  });

  it('forwards INBOUND webhook deliveries to targetUrl and reschedules via DelayedError when egress rate limit hits', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const sourceId = randomUUID();
    const signingSecret = randomBytes(24).toString('hex');

    const inboundDeliveryRecord = {
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'github.push',
        direction: EventDirection.INBOUND,
        recipient: { targetUrl: 'http://localhost:4200/hooks/github' },
        payload: { ref: 'refs/heads/main' },
        inboundSource: {
          id: sourceId,
          targetUrl: 'http://localhost:4200/hooks/github',
          maxRatePerSec: 5,
          isPaused: false,
        },
      },
      routingRule: null,
      integration: null,
    };

    // 1. Egress rate-limited -> moves to delayed without recording failed attempt
    deliveryFindUniqueMock.mockResolvedValueOnce(inboundDeliveryRecord);
    egressRateLimitMock.mockResolvedValueOnce({
      allowed: false,
      currentCount: 5,
      retryAfterMs: 350,
    });

    const moveToDelayedSpy = vi.fn().mockResolvedValue(undefined);
    const throttledJob = makeJob(
      { deliveryId, workspaceId, eventId },
      { moveToDelayed: moveToDelayedSpy },
    );

    await expect(processor.process(throttledJob, 'worker-token-1')).rejects.toThrow(DelayedError);
    expect(moveToDelayedSpy).toHaveBeenCalledOnce();
    expect(attemptCreateMock).not.toHaveBeenCalled();

    // 2. Egress allowed -> forwards JSON payload via CUSTOM_WEBHOOK signed with workspace secret
    deliveryFindUniqueMock.mockResolvedValueOnce(inboundDeliveryRecord);
    egressRateLimitMock.mockResolvedValueOnce({
      allowed: true,
      currentCount: 1,
      retryAfterMs: 0,
    });
    providerSendMock.mockResolvedValueOnce({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 202,
      responseBody: 'accepted',
      durationMs: 19,
    });

    await processor.process(makeJob({ deliveryId, workspaceId, eventId }));

    expect(providerSendMock).toHaveBeenCalledWith({
      credentials: { url: 'http://localhost:4200/hooks/github' },
      target: 'http://localhost:4200/hooks/github',
      content: { body: '{"ref":"refs/heads/main"}' },
      metadata: {
        eventId,
        eventName: 'github.push',
        deliveryId,
        direction: EventDirection.INBOUND,
        workspaceId,
        onSigned: expect.any(Function),
        workspaceSigningSecret: signingSecret,
      },
    });
    expect(deliveryUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: DeliveryStatus.DELIVERED }),
      }),
    );
  });

  it('skips without sending when the atomic claim loses', async () => {
    const deliveryId = randomUUID();
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      status: DeliveryStatus.PROCESSING,
      attemptCount: 0,
      maxAttempts: 5,
      event: { direction: EventDirection.OUTBOUND, inboundSource: null, payload: {} },
    });
    claimMock.mockResolvedValueOnce({ count: 0 });

    await processor.process(
      makeJob({ deliveryId, workspaceId: randomUUID(), eventId: randomUUID() }),
    );

    expect(claimMock).toHaveBeenCalledWith({
      where: {
        id: deliveryId,
        status: {
          in: [DeliveryStatus.PENDING, DeliveryStatus.SCHEDULED, DeliveryStatus.RETRYING],
        },
      },
      data: { status: DeliveryStatus.PROCESSING, nextRetryAt: null },
    });
    expect(providerSendMock).not.toHaveBeenCalled();
    expect(attemptCreateMock).not.toHaveBeenCalled();
  });

  it('short-circuits missing, terminal (DELIVERED/CANCELED), and PAUSED deliveries without invoking providers', async () => {
    const payload: DeliveryJobPayload = {
      deliveryId: randomUUID(),
      workspaceId: randomUUID(),
      eventId: randomUUID(),
    };

    deliveryFindUniqueMock.mockResolvedValueOnce(null);
    await processor.process(makeJob(payload));

    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: payload.deliveryId,
      status: DeliveryStatus.DELIVERED,
      event: { direction: EventDirection.OUTBOUND, inboundSource: null },
    });
    await processor.process(makeJob(payload));

    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: payload.deliveryId,
      status: DeliveryStatus.PENDING,
      event: {
        direction: EventDirection.INBOUND,
        inboundSource: { id: randomUUID(), isPaused: true },
      },
    });
    await processor.process(makeJob(payload));

    expect(claimMock).toHaveBeenCalledWith({
      where: { id: payload.deliveryId, status: { in: expect.any(Array) } },
      data: { status: DeliveryStatus.PAUSED },
    });
    expect(providerSendMock).not.toHaveBeenCalled();
  });

  it('marks RETRYING + nextRetryAt on transient 429/5xx errors and marks FAILED + DLQ when maxAttempts exhausted', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const signingSecret = randomBytes(24).toString('hex');

    const baseDelivery = {
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: {
        webhookSigningSecret: signingSecret,
        alertWebhookUrl: 'https://hooks.slack.com/services/x',
        dlqAlertsEnabled: true,
      },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: { orderId: 'ORD-500' },
        inboundSource: null,
      },
      routingRule: null,
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    };

    decryptCredentialsMock.mockReturnValue({ url: 'https://hooks.client.io/orders' });

    const transient503 = new ProviderDeliveryError({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      message: 'Webhook endpoint responded with HTTP 503',
      retryable: true,
      statusCode: 503,
      responseBody: 'Service Unavailable',
      durationMs: 120,
    });

    // Attempt 1 of 5 -> RETRYING + rethrows ProviderDeliveryError (NOT UnrecoverableError)
    deliveryFindUniqueMock.mockResolvedValueOnce(baseDelivery);
    providerSendMock.mockRejectedValueOnce(transient503);

    let thrownAttempt1: unknown;
    try {
      await processor.process(makeJob({ deliveryId, workspaceId, eventId }, { attemptsMade: 0 }));
    } catch (err: unknown) {
      thrownAttempt1 = err;
    }

    expect(thrownAttempt1).toBe(transient503);
    expect(thrownAttempt1).not.toBeInstanceOf(UnrecoverableError);
    expect(deliveryUpdateMock).toHaveBeenCalledWith({
      where: { id: deliveryId },
      data: expect.objectContaining({
        status: DeliveryStatus.RETRYING,
        attemptCount: 1,
        nextRetryAt: expect.any(Date),
      }),
    });
    expect(dlqAddMock).not.toHaveBeenCalled();
    expect(dlqAlertMock).not.toHaveBeenCalled();

    // Attempt 5 of 5 (exhausted) -> FAILED + nextRetryAt: null + enqueued to DLQ
    deliveryFindUniqueMock.mockResolvedValueOnce({
      ...baseDelivery,
      status: DeliveryStatus.RETRYING,
      attemptCount: 4,
    });
    providerSendMock.mockRejectedValueOnce(transient503);

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId }, { attemptsMade: 4 })),
    ).rejects.toThrow('Webhook endpoint responded with HTTP 503');

    expect(deliveryUpdateMock).toHaveBeenLastCalledWith({
      where: { id: deliveryId },
      data: {
        status: DeliveryStatus.FAILED,
        attemptCount: 5,
        nextRetryAt: null,
      },
    });
    expect(dlqAddMock).toHaveBeenCalledOnce();
    expect(dlqAlertMock).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      deliveryId,
      eventName: 'order.paid',
      error: 'Webhook endpoint responded with HTTP 503',
    });
  });

  it('immediately fails with UnrecoverableError on fatal 4xx, BYOT TemplateResolutionError, or ProviderConfigurationError', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const signingSecret = randomBytes(24).toString('hex');

    // 1. Fatal HTTP 400 from provider -> UnrecoverableError + FAILED on attempt 1
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: { orderId: 'ORD-400' },
        inboundSource: null,
      },
      routingRule: null,
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });

    decryptCredentialsMock.mockReturnValueOnce({ url: 'https://hooks.client.io/orders' });
    providerSendMock.mockRejectedValueOnce(
      new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: 'Webhook endpoint responded with HTTP 400',
        retryable: false,
        statusCode: 400,
        responseBody: 'Bad Payload',
        durationMs: 32,
      }),
    );

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);

    expect(deliveryUpdateMock).toHaveBeenLastCalledWith({
      where: { id: deliveryId },
      data: {
        status: DeliveryStatus.FAILED,
        attemptCount: 1,
        nextRetryAt: null,
      },
    });
    expect(dlqAddMock).toHaveBeenCalledTimes(1);

    // 2. BYOT Email missing subject/html -> TemplateResolutionError -> UnrecoverableError
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'user.welcome',
        direction: EventDirection.OUTBOUND,
        recipient: { email: 'user@kestrelmq.dev' },
        payload: { name: 'No Subject Or Html' },
        inboundSource: null,
      },
      routingRule: {
        targetOverride: null,
        template: null,
      },
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.EMAIL,
        provider: IntegrationProvider.MAILGUN,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });

    decryptCredentialsMock.mockReturnValueOnce({
      apiKey: randomBytes(16).toString('hex'),
      domain: 'mg.kestrelmq.dev',
      fromEmail: 'noreply@kestrelmq.dev',
    });

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);

    // 3. Inactive integration -> ProviderConfigurationError -> UnrecoverableError
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'user.welcome',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: {},
        inboundSource: null,
      },
      routingRule: null,
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: false,
      },
    });

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);
    expect(dlqAddMock).toHaveBeenCalledTimes(3);

    // 4. Explicit ProviderConfigurationError from decrypt
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'user.welcome',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: {},
        inboundSource: null,
      },
      routingRule: null,
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });
    decryptCredentialsMock.mockImplementationOnce(() => {
      throw new ProviderConfigurationError(
        IntegrationProvider.CUSTOM_WEBHOOK,
        'Malformed webhook credentials',
      );
    });

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);
  });

  it('fails an SSRF-blocked delivery terminally on the first attempt (no retry scheduled), emits an audit log and dead-letters it', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: randomBytes(24).toString('hex') },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: {},
        inboundSource: null,
      },
      routingRule: null,
      integration: {
        id: randomUUID(),
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });
    decryptCredentialsMock.mockReturnValueOnce({ url: 'https://rebind.example/hook' });
    providerSendMock.mockRejectedValueOnce(
      new ProviderSsrfBlockedError(
        IntegrationProvider.CUSTOM_WEBHOOK,
        'Webhook target blocked: resolves to a blocked address',
        { reason: 'BLOCKED_ADDRESS', hostname: 'rebind.example', blockedAddress: '169.254.169.254' },
      ),
    );

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);

    expect(deliveryUpdateMock).toHaveBeenLastCalledWith({
      where: { id: deliveryId },
      data: { status: DeliveryStatus.FAILED, attemptCount: 1, nextRetryAt: null },
    });
    expect(dlqAddMock).toHaveBeenCalledOnce();

    const auditLine = warnSpy.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('ssrf.delivery_blocked'));
    expect(auditLine).toBeDefined();
    expect(JSON.parse(auditLine ?? '{}')).toMatchObject({
      audit: 'ssrf.delivery_blocked',
      deliveryId,
      workspaceId,
      reason: 'BLOCKED_ADDRESS',
      blockedAddress: '169.254.169.254',
    });
    warnSpy.mockRestore();
  });

  describe('circuit breaker & rotation grace wiring', () => {
    const buildDelivery = (overrides: Record<string, unknown> = {}) => {
      const workspaceId = randomUUID();
      const eventId = randomUUID();
      const deliveryId = randomUUID();
      return {
        ids: { deliveryId, workspaceId, eventId },
        record: {
          id: deliveryId,
          workspaceId,
          eventId,
          status: DeliveryStatus.PENDING,
          attemptCount: 0,
          maxAttempts: 5,
          workspace: {
            webhookSigningSecret: 'whsec_current',
            previousSigningSecretEncrypted: null,
            previousSigningSecretExpiresAt: null,
          },
          event: {
            id: eventId,
            eventName: 'order.paid',
            direction: EventDirection.OUTBOUND,
            recipient: {},
            payload: { orderId: 'ORD-1' },
            inboundSource: null,
          },
          routingRule: null,
          integration: {
            id: randomUUID(),
            name: 'Orders hook',
            channel: IntegrationChannel.WEBHOOK,
            provider: IntegrationProvider.CUSTOM_WEBHOOK,
            encryptedCredentials: 'enc',
            iv: 'iv',
            authTag: 'tag',
            isActive: true,
          },
          ...overrides,
        },
      };
    };
    const failure = (statusCode: number | null, retryable: boolean) =>
      new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: statusCode === null ? 'timeout' : `HTTP ${statusCode}`,
        retryable,
        statusCode,
        responseBody: null,
        durationMs: 5,
      });

    beforeEach(() => {
      decryptCredentialsMock.mockReturnValue({ url: 'https://hooks.client.io/orders' });
    });

    it('resets the failure counter on a 2xx delivery', async () => {
      const { ids, record } = buildDelivery();
      deliveryFindUniqueMock.mockResolvedValueOnce(record);
      providerSendMock.mockResolvedValueOnce({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        statusCode: 204,
        responseBody: '',
        durationMs: 3,
      });

      await processor.process(makeJob(ids));

      expect(breakerResetMock).toHaveBeenCalledWith(record.integration.id);
      expect(breakerFailureMock).not.toHaveBeenCalled();
    });

    it('records 5xx, timeout/network and terminal 4xx failures with the integration identity', async () => {
      for (const error of [failure(503, true), failure(null, true), failure(404, false)]) {
        breakerFailureMock.mockClear();
        const { ids, record } = buildDelivery();
        deliveryFindUniqueMock.mockResolvedValueOnce(record);
        providerSendMock.mockRejectedValueOnce(error);

        await expect(processor.process(makeJob(ids))).rejects.toThrow();

        expect(breakerFailureMock).toHaveBeenCalledWith(
          { id: record.integration.id, workspaceId: ids.workspaceId, name: 'Orders hook' },
          error.message,
        );
      }
    });

    it('ignores 429 and configuration errors (not endpoint-health signals)', async () => {
      for (const error of [failure(429, true), new ProviderConfigurationError(IntegrationProvider.CUSTOM_WEBHOOK, 'bad')]) {
        const { ids, record } = buildDelivery();
        deliveryFindUniqueMock.mockResolvedValueOnce(record);
        providerSendMock.mockRejectedValueOnce(error);

        await expect(processor.process(makeJob(ids))).rejects.toThrow();
      }
      expect(breakerFailureMock).not.toHaveBeenCalled();
    });

    it('passes the decrypted previous secret to the adapter only while the grace window is open', async () => {
      const open = buildDelivery({
        workspace: {
          webhookSigningSecret: 'whsec_current',
          previousSigningSecretEncrypted: 'packed-old',
          previousSigningSecretExpiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      decryptSecretMock.mockReturnValueOnce('whsec_old');
      deliveryFindUniqueMock.mockResolvedValueOnce(open.record);
      providerSendMock.mockResolvedValueOnce({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        statusCode: 200,
        responseBody: '',
        durationMs: 1,
      });
      await processor.process(makeJob(open.ids));
      expect(decryptSecretMock).toHaveBeenCalledWith('packed-old');
      expect(providerSendMock.mock.calls[0]![0]).toMatchObject({
        metadata: { workspaceSigningSecret: 'whsec_current', previousSigningSecret: 'whsec_old' },
      });

      providerSendMock.mockClear();
      decryptSecretMock.mockClear();
      const expired = buildDelivery({
        workspace: {
          webhookSigningSecret: 'whsec_current',
          previousSigningSecretEncrypted: 'packed-old',
          previousSigningSecretExpiresAt: new Date(Date.now() - 1_000),
        },
      });
      deliveryFindUniqueMock.mockResolvedValueOnce(expired.record);
      providerSendMock.mockResolvedValueOnce({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        statusCode: 200,
        responseBody: '',
        durationMs: 1,
      });
      await processor.process(makeJob(expired.ids));
      expect(decryptSecretMock).not.toHaveBeenCalled();
      expect(
        (providerSendMock.mock.calls[0]![0] as { metadata: { previousSigningSecret?: string } }).metadata
          .previousSigningSecret,
      ).toBeUndefined();
    });
  });

  describe('per-integration concurrency throttling', () => {
    it('re-delays outbound job by 1000ms without claiming, sending, or counting a failed attempt when integration is at maxConcurrency', async () => {
      const workspaceId = randomUUID();
      const eventId = randomUUID();
      const deliveryId = randomUUID();
      const integrationId = randomUUID();

      deliveryFindUniqueMock.mockResolvedValueOnce({
        id: deliveryId,
        workspaceId,
        eventId,
        status: DeliveryStatus.PENDING,
        attemptCount: 0,
        maxAttempts: 5,
        workspace: {
          webhookSigningSecret: 'whsec_test',
          previousSigningSecretEncrypted: null,
          previousSigningSecretExpiresAt: null,
          alertWebhookUrl: null,
          dlqAlertsEnabled: true,
        },
        event: {
          id: eventId,
          eventName: 'order.paid',
          direction: EventDirection.OUTBOUND,
          recipient: {},
          payload: { orderId: 'ORD-THROTTLED' },
          inboundSource: null,
        },
        routingRule: null,
        integration: {
          id: integrationId,
          name: 'Slow Downstream',
          channel: IntegrationChannel.WEBHOOK,
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          encryptedCredentials: 'enc',
          iv: 'iv',
          authTag: 'tag',
          isActive: true,
          maxConcurrency: 2,
        },
      });

      acquireConcurrencyMock.mockResolvedValueOnce({
        acquired: false,
        inFlight: 2,
        slotToken: 'slot-rejected',
      });

      const moveToDelayedSpy = vi.fn().mockResolvedValue(undefined);
      const job = makeJob(
        { deliveryId, workspaceId, eventId },
        { moveToDelayed: moveToDelayedSpy },
      );

      const beforeMs = Date.now();
      await expect(processor.process(job, 'worker-lock-token')).rejects.toThrow(DelayedError);
      const afterMs = Date.now();

      expect(acquireConcurrencyMock).toHaveBeenCalledWith(
        integrationConcurrencyKey(integrationId),
        2,
        INTEGRATION_CONCURRENCY_SAFETY_TTL_MS,
      );
      expect(moveToDelayedSpy).toHaveBeenCalledOnce();
      const [delayedUntil, passedToken] = moveToDelayedSpy.mock.calls[0] as [number, string];
      expect(delayedUntil).toBeGreaterThanOrEqual(beforeMs + INTEGRATION_CONCURRENCY_DELAY_MS);
      expect(delayedUntil).toBeLessThanOrEqual(afterMs + INTEGRATION_CONCURRENCY_DELAY_MS);
      expect(passedToken).toBe('worker-lock-token');

      expect(claimMock).not.toHaveBeenCalled();
      expect(providerSendMock).not.toHaveBeenCalled();
      expect(attemptCreateMock).not.toHaveBeenCalled();
      expect(deliveryUpdateMock).not.toHaveBeenCalled();
      expect(breakerFailureMock).not.toHaveBeenCalled();
      expect(releaseConcurrencyMock).not.toHaveBeenCalled();
    });

    it('falls back to default maxConcurrency=5 and releases the Redis concurrency slot on both success and failure', async () => {
      const workspaceId = randomUUID();
      const eventId = randomUUID();
      const deliveryId = randomUUID();
      const integrationId = randomUUID();

      const baseRecord = {
        id: deliveryId,
        workspaceId,
        eventId,
        status: DeliveryStatus.PENDING,
        attemptCount: 0,
        maxAttempts: 5,
        workspace: {
          webhookSigningSecret: 'whsec_test',
          previousSigningSecretEncrypted: null,
          previousSigningSecretExpiresAt: null,
          alertWebhookUrl: null,
          dlqAlertsEnabled: true,
        },
        event: {
          id: eventId,
          eventName: 'order.paid',
          direction: EventDirection.OUTBOUND,
          recipient: {},
          payload: { orderId: 'ORD-OK' },
          inboundSource: null,
        },
        routingRule: null,
        integration: {
          id: integrationId,
          name: 'Default Hook',
          channel: IntegrationChannel.WEBHOOK,
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          encryptedCredentials: 'enc',
          iv: 'iv',
          authTag: 'tag',
          isActive: true,
          maxConcurrency: null,
        },
      };

      decryptCredentialsMock.mockReturnValue({ url: 'https://hooks.example.com/ok' });

      // 1. Success path releases slot
      acquireConcurrencyMock.mockResolvedValueOnce({
        acquired: true,
        inFlight: 1,
        slotToken: 'slot-success',
      });
      deliveryFindUniqueMock.mockResolvedValueOnce(baseRecord);
      providerSendMock.mockResolvedValueOnce({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        statusCode: 200,
        responseBody: 'ok',
        durationMs: 12,
      });

      await processor.process(makeJob({ deliveryId, workspaceId, eventId }));

      expect(acquireConcurrencyMock).toHaveBeenCalledWith(
        `kmq:concurrency:integration:${integrationId}`,
        5,
        INTEGRATION_CONCURRENCY_SAFETY_TTL_MS,
      );
      expect(releaseConcurrencyMock).toHaveBeenCalledWith(
        `kmq:concurrency:integration:${integrationId}`,
        'slot-success',
      );

      // 2. Failure path also releases slot in finally
      releaseConcurrencyMock.mockClear();
      acquireConcurrencyMock.mockResolvedValueOnce({
        acquired: true,
        inFlight: 1,
        slotToken: 'slot-failure',
      });
      deliveryFindUniqueMock.mockResolvedValueOnce(baseRecord);
      providerSendMock.mockRejectedValueOnce(
        new ProviderDeliveryError({
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          message: 'HTTP 502',
          retryable: true,
          statusCode: 502,
          responseBody: 'Bad Gateway',
          durationMs: 40,
        }),
      );

      await expect(
        processor.process(makeJob({ deliveryId, workspaceId, eventId })),
      ).rejects.toThrow('HTTP 502');
      expect(releaseConcurrencyMock).toHaveBeenCalledWith(
        `kmq:concurrency:integration:${integrationId}`,
        'slot-failure',
      );
    });
  });

  it('dispatches ephemeral outbound tunnel deliveries (integration=null, routingRule=null) via tunnel.kestrelmq.local without touching CircuitBreakerService', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = tunnelDeliveryId(eventId);
    const signingSecret = randomBytes(24).toString('hex');

    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: {
        webhookSigningSecret: signingSecret,
        previousSigningSecretEncrypted: null,
        previousSigningSecretExpiresAt: null,
        alertWebhookUrl: null,
        dlqAlertsEnabled: false,
      },
      event: {
        id: eventId,
        eventName: 'order.created',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: { orderId: 'ORD-TUNNEL-1' },
        inboundSource: null,
      },
      routingRule: null,
      integration: null,
    });

    providerSendMock.mockResolvedValueOnce({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 200,
      responseBody: '{"ok":true}',
      durationMs: 9,
    });

    await processor.process(makeJob({ deliveryId, workspaceId, eventId }));

    expect(acquireConcurrencyMock).not.toHaveBeenCalled();
    expect(providerSendMock).toHaveBeenCalledWith({
      credentials: { url: 'https://tunnel.kestrelmq.local/' },
      target: 'https://tunnel.kestrelmq.local/',
      content: { body: '{"orderId":"ORD-TUNNEL-1"}' },
      metadata: {
        workspaceId,
        onSigned: expect.any(Function),
        eventId,
        eventName: 'order.created',
        deliveryId,
        direction: EventDirection.OUTBOUND,
        workspaceSigningSecret: signingSecret,
        previousSigningSecret: undefined,
      },
    });
    expect(breakerResetMock).not.toHaveBeenCalled();
    expect(breakerFailureMock).not.toHaveBeenCalled();
    expect(recordUsageMock).toHaveBeenCalledWith(workspaceId);
  });

  it('applies routingRule.payloadTransform for Slack/Webhook JSON and Telegram HTML deliveries, and fails terminally without tripping CircuitBreaker on invalid JSON output', async () => {
    const workspaceId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();
    const integrationId = randomUUID();
    const signingSecret = randomBytes(24).toString('hex');

    // 1. Slack Incoming Webhook via CUSTOM_WEBHOOK with inline payloadTransform
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: { slackChannel: '#revenue' },
        payload: {
          orderId: 'ORD-SLACK-1',
          amount: 1250,
          note: 'Big "Enterprise" & Partner deal\nClosed!',
        },
        inboundSource: null,
      },
      routingRule: {
        targetOverride: null,
        payloadTransform:
          '{"channel":"{{default recipient.slackChannel \'#general\'}}","text":"[{{event}}] {{payload.orderId}}: {{payload.note}}","amount":{{payload.amount}},"coupon":{{payload.coupon}} }',
        template: null,
      },
      integration: {
        id: integrationId,
        name: 'Slack Revenue Webhook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });
    decryptCredentialsMock.mockReturnValueOnce({
      url: 'https://hooks.slack.com/services/T000/B000/X000',
    });
    providerSendMock.mockResolvedValueOnce({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 200,
      responseBody: 'ok',
      durationMs: 28,
    });

    await processor.process(makeJob({ deliveryId, workspaceId, eventId }));

    const sentSlackCall = providerSendMock.mock.calls[0]?.[0] as {
      content: { body: string };
    };
    expect(JSON.parse(sentSlackCall.content.body)).toEqual({
      channel: '#revenue',
      text: '[order.paid] ORD-SLACK-1: Big "Enterprise" & Partner deal\nClosed!',
      amount: 1250,
      coupon: null,
    });

    // 2. Telegram Bot delivery with inline payloadTransform and template: null
    providerSendMock.mockClear();
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: { telegramChatId: '-100999888' },
        payload: { orderId: 'ORD-TG-1' },
        inboundSource: null,
      },
      routingRule: {
        targetOverride: null,
        payloadTransform:
          '<b>{{event}}</b> — Order <code>{{payload.orderId}}</code> ({{default payload.tier "STANDARD"}})',
        template: null,
      },
      integration: {
        id: integrationId,
        name: 'Telegram Ops Bot',
        channel: IntegrationChannel.TELEGRAM,
        provider: IntegrationProvider.TELEGRAM_BOT,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });
    decryptCredentialsMock.mockReturnValueOnce({
      botToken: '123456:ABC-DEF',
    });
    providerSendMock.mockResolvedValueOnce({
      provider: IntegrationProvider.TELEGRAM_BOT,
      statusCode: 200,
      responseBody: '{"ok":true}',
      durationMs: 31,
    });

    await processor.process(makeJob({ deliveryId, workspaceId, eventId }));
    expect(providerSendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        target: '-100999888',
        content: {
          body: '<b>order.paid</b> — Order <code>ORD-TG-1</code> (STANDARD)',
          text: '<b>order.paid</b> — Order <code>ORD-TG-1</code> (STANDARD)',
        },
      }),
    );

    // 3. Invalid rendered JSON in payloadTransform -> TemplateResolutionError -> FAILED without circuit breaker increment
    breakerFailureMock.mockClear();
    deliveryFindUniqueMock.mockResolvedValueOnce({
      id: deliveryId,
      workspaceId,
      eventId,
      status: DeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      workspace: { webhookSigningSecret: signingSecret },
      event: {
        id: eventId,
        eventName: 'order.paid',
        direction: EventDirection.OUTBOUND,
        recipient: {},
        payload: { orderId: 'ORD-BAD' },
        inboundSource: null,
      },
      routingRule: {
        targetOverride: null,
        payloadTransform: '{"bad": bare_{{payload.orderId}} }',
        template: null,
      },
      integration: {
        id: integrationId,
        name: 'Slack Revenue Webhook',
        channel: IntegrationChannel.WEBHOOK,
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        encryptedCredentials: 'enc',
        iv: 'iv',
        authTag: 'tag',
        isActive: true,
      },
    });
    decryptCredentialsMock.mockReturnValueOnce({
      url: 'https://hooks.slack.com/services/T000/B000/X000',
    });

    await expect(
      processor.process(makeJob({ deliveryId, workspaceId, eventId })),
    ).rejects.toThrow(UnrecoverableError);
    expect(breakerFailureMock).not.toHaveBeenCalled();
  });
});

describe('recordSignedRequest', () => {
  const headers = { 'x-kestrelmq-signature': 'v1=ab', 'x-kestrelmq-timestamp': '1' };

  it('keeps the exact signed bytes when nothing is sensitive', () => {
    const snapshot: Record<string, unknown> = {};
    recordSignedRequest(snapshot)({ headers, rawBody: '{ "a": 1 }' });
    expect(snapshot['signedRequest']).toEqual({ headers, rawBody: '{ "a": 1 }', rawBodyRedacted: false });
  });

  it('masks and flags a body carrying secrets', () => {
    const snapshot: Record<string, unknown> = {};
    recordSignedRequest(snapshot)({ headers, rawBody: '{"apiKey":"leak-me"}' });
    expect(snapshot['signedRequest']).toEqual({ headers, rawBody: '{"apiKey":"[REDACTED]"}', rawBodyRedacted: true });
  });
});

import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { CryptoService } from '../../../common/crypto/crypto.service.js';
import { PinnedHttpClient, type PinnedHttpResponse } from '../../../common/security/pinned-http.client.js';
import {
  SsrfGuard,
  SsrfResolutionError,
  SsrfViolationError,
  type ValidatedTarget,
} from '../../../common/security/ssrf-guard.js';
import { IntegrationChannel, IntegrationProvider } from '../../../generated/prisma/enums.js';
import {
  isRetryableStatusCode,
  ProviderConfigurationError,
  ProviderDeliveryError,
  ProviderSsrfBlockedError,
  redactSecretsFromText,
} from '../errors/provider-delivery.error.js';
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  NotificationProvider,
  type ProviderSendRequest,
  type ProviderSendResult,
  type ProviderTestContext,
} from '../interfaces/notification-provider.interface.js';
import {
  parseWebhookCredentials,
  type ProviderCredentials,
} from '../schemas/provider-credentials.schema.js';

const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  'content-type',
  'user-agent',
  'x-kestrelmq-timestamp',
  'x-kestrelmq-signature',
  'x-kestrelmq-delivery-id',
  'x-kestrelmq-event-id',
]);

function isValidHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

@Injectable()
export class WebhookAdapter extends NotificationProvider {
  override readonly provider = IntegrationProvider.CUSTOM_WEBHOOK;
  override readonly channel = IntegrationChannel.WEBHOOK;

  readonly #cryptoService: CryptoService;
  readonly #ssrfGuard: SsrfGuard;
  readonly #httpClient: PinnedHttpClient;

  constructor(cryptoService: CryptoService, ssrfGuard: SsrfGuard, httpClient: PinnedHttpClient) {
    super();
    this.#cryptoService = cryptoService;
    this.#ssrfGuard = ssrfGuard;
    this.#httpClient = httpClient;
  }

  override async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const credentials = parseWebhookCredentials(request.credentials);
    const targetUrl =
      request.target && request.target.trim().length > 0 ? request.target.trim() : credentials.url;

    if (!isValidHttpUrl(targetUrl)) {
      throw new ProviderConfigurationError(
        this.provider,
        'Webhook target must be a valid http:// or https:// URL',
      );
    }

    const signingSecret =
      request.metadata?.workspaceSigningSecret?.trim() || credentials.signingSecret?.trim();

    if (!signingSecret) {
      throw new ProviderConfigurationError(
        this.provider,
        'Webhook signing secret is required for outbound HMAC-SHA256 signing',
      );
    }

    const rawBody = request.content.body;
    const previousSecret = request.metadata?.previousSigningSecret?.trim();
    const { timestamp, signature } = this.#cryptoService.signWebhookPayloadMulti(
      rawBody,
      previousSecret && previousSecret !== signingSecret
        ? [signingSecret, previousSecret]
        : [signingSecret],
      request.metadata?.timestampSec,
    );

    const headers: Record<string, string> = {};
    if (credentials.headers) {
      for (const [key, value] of Object.entries(credentials.headers)) {
        if (!RESERVED_HEADER_NAMES.has(key.toLowerCase())) {
          headers[key] = value;
        }
      }
    }

    headers['Content-Type'] = 'application/json';
    headers['User-Agent'] = 'KestrelMQ-Webhook/1.0';
    headers['X-KestrelMQ-Timestamp'] = String(timestamp);
    headers['X-KestrelMQ-Signature'] = signature;
    if (request.metadata?.deliveryId) {
      headers['X-KestrelMQ-Delivery-Id'] = request.metadata.deliveryId;
    }
    if (request.metadata?.eventId) {
      headers['X-KestrelMQ-Event-Id'] = request.metadata.eventId;
    }

    request.metadata?.onSigned?.({
      headers: {
        'x-kestrelmq-timestamp': String(timestamp),
        'x-kestrelmq-signature': signature,
      },
      rawBody,
    });

    const startedAt = performance.now();

    const validatedTarget = await this.#validateTarget(targetUrl, startedAt, request.metadata?.workspaceId);

    let response: PinnedHttpResponse;
    try {
      response = await this.#httpClient.post({
        target: validatedTarget,
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(DEFAULT_PROVIDER_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      const durationMs = Math.round(performance.now() - startedAt);
      const rawMessage = error instanceof Error ? error.message : 'Outbound webhook network error';
      throw new ProviderDeliveryError({
        provider: this.provider,
        message: redactSecretsFromText(
          `Webhook request failed: ${rawMessage}`,
          previousSecret ? [signingSecret, previousSecret] : [signingSecret],
        ),
        retryable: true,
        statusCode: null,
        responseBody: null,
        durationMs,
        cause: error,
      });
    }

    const responseBody = response.body;
    const durationMs = Math.round(performance.now() - startedAt);
    const statusCode = response.statusCode;

    if (statusCode < 200 || statusCode > 299) {
      throw new ProviderDeliveryError({
        provider: this.provider,
        message: `Webhook endpoint responded with HTTP ${statusCode}`,
        retryable: isRetryableStatusCode(statusCode),
        statusCode,
        responseBody,
        durationMs,
      });
    }

    return {
      provider: this.provider,
      statusCode,
      responseBody,
      durationMs,
    };
  }

  async #validateTarget(
    targetUrl: string,
    startedAt: number,
    workspaceId: string | undefined,
  ): Promise<ValidatedTarget> {
    try {
      return await this.#ssrfGuard.resolveAndValidate(targetUrl, workspaceId);
    } catch (error: unknown) {
      if (error instanceof SsrfViolationError) {
        throw new ProviderSsrfBlockedError(this.provider, `Webhook target blocked: ${error.message}`, {
          reason: error.reason,
          hostname: error.hostname,
          blockedAddress: error.blockedAddress,
        });
      }
      if (error instanceof SsrfResolutionError) {
        throw new ProviderDeliveryError({
          provider: this.provider,
          message: `Webhook request failed: ${error.message}`,
          retryable: true,
          statusCode: null,
          responseBody: null,
          durationMs: Math.round(performance.now() - startedAt),
          cause: error,
        });
      }
      throw error;
    }
  }

  override async testConnection(
    credentials: ProviderCredentials,
    context: ProviderTestContext,
  ): Promise<ProviderSendResult> {
    const testBody = JSON.stringify({
      event: 'kestrelmq.integration.test',
      timestamp: new Date().toISOString(),
      message: 'KestrelMQ connectivity verification ping',
    });

    return this.send({
      credentials,
      target: context.target,
      content: { body: testBody },
      metadata: {
        workspaceId: context.workspaceId,
        workspaceSigningSecret: context.workspaceSigningSecret,
      },
    });
  }
}

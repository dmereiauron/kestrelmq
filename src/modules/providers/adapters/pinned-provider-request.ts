import { performance } from 'node:perf_hooks';
import type {
  PinnedHttpClient,
  PinnedHttpResponse,
} from '../../../common/security/pinned-http.client.js';
import {
  type SsrfGuard,
  SsrfViolationError,
} from '../../../common/security/ssrf-guard.js';
import type { IntegrationProvider } from '../../../generated/prisma/enums.js';
import {
  isRetryableStatusCode,
  ProviderDeliveryError,
  ProviderSsrfBlockedError,
  redactSecretsFromText,
} from '../errors/provider-delivery.error.js';
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type ProviderSendResult,
} from '../interfaces/notification-provider.interface.js';

export interface PinnedProviderRequest {
  readonly provider: IntegrationProvider;
  /** Human-readable API name used in error messages. */
  readonly label: string;
  readonly endpoint: string;
  readonly method: 'GET' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly secret: string;
}

/**
 * Provider REST call that is SSRF-validated and pinned to the resolved addresses. Redirects are never followed:
 * any non-2xx (including 3xx) fails the delivery.
 */
export async function sendPinnedProviderRequest(
  ssrfGuard: SsrfGuard,
  httpClient: PinnedHttpClient,
  request: PinnedProviderRequest,
): Promise<ProviderSendResult> {
  const { provider, label, secret } = request;
  const startedAt = performance.now();
  const elapsed = (): number => Math.round(performance.now() - startedAt);

  let response: PinnedHttpResponse;
  try {
    const target = await ssrfGuard.resolveAndValidate(request.endpoint);
    response = await httpClient.request({
      target,
      method: request.method,
      headers: request.headers ?? {},
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: AbortSignal.timeout(DEFAULT_PROVIDER_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    if (error instanceof SsrfViolationError) {
      throw new ProviderSsrfBlockedError(provider, `${label} target blocked: ${error.message}`, {
        reason: error.reason,
        hostname: error.hostname,
        blockedAddress: error.blockedAddress,
      });
    }
    const rawMessage = error instanceof Error ? error.message : `${label} network error`;
    throw new ProviderDeliveryError({
      provider,
      message: redactSecretsFromText(`${label} request failed: ${rawMessage}`, [secret]),
      retryable: true,
      statusCode: null,
      responseBody: null,
      durationMs: elapsed(),
      cause: error,
    });
  }

  const { statusCode, body } = response;
  if (statusCode < 200 || statusCode > 299) {
    throw new ProviderDeliveryError({
      provider,
      message: `${label} responded with HTTP ${statusCode}`,
      retryable: isRetryableStatusCode(statusCode),
      statusCode,
      responseBody: redactSecretsFromText(body, [secret]),
      durationMs: elapsed(),
    });
  }

  return { provider, statusCode, responseBody: body, durationMs: elapsed() };
}

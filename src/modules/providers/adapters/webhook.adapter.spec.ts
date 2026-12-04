import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CryptoService } from '../../../common/crypto/crypto.service.js';
import type { PinnedHttpClient } from '../../../common/security/pinned-http.client.js';
import {
  type SsrfGuard,
  SsrfResolutionError,
  SsrfViolationError,
} from '../../../common/security/ssrf-guard.js';
import type { EnvConfig } from '../../../config/env.validation.js';
import { IntegrationChannel, IntegrationProvider } from '../../../generated/prisma/enums.js';
import {
  ProviderConfigurationError,
  ProviderDeliveryError,
  ProviderSsrfBlockedError,
} from '../errors/provider-delivery.error.js';
import { DEFAULT_PROVIDER_TIMEOUT_MS } from '../interfaces/notification-provider.interface.js';
import { WebhookAdapter } from './webhook.adapter.js';

describe('WebhookAdapter', () => {
  let cryptoService: CryptoService;
  let adapter: WebhookAdapter;
  let workspaceSigningSecret: string;
  let resolveAndValidate: ReturnType<typeof vi.fn>;
  let post: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const masterKeyHex = randomBytes(32).toString('hex');
    workspaceSigningSecret = `whsec_${randomBytes(24).toString('hex')}`;

    const configService = {
      get: vi.fn((key: keyof EnvConfig) =>
        key === 'ENCRYPTION_MASTER_KEY' ? masterKeyHex : undefined,
      ),
    } as unknown as ConfigService<EnvConfig, true>;

    cryptoService = new CryptoService(configService);
    resolveAndValidate = vi.fn(async (candidate: string) => {
      const url = new URL(candidate);
      return { url, hostname: url.hostname, addresses: [{ address: '93.184.216.34', family: 4 }] };
    });
    post = vi.fn();
    adapter = new WebhookAdapter(
      cryptoService,
      { resolveAndValidate } as unknown as SsrfGuard,
      { post } as unknown as PinnedHttpClient,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('secret rotation grace window signatures', () => {
    const body = JSON.stringify({ event: 'order.paid' });
    const send = async (previousSigningSecret?: string): Promise<Record<string, string>> => {
      post.mockResolvedValueOnce({ statusCode: 200, body: 'ok' });
      await adapter.send({
        credentials: { url: 'https://hooks.client.example/kestrel' },
        content: { body },
        metadata: {
          workspaceSigningSecret,
          ...(previousSigningSecret === undefined ? {} : { previousSigningSecret }),
        },
      });
      return (post.mock.calls.at(-1)![0] as { headers: Record<string, string> }).headers;
    };

    it('signs with both secrets as v1=<new>,v1=<old> while a previous secret is supplied', async () => {
      const previous = `whsec_${randomBytes(24).toString('hex')}`;
      const headers = await send(previous);
      const header = headers['X-KestrelMQ-Signature']!;
      const ts = Number(headers['X-KestrelMQ-Timestamp']);

      expect(header).toMatch(/^v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
      const [first, second] = header.split(',');
      expect(first).toBe(cryptoService.signWebhookPayload(body, workspaceSigningSecret, ts).signature);
      expect(second).toBe(cryptoService.signWebhookPayload(body, previous, ts).signature);
      expect(cryptoService.verifyWebhookSignature(body, header, ts, workspaceSigningSecret)).toBe(true);
      expect(cryptoService.verifyWebhookSignature(body, header, ts, previous)).toBe(true);
    });

    it('falls back to a single v1=<new> when no (or an identical) previous secret is supplied', async () => {
      expect((await send())['X-KestrelMQ-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
      expect((await send(workspaceSigningSecret))['X-KestrelMQ-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    });
  });

  it('sends HTTP POST with 10s AbortSignal timeout and verifiable v1= HMAC-SHA256 headers while blocking reserved header overrides', async () => {
    expect(adapter.provider).toBe(IntegrationProvider.CUSTOM_WEBHOOK);
    expect(adapter.channel).toBe(IntegrationChannel.WEBHOOK);

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    post.mockResolvedValueOnce({ statusCode: 200, body: '{"received":true}' });

    const fixedTimestamp = Math.floor(Date.now() / 1000);
    const jsonBody = JSON.stringify({ event: 'order.paid', orderId: 'ord_99' });

    const result = await adapter.send({
      credentials: {
        url: 'https://hooks.client.example/kestrel',
        headers: {
          'X-Custom-Source': 'checkout',
          'x-kestrelmq-signature': 'v1=spoofed',
          'x-kestrelmq-delivery-id': 'spoofed-delivery',
          'x-kestrelmq-event-id': 'spoofed-event',
          'content-type': 'text/plain',
        },
      },
      content: { body: jsonBody },
      metadata: {
        workspaceSigningSecret,
        timestampSec: fixedTimestamp,
        deliveryId: 'delivery-123',
        eventId: 'event-456',
      },
    });

    expect(timeoutSpy).toHaveBeenCalledWith(DEFAULT_PROVIDER_TIMEOUT_MS);
    expect(DEFAULT_PROVIDER_TIMEOUT_MS).toBe(10_000);
    expect(resolveAndValidate).toHaveBeenCalledWith('https://hooks.client.example/kestrel', undefined);
    expect(post).toHaveBeenCalledTimes(1);

    const [init] = post.mock.calls[0]! as [
      {
        target: { url: URL; addresses: readonly { address: string }[] };
        body: string;
        signal: AbortSignal;
        headers: Record<string, string>;
      },
    ];
    expect(init.target.url.href).toBe('https://hooks.client.example/kestrel');
    expect(init.target.addresses[0]?.address).toBe('93.184.216.34');
    expect(init.body).toBe(jsonBody);
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const headers = init.headers;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Custom-Source']).toBe('checkout');
    expect(headers['X-KestrelMQ-Timestamp']).toBe(String(fixedTimestamp));
    expect(headers['X-KestrelMQ-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(headers['x-kestrelmq-signature']).toBeUndefined();
    expect(headers['X-KestrelMQ-Delivery-Id']).toBe('delivery-123');
    expect(headers['X-KestrelMQ-Event-Id']).toBe('event-456');
    expect(headers['x-kestrelmq-delivery-id']).toBeUndefined();
    expect(headers['x-kestrelmq-event-id']).toBeUndefined();

    const verified = cryptoService.verifyWebhookSignature(
      jsonBody,
      headers['X-KestrelMQ-Signature']!,
      headers['X-KestrelMQ-Timestamp']!,
      workspaceSigningSecret,
    );
    expect(verified).toBe(true);

    expect(result.provider).toBe(IntegrationProvider.CUSTOM_WEBHOOK);
    expect(result.statusCode).toBe(200);
    expect(result.responseBody).toBe('{"received":true}');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('classifies 4xx as fatal, 429/5xx/network timeouts as retryable, and rejects missing secrets or invalid target URLs', async () => {
    // Missing signing secret -> ProviderConfigurationError
    await expect(
      adapter.send({
        credentials: { url: 'https://hooks.client.example/ingest' },
        content: { body: '{}' },
      }),
    ).rejects.toThrow(ProviderConfigurationError);

    // Invalid target override URL -> ProviderConfigurationError
    await expect(
      adapter.send({
        credentials: { url: 'https://hooks.client.example/ingest' },
        target: 'ftp://invalid.protocol/hook',
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toThrow(ProviderConfigurationError);

    // 404 -> non-retryable ProviderDeliveryError
    post.mockResolvedValueOnce({ statusCode: 404, body: 'Not Found' });
    await expect(
      adapter.send({
        credentials: { url: 'https://hooks.client.example/missing' },
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toMatchObject({
      name: 'ProviderDeliveryError',
      retryable: false,
      statusCode: 404,
      responseBody: 'Not Found',
    });

    // 503 -> retryable ProviderDeliveryError
    post.mockResolvedValueOnce({ statusCode: 503, body: 'Service Unavailable' });
    await expect(
      adapter.send({
        credentials: { url: 'https://hooks.client.example/flaky' },
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toMatchObject({
      name: 'ProviderDeliveryError',
      retryable: true,
      statusCode: 503,
    });

    // Timeout / network rejection -> retryable ProviderDeliveryError with null statusCode
    post.mockRejectedValueOnce(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    );
    let caughtError: unknown;
    try {
      await adapter.testConnection(
        { url: 'https://hooks.client.example/slow' },
        { workspaceSigningSecret },
      );
    } catch (err: unknown) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(ProviderDeliveryError);
    expect((caughtError as ProviderDeliveryError).retryable).toBe(true);
    expect((caughtError as ProviderDeliveryError).statusCode).toBeNull();
  });

  it('fails terminally with ProviderSsrfBlockedError and never opens a socket when the SSRF guard rejects the target', async () => {
    resolveAndValidate.mockRejectedValueOnce(
      new SsrfViolationError('BLOCKED_ADDRESS', 'resolves to a blocked address', {
        hostname: 'metadata.evil.example',
        blockedAddress: '169.254.169.254',
      }),
    );

    await expect(
      adapter.send({
        credentials: { url: 'https://metadata.evil.example/hook' },
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toMatchObject({
      name: 'ProviderSsrfBlockedError',
      reason: 'BLOCKED_ADDRESS',
      blockedAddress: '169.254.169.254',
    });
    expect(post).not.toHaveBeenCalled();

    resolveAndValidate.mockRejectedValueOnce(new SsrfViolationError('INVALID_URL', 'bad'));
    await expect(
      adapter.send({
        credentials: { url: 'https://x.example/hook' },
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toBeInstanceOf(ProviderSsrfBlockedError);
    expect(ProviderSsrfBlockedError.prototype).toBeInstanceOf(ProviderConfigurationError);
  });

  it('treats DNS resolution failures as retryable delivery errors', async () => {
    resolveAndValidate.mockRejectedValueOnce(new SsrfResolutionError('nx.example'));

    await expect(
      adapter.send({
        credentials: { url: 'https://nx.example/hook' },
        content: { body: '{}' },
        metadata: { workspaceSigningSecret },
      }),
    ).rejects.toMatchObject({ name: 'ProviderDeliveryError', retryable: true, statusCode: null });
    expect(post).not.toHaveBeenCalled();
  });

  it('attaches X-KestrelMQ-Event when eventName is present and dispatches tunnel.kestrelmq.local targets via TunnelService without opening an HTTP socket', async () => {
    const tunnelDispatch = vi.fn().mockResolvedValueOnce({
      statusCode: 200,
      responseBody: '{"local":true}',
      durationMs: 11,
    });

    const tunnelAdapter = new WebhookAdapter(
      cryptoService,
      { resolveAndValidate } as unknown as SsrfGuard,
      { post } as unknown as PinnedHttpClient,
      { dispatch: tunnelDispatch } as never,
    );

    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const deliveryId = '22222222-2222-4222-8222-222222222222';
    const eventId = '33333333-3333-4333-8333-333333333333';
    const rawBody = '{"orderId":"ord_local","nested":{"amount":42}}';

    const result = await tunnelAdapter.send({
      credentials: {
        url: 'https://tunnel.kestrelmq.local/webhooks',
        headers: {
          'X-App-Env': 'dev',
          'x-kestrelmq-event': 'spoofed.event',
        },
      },
      content: { body: rawBody },
      metadata: {
        workspaceId,
        deliveryId,
        eventId,
        eventName: 'order.created',
        direction: 'OUTBOUND',
        workspaceSigningSecret,
      },
    });

    expect(resolveAndValidate).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(tunnelDispatch).toHaveBeenCalledOnce();

    const dispatched = tunnelDispatch.mock.calls[0]![0] as {
      workspaceId: string;
      deliveryId: string;
      eventId: string;
      eventName: string;
      direction: string;
      headers: Record<string, string>;
      rawBody: string;
    };
    expect(dispatched.workspaceId).toBe(workspaceId);
    expect(dispatched.deliveryId).toBe(deliveryId);
    expect(dispatched.eventId).toBe(eventId);
    expect(dispatched.eventName).toBe('order.created');
    expect(dispatched.direction).toBe('OUTBOUND');
    expect(dispatched.rawBody).toBe(rawBody);
    expect(dispatched.headers['x-app-env']).toBe('dev');
    expect(dispatched.headers['x-kestrelmq-event']).toBe('order.created');
    expect(dispatched.headers['x-kestrelmq-delivery-id']).toBe(deliveryId);
    expect(dispatched.headers['x-kestrelmq-event-id']).toBe(eventId);
    expect(
      cryptoService.verifyWebhookSignature(
        rawBody,
        dispatched.headers['x-kestrelmq-signature']!,
        dispatched.headers['x-kestrelmq-timestamp']!,
        workspaceSigningSecret,
      ),
    ).toBe(true);
    expect(result).toEqual({
      provider: IntegrationProvider.CUSTOM_WEBHOOK,
      statusCode: 200,
      responseBody: '{"local":true}',
      durationMs: 11,
    });

    // Embedded credentials on tunnel.kestrelmq.local still fail terminally as ProviderSsrfBlockedError
    await expect(
      tunnelAdapter.send({
        credentials: { url: 'https://user:pass@tunnel.kestrelmq.local/webhooks' },
        content: { body: '{}' },
        metadata: { workspaceId, workspaceSigningSecret },
      }),
    ).rejects.toBeInstanceOf(ProviderSsrfBlockedError);
  });
});

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisService } from '../../common/redis/redis.service.js';
import { ProviderDeliveryError } from '../providers/errors/provider-delivery.error.js';
import {
  isTunnelSentinelHostname,
  isTunnelSentinelUrl,
  tunnelSessionChannel,
  tunnelSessionsKey,
} from './tunnel.constants.js';
import { TunnelService, type TunnelSubscriberClient } from './tunnel.service.js';
import type { TunnelPubSubRequestEnvelope } from './tunnel.types.js';

class FakeSubscriber extends EventEmitter implements TunnelSubscriberClient {
  status = 'wait';
  readonly connect = vi.fn(async () => {
    this.status = 'ready';
  });
  readonly subscribe = vi.fn(async () => 1);
  readonly unsubscribe = vi.fn(async () => 1);
  readonly quit = vi.fn(async () => {
    this.status = 'end';
    return 'OK';
  });
  readonly disconnect = vi.fn(() => {
    this.status = 'end';
  });
}

describe('TunnelService & tunnel constants', () => {
  let evalMock: ReturnType<typeof vi.fn>;
  let zcountMock: ReturnType<typeof vi.fn>;
  let publishMock: ReturnType<typeof vi.fn>;
  let subscriber: FakeSubscriber;
  let service: TunnelService;

  beforeEach(() => {
    evalMock = vi.fn();
    zcountMock = vi.fn().mockResolvedValue(0);
    publishMock = vi.fn().mockResolvedValue(1);
    subscriber = new FakeSubscriber();

    const redisService = {
      eval: evalMock,
      getClient: () => ({
        zcount: zcountMock,
        publish: publishMock,
      }),
    } as unknown as RedisService;

    service = new TunnelService(redisService, () => subscriber);
  });

  afterEach(async () => {
    await service.onApplicationShutdown();
  });

  it('validates tunnel.kestrelmq.local sentinel URLs and rejects embedded credentials or non-http schemes', () => {
    expect(isTunnelSentinelHostname('tunnel.kestrelmq.local')).toBe(true);
    expect(isTunnelSentinelHostname('  TUNNEL.KESTRELMQ.LOCAL  ')).toBe(true);
    expect(isTunnelSentinelHostname('evil.tunnel.kestrelmq.local')).toBe(false);

    expect(isTunnelSentinelUrl('https://tunnel.kestrelmq.local/')).toBe(true);
    expect(isTunnelSentinelUrl('http://tunnel.kestrelmq.local/webhooks/stripe')).toBe(true);
    expect(isTunnelSentinelUrl('https://user:pass@tunnel.kestrelmq.local/')).toBe(false);
    expect(isTunnelSentinelUrl('ws://tunnel.kestrelmq.local/')).toBe(false);
    expect(isTunnelSentinelUrl('https://hooks.example.com/tunnel.kestrelmq.local')).toBe(false);
    expect(isTunnelSentinelUrl('not-a-url')).toBe(false);
  });

  it('registers, refreshes, checks, lists, and unregisters workspace sessions in Redis', async () => {
    const workspaceId = randomUUID();
    const sessionId = randomUUID();

    evalMock.mockResolvedValueOnce([1, 2]);
    const registered = await service.registerSession(workspaceId, sessionId, 1_000, 5);
    expect(registered).toEqual({ registered: true, activeCount: 2 });
    expect(evalMock).toHaveBeenLastCalledWith(
      expect.any(String),
      [tunnelSessionsKey(workspaceId)],
      [1_000, 45_000, 60_000, 5, sessionId],
    );

    evalMock.mockResolvedValueOnce([0, 5]);
    const capped = await service.registerSession(workspaceId, randomUUID(), 1_000, 5);
    expect(capped).toEqual({ registered: false, activeCount: 5 });

    evalMock.mockResolvedValueOnce(1);
    await service.refreshSession(workspaceId, sessionId, 2_000);
    expect(evalMock).toHaveBeenLastCalledWith(
      expect.any(String),
      [tunnelSessionsKey(workspaceId)],
      [2_000, 45_000, 60_000, sessionId],
    );

    zcountMock.mockResolvedValueOnce(1);
    expect(await service.hasActiveSession(workspaceId, 3_000)).toBe(true);
    expect(zcountMock).toHaveBeenCalledWith(tunnelSessionsKey(workspaceId), '(3000', '+inf');

    evalMock.mockResolvedValueOnce([sessionId]);
    expect(await service.listLiveSessions(workspaceId, 3_000)).toEqual([sessionId]);

    evalMock.mockResolvedValueOnce(1);
    expect(await service.unregisterSession(workspaceId, sessionId)).toBe(true);
  });

  it('dispatches signed payloads over Pub/Sub, fails over stale sessions (PUBLISH=0), and returns 2xx responses', async () => {
    const workspaceId = randomUUID();
    const staleSession = randomUUID();
    const liveSession = randomUUID();
    const deliveryId = randomUUID();
    const eventId = randomUUID();

    // listLiveSessions -> [staleSession, liveSession], then unregisterSession -> 1
    evalMock.mockResolvedValueOnce([staleSession, liveSession]).mockResolvedValueOnce(1);

    publishMock.mockImplementation(async (channel: string, message: string) => {
      if (channel === tunnelSessionChannel(staleSession)) {
        return 0;
      }
      const envelope = JSON.parse(message) as TunnelPubSubRequestEnvelope;
      queueMicrotask(() => {
        subscriber.emit(
          'message',
          envelope.replyChannel,
          JSON.stringify({
            requestId: envelope.requestId,
            workspaceId,
            statusCode: 202,
            responseBody: '{"accepted":true}',
            error: null,
            durationMs: 17,
          }),
        );
      });
      return 1;
    });

    const result = await service.dispatch({
      workspaceId,
      deliveryId,
      eventId,
      eventName: 'order.created',
      direction: 'OUTBOUND',
      headers: {
        'content-type': 'application/json',
        'x-kestrelmq-signature': 'v1=abcd',
      },
      rawBody: '{"orderId":"ord_1"}',
    });

    expect(subscriber.connect).toHaveBeenCalledOnce();
    expect(subscriber.subscribe).toHaveBeenCalledWith(service.replyChannel);
    expect(publishMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      statusCode: 202,
      responseBody: '{"accepted":true}',
      durationMs: 17,
    });
  });

  it('classifies 4xx vs 408/429/5xx/null responses, ignores cross-workspace replies, and times out cleanly', async () => {
    const workspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const liveSession = randomUUID();

    const makeInput = (timeoutMs = 200) => ({
      workspaceId,
      deliveryId: randomUUID(),
      eventId: randomUUID(),
      eventName: 'order.failed',
      direction: 'OUTBOUND' as const,
      headers: { 'content-type': 'application/json' },
      rawBody: '{}',
      timeoutMs,
    });

    // 1. No active sessions -> retryable error
    evalMock.mockResolvedValueOnce([]);
    await expect(service.dispatch(makeInput())).rejects.toMatchObject({
      name: 'ProviderDeliveryError',
      retryable: true,
      statusCode: null,
    });

    // 2. HTTP 400 -> non-retryable
    evalMock.mockResolvedValueOnce([liveSession]);
    publishMock.mockImplementationOnce(async (_ch: string, msg: string) => {
      const env = JSON.parse(msg) as TunnelPubSubRequestEnvelope;
      queueMicrotask(() => {
        subscriber.emit(
          'message',
          env.replyChannel,
          JSON.stringify({
            requestId: env.requestId,
            workspaceId,
            statusCode: 400,
            responseBody: 'Bad payload',
            error: null,
            durationMs: 5,
          }),
        );
      });
      return 1;
    });
    await expect(service.dispatch(makeInput())).rejects.toMatchObject({
      name: 'ProviderDeliveryError',
      retryable: false,
      statusCode: 400,
      responseBody: 'Bad payload',
    });

    // 3. HTTP 408 & 429 & 502 & null -> retryable
    for (const status of [408, 429, 502, null] as const) {
      evalMock.mockResolvedValueOnce([liveSession]);
      publishMock.mockImplementationOnce(async (_ch: string, msg: string) => {
        const env = JSON.parse(msg) as TunnelPubSubRequestEnvelope;
        queueMicrotask(() => {
          subscriber.emit(
            'message',
            env.replyChannel,
            JSON.stringify({
              requestId: env.requestId,
              workspaceId,
              statusCode: status,
              responseBody: status === null ? null : 'error',
              error: status === null ? 'connection refused' : null,
              durationMs: 9,
            }),
          );
        });
        return 1;
      });

      const err = await service.dispatch(makeInput()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderDeliveryError);
      expect((err as ProviderDeliveryError).retryable).toBe(true);
      expect((err as ProviderDeliveryError).statusCode).toBe(status);
    }

    // 4. Cross-workspace reply is ignored, so request times out with retryable error
    evalMock.mockResolvedValueOnce([liveSession]);
    publishMock.mockImplementationOnce(async (_ch: string, msg: string) => {
      const env = JSON.parse(msg) as TunnelPubSubRequestEnvelope;
      queueMicrotask(() => {
        subscriber.emit(
          'message',
          env.replyChannel,
          JSON.stringify({
            requestId: env.requestId,
            workspaceId: otherWorkspaceId,
            statusCode: 200,
            responseBody: 'spoofed',
            error: null,
            durationMs: 1,
          }),
        );
      });
      return 1;
    });

    await expect(service.dispatch(makeInput(40))).rejects.toMatchObject({
      name: 'ProviderDeliveryError',
      retryable: true,
      statusCode: null,
    });
  });
});

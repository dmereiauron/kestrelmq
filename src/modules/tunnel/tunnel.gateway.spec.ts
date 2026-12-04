import { ConfigService } from '@nestjs/config';
import type { HttpAdapterHost } from '@nestjs/core';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { apiKeyCacheKey } from '../../common/guards/api-key.guard.js';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { WorkspaceStateService } from '../../common/workspace/workspace-state.service.js';
import { WorkspaceSuspendedException } from '../../common/workspace/workspace-suspended.exception.js';
import type { EnvConfig } from '../../config/env.validation.js';
import {
  TUNNEL_CLOSE_GOING_AWAY,
  TUNNEL_CLOSE_UNAUTHORIZED,
  TUNNEL_CLOSE_WORKSPACE_SUSPENDED,
  tunnelSessionChannel,
} from './tunnel.constants.js';
import { TunnelGateway } from './tunnel.gateway.js';
import type { TunnelService, TunnelSubscriberClient } from './tunnel.service.js';
import type {
  TunnelConnectedFrame,
  TunnelEventFrame,
  TunnelPubSubReplyEnvelope,
  TunnelPubSubRequestEnvelope,
} from './tunnel.types.js';

class InMemoryPubSubBus {
  readonly #subscribers = new Map<string, Set<FakePubSubSubscriber>>();
  readonly published: { readonly channel: string; readonly message: string }[] = [];

  createSubscriber(): FakePubSubSubscriber {
    return new FakePubSubSubscriber(this);
  }

  register(channel: string, sub: FakePubSubSubscriber): void {
    const existing = this.#subscribers.get(channel) ?? new Set<FakePubSubSubscriber>();
    existing.add(sub);
    this.#subscribers.set(channel, existing);
  }

  unregister(channel: string, sub: FakePubSubSubscriber): void {
    const existing = this.#subscribers.get(channel);
    if (!existing) {
      return;
    }
    existing.delete(sub);
    if (existing.size === 0) {
      this.#subscribers.delete(channel);
    }
  }

  unregisterAll(sub: FakePubSubSubscriber): void {
    for (const [channel, set] of this.#subscribers) {
      set.delete(sub);
      if (set.size === 0) {
        this.#subscribers.delete(channel);
      }
    }
  }

  publish(channel: string, message: string): number {
    this.published.push({ channel, message });
    const subs = this.#subscribers.get(channel);
    if (!subs || subs.size === 0) {
      return 0;
    }
    for (const sub of subs) {
      sub.emit('message', channel, message);
    }
    return subs.size;
  }
}

class FakePubSubSubscriber extends EventEmitter implements TunnelSubscriberClient {
  status = 'wait';
  readonly #bus: InMemoryPubSubBus;

  constructor(bus: InMemoryPubSubBus) {
    super();
    this.#bus = bus;
  }

  async connect(): Promise<void> {
    this.status = 'ready';
  }

  async subscribe(...channels: string[]): Promise<number> {
    for (const ch of channels) {
      this.#bus.register(ch, this);
    }
    return channels.length;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    for (const ch of channels) {
      this.#bus.unregister(ch, this);
    }
    return channels.length;
  }

  async quit(): Promise<string> {
    this.#bus.unregisterAll(this);
    this.status = 'end';
    return 'OK';
  }

  disconnect(): void {
    this.#bus.unregisterAll(this);
    this.status = 'end';
  }
}

function waitForJsonFrame<T>(ws: WebSocket): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      cleanup();
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');
      resolve(JSON.parse(text) as T);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function expectUpgradeRejected(
  url: string,
  headers?: Record<string, string>,
): Promise<{ readonly statusCode: number; readonly body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        ws.terminate();
        resolve({
          statusCode: res.statusCode ?? 0,
          body: JSON.parse(text) as Record<string, unknown>,
        });
      });
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WebSocket upgrade to be rejected, but it succeeded'));
    });
    ws.once('error', (err) => {
      reject(err);
    });
  });
}

describe('TunnelGateway (/v1/tunnel)', () => {
  let server: Server;
  let wsUrl: string;
  let cryptoService: CryptoService;
  let redisStore: Map<string, string>;
  let bus: InMemoryPubSubBus;
  let apiKeyFindUniqueMock: ReturnType<typeof vi.fn>;
  let apiKeyUpdateMock: ReturnType<typeof vi.fn>;
  let assertNotSuspendedMock: ReturnType<typeof vi.fn>;
  let registerSessionMock: ReturnType<typeof vi.fn>;
  let refreshSessionMock: ReturnType<typeof vi.fn>;
  let unregisterSessionMock: ReturnType<typeof vi.fn>;
  let gateway: TunnelGateway;

  const workspaceA = randomUUID();
  const workspaceB = randomUUID();
  const rawApiKeyA = `kmq_live_${randomBytes(16).toString('hex')}`;
  let keyHashA: string;
  const apiKeyIdA = randomUUID();

  beforeEach(async () => {
    const masterKeyHex = randomBytes(32).toString('hex');
    const configService = {
      get: vi.fn((key: keyof EnvConfig) =>
        key === 'ENCRYPTION_MASTER_KEY' ? masterKeyHex : undefined,
      ),
    } as unknown as ConfigService<EnvConfig, true>;
    cryptoService = new CryptoService(configService);
    keyHashA = cryptoService.hashSha256(rawApiKeyA);

    redisStore = new Map<string, string>();
    bus = new InMemoryPubSubBus();

    const redisService = {
      get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
      setEx: vi.fn(async (key: string, _ttl: number, val: string) => {
        redisStore.set(key, val);
      }),
      del: vi.fn(async (...keys: string[]) => {
        let deleted = 0;
        for (const k of keys) {
          if (redisStore.delete(k)) deleted += 1;
        }
        return deleted;
      }),
      getClient: () => ({
        publish: vi.fn(async (channel: string, message: string) => bus.publish(channel, message)),
      }),
    } as unknown as RedisService;

    apiKeyFindUniqueMock = vi.fn(async ({ where }: { where: { keyHash: string } }) => {
      if (where.keyHash === keyHashA) {
        return { id: apiKeyIdA, workspaceId: workspaceA, revokedAt: null };
      }
      return null;
    });
    apiKeyUpdateMock = vi.fn().mockResolvedValue({});

    const prismaService = {
      apiKey: {
        findUnique: apiKeyFindUniqueMock,
        update: apiKeyUpdateMock,
      },
    } as unknown as PrismaService;

    assertNotSuspendedMock = vi.fn().mockResolvedValue(undefined);
    const workspaceState = {
      assertNotSuspended: assertNotSuspendedMock,
    } as unknown as WorkspaceStateService;

    registerSessionMock = vi.fn().mockResolvedValue({ registered: true, activeCount: 1 });
    refreshSessionMock = vi.fn().mockResolvedValue(undefined);
    unregisterSessionMock = vi.fn().mockResolvedValue(true);

    const tunnelService = {
      registerSession: registerSessionMock,
      refreshSession: refreshSessionMock,
      unregisterSession: unregisterSessionMock,
      createSubscriberClient: () => bus.createSubscriber(),
    } as unknown as TunnelService;

    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${addr.port}/v1/tunnel`;

    const httpAdapterHost = {
      httpAdapter: {
        getHttpServer: () => server,
      },
    } as unknown as HttpAdapterHost;

    gateway = new TunnelGateway(
      httpAdapterHost,
      prismaService,
      redisService,
      cryptoService,
      workspaceState,
      tunnelService,
      { heartbeatIntervalMs: 60_000, maxTunnelsPerWorkspace: 5 },
    );
    gateway.onModuleInit();
  });

  afterEach(async () => {
    await gateway.onApplicationShutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('rejects missing, query-string, or invalid API keys (401), suspended workspaces (402), and session cap overflow (429) with RFC 9457 JSON', async () => {
    // 1. Missing header (even if query string carries api_key!) -> 401
    const missing = await expectUpgradeRejected(`${wsUrl}?api_key=${rawApiKeyA}`);
    expect(missing.statusCode).toBe(401);
    expect(missing.body).toMatchObject({
      status: 401,
      title: 'Unauthorized',
      instance: '/v1/tunnel',
    });

    // 2. Unknown API key -> 401
    const unknown = await expectUpgradeRejected(wsUrl, {
      Authorization: 'Bearer kmq_live_unknown_key_value',
    });
    expect(unknown.statusCode).toBe(401);

    // 3. Suspended workspace -> 402 WORKSPACE_SUSPENDED
    assertNotSuspendedMock.mockRejectedValueOnce(new WorkspaceSuspendedException('Invoice unpaid'));
    const suspended = await expectUpgradeRejected(wsUrl, {
      'X-API-Key': rawApiKeyA,
    });
    expect(suspended.statusCode).toBe(402);
    expect(suspended.body).toMatchObject({
      status: 402,
      code: 'WORKSPACE_SUSPENDED',
      reason: 'Invoice unpaid',
    });

    // 4. Max concurrent tunnels exceeded -> 429
    registerSessionMock.mockResolvedValueOnce({ registered: false, activeCount: 5 });
    const rateLimited = await expectUpgradeRejected(wsUrl, {
      Authorization: `Bearer ${rawApiKeyA}`,
    });
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.body).toMatchObject({
      status: 429,
      title: 'Too Many Requests',
    });
  });

  it('upgrades valid clients, relays signed events, rejects cross-workspace dispatches and spoofed requestIds, and bridges responses', async () => {
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${rawApiKeyA}` },
    });

    const connected = await waitForJsonFrame<TunnelConnectedFrame>(ws);
    expect(connected.type).toBe('connected');
    expect(connected.workspaceId).toBe(workspaceA);
    expect(connected.heartbeatIntervalMs).toBe(60_000);

    const sessionChannel = tunnelSessionChannel(connected.sessionId);
    const replyChannel = `tunnel:worker:${randomUUID()}`;

    // Cross-workspace Pub/Sub envelope MUST NOT be forwarded to Workspace A's socket
    const crossTenantEnvelope: TunnelPubSubRequestEnvelope = {
      requestId: randomUUID(),
      workspaceId: workspaceB,
      replyChannel,
      deliveryId: randomUUID(),
      eventId: randomUUID(),
      eventName: 'secret.event',
      direction: 'OUTBOUND',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      rawBody: '{"tenant":"B"}',
    };
    bus.publish(sessionChannel, JSON.stringify(crossTenantEnvelope));

    // Valid Workspace A event dispatch
    const validRequestId = randomUUID();
    const validDeliveryId = randomUUID();
    const validEventId = randomUUID();
    const validEnvelope: TunnelPubSubRequestEnvelope = {
      requestId: validRequestId,
      workspaceId: workspaceA,
      replyChannel,
      deliveryId: validDeliveryId,
      eventId: validEventId,
      eventName: 'order.created',
      direction: 'OUTBOUND',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kestrelmq-signature': 'v1=1234',
        'x-kestrelmq-event': 'order.created',
      },
      rawBody: '{"orderId":"ord_42"}',
    };

    const eventFramePromise = waitForJsonFrame<TunnelEventFrame>(ws);
    bus.publish(sessionChannel, JSON.stringify(validEnvelope));
    const eventFrame = await eventFramePromise;

    // Confirm the first frame received is Workspace A's event, NOT Workspace B's!
    expect(eventFrame).toEqual({
      type: 'event',
      requestId: validRequestId,
      deliveryId: validDeliveryId,
      eventId: validEventId,
      eventName: 'order.created',
      direction: 'OUTBOUND',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kestrelmq-signature': 'v1=1234',
        'x-kestrelmq-event': 'order.created',
      },
      rawBody: '{"orderId":"ord_42"}',
    });

    // Spoofed requestId & malformed frames are ignored and never published to replyChannel
    ws.send('not-json');
    ws.send(
      JSON.stringify({
        type: 'response',
        requestId: randomUUID(),
        statusCode: 200,
        responseBody: 'spoofed',
        error: null,
        durationMs: 1,
      }),
    );

    // Legitimate response for validRequestId
    const replyReceived = new Promise<TunnelPubSubReplyEnvelope>((resolve) => {
      const workerSub = bus.createSubscriber();
      void workerSub.subscribe(replyChannel);
      workerSub.on('message', (_ch, msg) => {
        resolve(JSON.parse(msg) as TunnelPubSubReplyEnvelope);
      });
    });

    ws.send(
      JSON.stringify({
        type: 'response',
        requestId: validRequestId,
        statusCode: 201,
        responseBody: '{"handled":true}',
        error: null,
        durationMs: 12,
      }),
    );

    const reply = await replyReceived;
    expect(reply).toEqual({
      requestId: validRequestId,
      workspaceId: workspaceA,
      statusCode: 201,
      responseBody: '{"handled":true}',
      error: null,
      durationMs: 12,
    });

    ws.close();
  });

  it('terminates active sessions on heartbeat when API key is revoked (4001), workspace is suspended (4002), or server shuts down (1001)', async () => {
    // 1. Revoked API key -> 4001 close code + unregisterSession
    const ws1 = new WebSocket(wsUrl, { headers: { 'X-API-Key': rawApiKeyA } });
    const connected1 = await waitForJsonFrame<TunnelConnectedFrame>(ws1);

    // Simulate ApiKeysService.revoke purging Redis cache and setting revokedAt in DB
    redisStore.delete(apiKeyCacheKey(keyHashA));
    apiKeyFindUniqueMock.mockResolvedValueOnce({
      id: apiKeyIdA,
      workspaceId: workspaceA,
      revokedAt: new Date(),
    });

    const close1 = new Promise<number>((resolve) => {
      ws1.once('close', (code) => resolve(code));
    });
    await gateway.runHeartbeatTick();
    expect(await close1).toBe(TUNNEL_CLOSE_UNAUTHORIZED);
    expect(unregisterSessionMock).toHaveBeenCalledWith(workspaceA, connected1.sessionId);

    // 2. Restore valid key, connect ws2, suspend workspace -> 4002 close code
    const ws2 = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${rawApiKeyA}` } });
    const connected2 = await waitForJsonFrame<TunnelConnectedFrame>(ws2);

    assertNotSuspendedMock.mockRejectedValueOnce(new WorkspaceSuspendedException('Suspended'));
    const close2 = new Promise<number>((resolve) => {
      ws2.once('close', (code) => resolve(code));
    });
    await gateway.runHeartbeatTick();
    expect(await close2).toBe(TUNNEL_CLOSE_WORKSPACE_SUSPENDED);
    expect(unregisterSessionMock).toHaveBeenCalledWith(workspaceA, connected2.sessionId);

    // 3. Connect ws3, run normal heartbeat (refreshes lease + pings), then graceful shutdown -> 1001
    const ws3 = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${rawApiKeyA}` } });
    const connected3 = await waitForJsonFrame<TunnelConnectedFrame>(ws3);

    const pingReceived = new Promise<void>((resolve) => {
      ws3.once('ping', () => resolve());
    });
    await gateway.runHeartbeatTick();
    await pingReceived;
    expect(refreshSessionMock).toHaveBeenCalledWith(workspaceA, connected3.sessionId);

    const close3 = new Promise<number>((resolve) => {
      ws3.once('close', (code) => resolve(code));
    });
    await gateway.onApplicationShutdown();
    expect(await close3).toBe(TUNNEL_CLOSE_GOING_AWAY);
  });
});

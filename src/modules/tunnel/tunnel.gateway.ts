import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { ProblemDetails } from '../../common/filters/http-exception.filter.js';
import { ApiKeyGuard, apiKeyCacheKey } from '../../common/guards/api-key.guard.js';
import type { AuthenticatedApiKey } from '../../common/interfaces/authenticated-request.interface.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { WorkspaceStateService } from '../../common/workspace/workspace-state.service.js';
import {
  WORKSPACE_SUSPENDED_CODE,
  WorkspaceSuspendedException,
} from '../../common/workspace/workspace-suspended.exception.js';
import {
  MAX_TUNNELS_PER_WORKSPACE,
  TUNNEL_CLOSE_GOING_AWAY,
  TUNNEL_CLOSE_UNAUTHORIZED,
  TUNNEL_CLOSE_WORKSPACE_SUSPENDED,
  TUNNEL_HEARTBEAT_INTERVAL_MS,
  TUNNEL_HTTP_PATH,
  TUNNEL_REQUEST_TIMEOUT_MS,
  TUNNEL_WS_MAX_PAYLOAD_BYTES,
  tunnelSessionChannel,
} from './tunnel.constants.js';
import {
  closeSubscriberSafely,
  TunnelService,
  type TunnelSubscriberClient,
} from './tunnel.service.js';
import {
  type TunnelConnectedFrame,
  type TunnelEventFrame,
  type TunnelPubSubReplyEnvelope,
  tunnelPubSubRequestSchema,
  tunnelResponseFrameSchema,
} from './tunnel.types.js';

export const TUNNEL_GATEWAY_OPTIONS = Symbol('TUNNEL_GATEWAY_OPTIONS');

export interface TunnelGatewayOptions {
  readonly heartbeatIntervalMs?: number;
  readonly maxTunnelsPerWorkspace?: number;
  readonly inFlightTtlMs?: number;
}

interface InFlightRequestRecord {
  readonly replyChannel: string;
  readonly timer: NodeJS.Timeout;
}

interface ActiveTunnelSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly apiKeyId: string;
  readonly keyHash: string;
  readonly channel: string;
  readonly ws: WebSocket;
  readonly subscriber: TunnelSubscriberClient;
  readonly inFlightRequests: Map<string, InFlightRequestRecord>;
  alive: boolean;
  closed: boolean;
}

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;
const PROBLEM_TYPE_BASE_URI = 'https://errors.kestrelmq.dev';
const DEFAULT_IN_FLIGHT_TTL_MS = TUNNEL_REQUEST_TIMEOUT_MS + 5_000;

const UPGRADE_PROBLEM_DESCRIPTORS: Readonly<
  Record<number, { readonly statusText: string; readonly slug: string; readonly title: string }>
> = {
  [HttpStatus.UNAUTHORIZED]: {
    statusText: 'Unauthorized',
    slug: 'unauthorized',
    title: 'Unauthorized',
  },
  [HttpStatus.PAYMENT_REQUIRED]: {
    statusText: 'Payment Required',
    slug: 'payment-required',
    title: 'Payment Required',
  },
  [HttpStatus.TOO_MANY_REQUESTS]: {
    statusText: 'Too Many Requests',
    slug: 'too-many-requests',
    title: 'Too Many Requests',
  },
  [HttpStatus.SERVICE_UNAVAILABLE]: {
    statusText: 'Service Unavailable',
    slug: 'service-unavailable',
    title: 'Service Unavailable',
  },
  [HttpStatus.INTERNAL_SERVER_ERROR]: {
    statusText: 'Internal Server Error',
    slug: 'internal-server-error',
    title: 'Internal Server Error',
  },
};

function parseCachedApiKey(raw: string): AuthenticatedApiKey | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>)['id'] === 'string' &&
      typeof (parsed as Record<string, unknown>)['workspaceId'] === 'string'
    ) {
      return {
        id: (parsed as Record<string, string>)['id'],
        workspaceId: (parsed as Record<string, string>)['workspaceId'],
      };
    }
    return null;
  } catch {
    return null;
  }
}

function extractRawApiKey(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    const match = BEARER_PATTERN.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1];
    }
  }

  const headerKey = req.headers['x-api-key'];
  const candidate = Array.isArray(headerKey) ? headerKey[0] : headerKey;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }

  return undefined;
}

function writeProblemUpgradeRejection(
  socket: Duplex,
  status: number,
  detail: string,
  extra?: {
    readonly code?: string;
    readonly reason?: string | null;
  },
): void {
  const descriptor =
    UPGRADE_PROBLEM_DESCRIPTORS[status] ??
    UPGRADE_PROBLEM_DESCRIPTORS[HttpStatus.INTERNAL_SERVER_ERROR]!;
  const problem: ProblemDetails = {
    type: `${PROBLEM_TYPE_BASE_URI}/${descriptor.slug}`,
    title: descriptor.title,
    status,
    detail,
    instance: TUNNEL_HTTP_PATH,
    timestamp: new Date().toISOString(),
    ...(extra?.code !== undefined ? { code: extra.code, message: detail } : {}),
    ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
  };

  const body = JSON.stringify(problem);
  const byteLength = Buffer.byteLength(body, 'utf8');
  const rawResponse = [
    `HTTP/1.1 ${status} ${descriptor.statusText}`,
    'Content-Type: application/problem+json; charset=utf-8',
    `Content-Length: ${byteLength}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');

  try {
    socket.write(rawResponse, () => {
      socket.destroy();
    });
  } catch {
    socket.destroy();
  }
}

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data).toString('utf8');
}

@Injectable()
export class TunnelGateway implements OnModuleInit, OnApplicationShutdown {
  readonly #logger = new Logger(TunnelGateway.name);
  readonly #httpAdapterHost: HttpAdapterHost;
  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;
  readonly #cryptoService: CryptoService;
  readonly #workspaceState: WorkspaceStateService;
  readonly #tunnelService: TunnelService;
  readonly #heartbeatIntervalMs: number;
  readonly #maxTunnelsPerWorkspace: number;
  readonly #inFlightTtlMs: number;
  readonly #wss: WebSocketServer;
  readonly #sessions = new Map<string, ActiveTunnelSession>();

  #httpServer: Server | null = null;
  #upgradeListener: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | null = null;
  #heartbeatTimer: NodeJS.Timeout | null = null;
  #shuttingDown = false;

  constructor(
    httpAdapterHost: HttpAdapterHost,
    prismaService: PrismaService,
    redisService: RedisService,
    cryptoService: CryptoService,
    workspaceState: WorkspaceStateService,
    tunnelService: TunnelService,
    @Optional() @Inject(TUNNEL_GATEWAY_OPTIONS) options?: TunnelGatewayOptions,
  ) {
    this.#httpAdapterHost = httpAdapterHost;
    this.#prismaService = prismaService;
    this.#redisService = redisService;
    this.#cryptoService = cryptoService;
    this.#workspaceState = workspaceState;
    this.#tunnelService = tunnelService;
    this.#heartbeatIntervalMs = options?.heartbeatIntervalMs ?? TUNNEL_HEARTBEAT_INTERVAL_MS;
    this.#maxTunnelsPerWorkspace = options?.maxTunnelsPerWorkspace ?? MAX_TUNNELS_PER_WORKSPACE;
    this.#inFlightTtlMs = options?.inFlightTtlMs ?? DEFAULT_IN_FLIGHT_TTL_MS;
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: TUNNEL_WS_MAX_PAYLOAD_BYTES,
    });
  }

  onModuleInit(): void {
    const adapter = this.#httpAdapterHost.httpAdapter;
    if (!adapter) {
      return;
    }
    const server = adapter.getHttpServer() as Server | undefined;
    if (!server) {
      return;
    }

    this.#httpServer = server;
    this.#upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      void this.handleUpgrade(req, socket, head);
    };
    server.on('upgrade', this.#upgradeListener);

    this.#heartbeatTimer = setInterval(() => {
      void this.runHeartbeatTick();
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return;
    }

    if (pathname !== TUNNEL_HTTP_PATH) {
      return;
    }

    if (this.#shuttingDown) {
      writeProblemUpgradeRejection(
        socket,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Tunnel gateway is shutting down',
      );
      return;
    }

    const rawKey = extractRawApiKey(req);
    if (
      !rawKey ||
      !rawKey.startsWith(ApiKeyGuard.API_KEY_PREFIX) ||
      rawKey.length <= ApiKeyGuard.API_KEY_PREFIX.length
    ) {
      writeProblemUpgradeRejection(socket, HttpStatus.UNAUTHORIZED, 'Missing or invalid API key');
      return;
    }

    try {
      const keyHash = this.#cryptoService.hashSha256(rawKey);
      const auth = await this.#authenticateApiKey(keyHash);
      if (!auth) {
        writeProblemUpgradeRejection(socket, HttpStatus.UNAUTHORIZED, 'Invalid or revoked API key');
        return;
      }

      try {
        await this.#workspaceState.assertNotSuspended(auth.workspaceId);
      } catch (error: unknown) {
        if (error instanceof WorkspaceSuspendedException) {
          writeProblemUpgradeRejection(socket, HttpStatus.PAYMENT_REQUIRED, error.message, {
            code: WORKSPACE_SUSPENDED_CODE,
            reason: error.reason,
          });
          return;
        }
        throw error;
      }

      const sessionId = randomUUID();
      const registration = await this.#tunnelService.registerSession(
        auth.workspaceId,
        sessionId,
        Date.now(),
        this.#maxTunnelsPerWorkspace,
      );

      if (!registration.registered) {
        writeProblemUpgradeRejection(
          socket,
          HttpStatus.TOO_MANY_REQUESTS,
          `Maximum concurrent tunnel sessions (${this.#maxTunnelsPerWorkspace}) reached for this workspace`,
        );
        return;
      }

      const channel = tunnelSessionChannel(sessionId);
      const subscriber = this.#tunnelService.createSubscriberClient();
      subscriber.on('error', (err) => {
        this.#logger.warn(`Tunnel session subscriber error (${sessionId}): ${err.message}`);
      });

      try {
        if (subscriber.status === 'wait') {
          await subscriber.connect();
        }
        await subscriber.subscribe(channel);
      } catch (error: unknown) {
        await this.#tunnelService.unregisterSession(auth.workspaceId, sessionId);
        await closeSubscriberSafely(subscriber);
        throw error;
      }

      if (socket.destroyed || this.#shuttingDown) {
        await this.#tunnelService.unregisterSession(auth.workspaceId, sessionId);
        await closeSubscriberSafely(subscriber, channel);
        socket.destroy();
        return;
      }

      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        const session: ActiveTunnelSession = {
          sessionId,
          workspaceId: auth.workspaceId,
          apiKeyId: auth.id,
          keyHash,
          channel,
          ws,
          subscriber,
          inFlightRequests: new Map<string, InFlightRequestRecord>(),
          alive: true,
          closed: false,
        };

        this.#sessions.set(sessionId, session);
        this.#attachSessionHandlers(session);

        const connectedFrame: TunnelConnectedFrame = {
          type: 'connected',
          sessionId,
          workspaceId: auth.workspaceId,
          heartbeatIntervalMs: this.#heartbeatIntervalMs,
        };
        ws.send(JSON.stringify(connectedFrame));
      });
    } catch (error: unknown) {
      this.#logger.error(
        `Failed to upgrade tunnel WebSocket connection: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      if (!socket.destroyed) {
        writeProblemUpgradeRejection(
          socket,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'An unexpected internal server error occurred',
        );
      }
    }
  }

  async runHeartbeatTick(): Promise<void> {
    if (this.#shuttingDown) {
      return;
    }

    const activeSessions = [...this.#sessions.values()];
    for (const session of activeSessions) {
      if (session.closed) {
        continue;
      }

      if (!session.alive) {
        session.ws.terminate();
        await this.#cleanupSession(session);
        continue;
      }

      try {
        const keyValid = await this.#isApiKeyStillValid(session.keyHash);
        if (!keyValid) {
          await this.#closeSessionWithCode(
            session,
            TUNNEL_CLOSE_UNAUTHORIZED,
            'API key revoked or deleted',
          );
          continue;
        }

        try {
          await this.#workspaceState.assertNotSuspended(session.workspaceId);
        } catch (error: unknown) {
          if (error instanceof WorkspaceSuspendedException) {
            await this.#closeSessionWithCode(
              session,
              TUNNEL_CLOSE_WORKSPACE_SUSPENDED,
              'Workspace suspended',
            );
            continue;
          }
          throw error;
        }

        await this.#tunnelService.refreshSession(session.workspaceId, session.sessionId);
        session.alive = false;
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.ping();
        }
      } catch (error: unknown) {
        this.#logger.warn(
          `Tunnel heartbeat check failed for session ${session.sessionId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.#shuttingDown = true;

    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }

    if (this.#httpServer && this.#upgradeListener) {
      this.#httpServer.off('upgrade', this.#upgradeListener);
      this.#upgradeListener = null;
      this.#httpServer = null;
    }

    const activeSessions = [...this.#sessions.values()];
    await Promise.all(
      activeSessions.map((session) =>
        this.#closeSessionWithCode(session, TUNNEL_CLOSE_GOING_AWAY, 'Server shutting down'),
      ),
    );

    await new Promise<void>((resolve) => {
      this.#wss.close(() => resolve());
    });
  }

  #attachSessionHandlers(session: ActiveTunnelSession): void {
    session.subscriber.on('message', (channel, rawMessage) => {
      if (channel !== session.channel || session.closed) {
        return;
      }
      this.#handlePubSubDispatch(session, rawMessage);
    });

    session.ws.on('pong', () => {
      session.alive = true;
    });

    session.ws.on('ping', () => {
      session.alive = true;
    });

    session.ws.on('message', (data, isBinary) => {
      session.alive = true;
      if (isBinary) {
        this.#logger.warn(`Ignoring unexpected binary frame on tunnel session ${session.sessionId}`);
        return;
      }
      void this.#handleClientMessage(session, rawDataToUtf8(data));
    });

    session.ws.on('error', (error) => {
      this.#logger.warn(`Tunnel WebSocket error (${session.sessionId}): ${error.message}`);
    });

    session.ws.on('close', () => {
      void this.#cleanupSession(session);
    });
  }

  #handlePubSubDispatch(session: ActiveTunnelSession, rawMessage: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawMessage);
    } catch {
      this.#logger.warn(`Ignoring malformed JSON on tunnel channel ${session.channel}`);
      return;
    }

    const parsed = tunnelPubSubRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.#logger.warn(`Ignoring invalid tunnel dispatch envelope on ${session.channel}`);
      return;
    }

    const envelope = parsed.data;
    if (envelope.workspaceId !== session.workspaceId) {
      this.#logger.warn(
        `Blocked cross-workspace tunnel dispatch (${envelope.workspaceId} != ${session.workspaceId})`,
      );
      return;
    }

    if (session.ws.readyState !== WebSocket.OPEN) {
      void this.#publishDisconnectReply(
        envelope.replyChannel,
        envelope.requestId,
        session.workspaceId,
      );
      return;
    }

    const cleanupTimer = setTimeout(() => {
      session.inFlightRequests.delete(envelope.requestId);
    }, this.#inFlightTtlMs);
    cleanupTimer.unref?.();

    session.inFlightRequests.set(envelope.requestId, {
      replyChannel: envelope.replyChannel,
      timer: cleanupTimer,
    });

    const eventFrame: TunnelEventFrame = {
      type: 'event',
      requestId: envelope.requestId,
      deliveryId: envelope.deliveryId,
      eventId: envelope.eventId,
      eventName: envelope.eventName,
      direction: envelope.direction,
      method: envelope.method,
      headers: envelope.headers,
      rawBody: envelope.rawBody,
    };

    session.ws.send(JSON.stringify(eventFrame), (err) => {
      if (err) {
        const pending = session.inFlightRequests.get(envelope.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          session.inFlightRequests.delete(envelope.requestId);
        }
        void this.#publishDisconnectReply(
          envelope.replyChannel,
          envelope.requestId,
          session.workspaceId,
        );
      }
    });
  }

  async #handleClientMessage(session: ActiveTunnelSession, rawText: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      this.#logger.warn(`Ignoring invalid JSON frame from tunnel session ${session.sessionId}`);
      return;
    }

    const parsed = tunnelResponseFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.#logger.warn(`Ignoring invalid tunnel client frame on session ${session.sessionId}`);
      return;
    }

    const responseFrame = parsed.data;
    const inFlight = session.inFlightRequests.get(responseFrame.requestId);
    if (!inFlight) {
      this.#logger.warn(
        `Ignoring unknown or expired tunnel requestId=${responseFrame.requestId} on session ${session.sessionId}`,
      );
      return;
    }

    clearTimeout(inFlight.timer);
    session.inFlightRequests.delete(responseFrame.requestId);

    const replyEnvelope: TunnelPubSubReplyEnvelope = {
      requestId: responseFrame.requestId,
      workspaceId: session.workspaceId,
      statusCode: responseFrame.statusCode,
      responseBody: responseFrame.responseBody,
      error: responseFrame.error,
      durationMs: responseFrame.durationMs,
    };

    try {
      await this.#redisService
        .getClient()
        .publish(inFlight.replyChannel, JSON.stringify(replyEnvelope));
    } catch (error: unknown) {
      this.#logger.warn(
        `Failed to publish tunnel reply for requestId=${responseFrame.requestId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async #closeSessionWithCode(
    session: ActiveTunnelSession,
    code: number,
    reason: string,
  ): Promise<void> {
    if (
      session.ws.readyState === WebSocket.OPEN ||
      session.ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        session.ws.close(code, reason);
      } catch {
        session.ws.terminate();
      }
    }
    await this.#cleanupSession(session);
  }

  async #cleanupSession(session: ActiveTunnelSession): Promise<void> {
    if (session.closed) {
      return;
    }
    session.closed = true;
    this.#sessions.delete(session.sessionId);

    const abandonedRequests = [...session.inFlightRequests.entries()];
    session.inFlightRequests.clear();

    for (const [requestId, record] of abandonedRequests) {
      clearTimeout(record.timer);
      await this.#publishDisconnectReply(record.replyChannel, requestId, session.workspaceId);
    }

    try {
      await this.#tunnelService.unregisterSession(session.workspaceId, session.sessionId);
    } catch (error: unknown) {
      this.#logger.warn(
        `Failed to unregister tunnel session ${session.sessionId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }

    await closeSubscriberSafely(session.subscriber, session.channel);
  }

  async #publishDisconnectReply(
    replyChannel: string,
    requestId: string,
    workspaceId: string,
  ): Promise<void> {
    const reply: TunnelPubSubReplyEnvelope = {
      requestId,
      workspaceId,
      statusCode: null,
      responseBody: null,
      error: 'Tunnel client disconnected before completing request',
      durationMs: 0,
    };
    try {
      await this.#redisService.getClient().publish(replyChannel, JSON.stringify(reply));
    } catch {
      // Best-effort wakeup; worker still has its 10s request timeout safety net.
    }
  }

  async #authenticateApiKey(keyHash: string): Promise<AuthenticatedApiKey | null> {
    const cacheKey = apiKeyCacheKey(keyHash);
    const cachedRaw = await this.#redisService.get(cacheKey);
    if (cachedRaw !== null) {
      const cached = parseCachedApiKey(cachedRaw);
      if (cached !== null) {
        return cached;
      }
    }

    const record = await this.#prismaService.apiKey.findUnique({
      where: { keyHash },
      select: {
        id: true,
        workspaceId: true,
        revokedAt: true,
      },
    });

    if (!record || record.revokedAt !== null) {
      return null;
    }

    const metadata: AuthenticatedApiKey = {
      id: record.id,
      workspaceId: record.workspaceId,
    };

    await Promise.all([
      this.#redisService.setEx(cacheKey, ApiKeyGuard.CACHE_TTL_SEC, JSON.stringify(metadata)),
      this.#prismaService.apiKey.update({
        where: { id: record.id },
        data: { lastUsedAt: new Date() },
      }),
    ]);

    return metadata;
  }

  async #isApiKeyStillValid(keyHash: string): Promise<boolean> {
    const cacheKey = apiKeyCacheKey(keyHash);
    const cachedRaw = await this.#redisService.get(cacheKey);
    if (cachedRaw !== null) {
      const cached = parseCachedApiKey(cachedRaw);
      if (cached !== null) {
        return true;
      }
    }

    const record = await this.#prismaService.apiKey.findUnique({
      where: { keyHash },
      select: {
        id: true,
        workspaceId: true,
        revokedAt: true,
      },
    });

    if (!record || record.revokedAt !== null) {
      return false;
    }

    const metadata: AuthenticatedApiKey = {
      id: record.id,
      workspaceId: record.workspaceId,
    };
    await this.#redisService.setEx(cacheKey, ApiKeyGuard.CACHE_TTL_SEC, JSON.stringify(metadata));
    return true;
  }
}

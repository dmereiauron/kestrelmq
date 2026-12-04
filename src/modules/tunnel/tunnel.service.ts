import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RedisService } from '../../common/redis/redis.service.js';
import { IntegrationProvider } from '../../generated/prisma/enums.js';
import { ProviderDeliveryError } from '../providers/errors/provider-delivery.error.js';
import {
  MAX_TUNNELS_PER_WORKSPACE,
  TUNNEL_REQUEST_TIMEOUT_MS,
  TUNNEL_SESSION_LEASE_MS,
  TUNNEL_SESSIONS_KEY_TTL_MS,
  tunnelSessionChannel,
  tunnelSessionsKey,
  tunnelWorkerReplyChannel,
} from './tunnel.constants.js';
import {
  type TunnelEventDirection,
  type TunnelPubSubReplyEnvelope,
  tunnelPubSubReplySchema,
  type TunnelPubSubRequestEnvelope,
} from './tunnel.types.js';

export const TUNNEL_SUBSCRIBER_FACTORY = Symbol('TUNNEL_SUBSCRIBER_FACTORY');

export interface TunnelSubscriberClient {
  readonly status: string;
  connect(): Promise<unknown>;
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
  on(event: 'message', listener: (channel: string, message: string) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
}

export type TunnelSubscriberFactory = () => TunnelSubscriberClient;

export interface RegisterTunnelSessionResult {
  readonly registered: boolean;
  readonly activeCount: number;
}

export interface TunnelDispatchInput {
  readonly workspaceId: string;
  readonly deliveryId: string;
  readonly eventId: string;
  readonly eventName: string;
  readonly direction: TunnelEventDirection;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly timeoutMs?: number;
}

export interface TunnelDispatchResult {
  readonly statusCode: number;
  readonly responseBody: string;
  readonly durationMs: number;
}

interface PendingTunnelRequest {
  readonly workspaceId: string;
  readonly startedAt: number;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (reply: TunnelPubSubReplyEnvelope) => void;
  readonly reject: (error: Error) => void;
}

const REGISTER_TUNNEL_SESSION_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local keyTtlMs = tonumber(ARGV[3])
local maxSessions = tonumber(ARGV[4])
local sessionId = ARGV[5]

redis.call("ZREMRANGEBYSCORE", key, "-inf", nowMs)
local existingScore = redis.call("ZSCORE", key, sessionId)
local currentCount = redis.call("ZCARD", key)

if existingScore == false and currentCount >= maxSessions then
  return { 0, currentCount }
end

redis.call("ZADD", key, nowMs + leaseMs, sessionId)
redis.call("PEXPIRE", key, keyTtlMs)
return { 1, redis.call("ZCARD", key) }
`;

const REFRESH_TUNNEL_SESSION_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local keyTtlMs = tonumber(ARGV[3])
local sessionId = ARGV[4]

redis.call("ZREMRANGEBYSCORE", key, "-inf", nowMs)
redis.call("ZADD", key, nowMs + leaseMs, sessionId)
redis.call("PEXPIRE", key, keyTtlMs)
return 1
`;

const UNREGISTER_TUNNEL_SESSION_LUA = `
local key = KEYS[1]
local sessionId = ARGV[1]

local removed = redis.call("ZREM", key, sessionId)
if redis.call("ZCARD", key) == 0 then
  redis.call("DEL", key)
end
return removed
`;

const LIST_LIVE_TUNNEL_SESSIONS_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])

redis.call("ZREMRANGEBYSCORE", key, "-inf", nowMs)
local sessions = redis.call("ZREVRANGE", key, 0, -1)
if #sessions == 0 then
  redis.call("DEL", key)
end
return sessions
`;

function isRetryableTunnelStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

@Injectable()
export class TunnelService implements OnApplicationShutdown {
  readonly #logger = new Logger(TunnelService.name);
  readonly #redisService: RedisService;
  readonly #subscriberFactory: TunnelSubscriberFactory;
  readonly #workerInstanceId = randomUUID();
  readonly #replyChannel: string;
  readonly #pendingRequests = new Map<string, PendingTunnelRequest>();

  #replySubscriber: TunnelSubscriberClient | null = null;
  #subscriberInitPromise: Promise<void> | null = null;
  #shuttingDown = false;

  constructor(
    redisService: RedisService,
    @Optional() @Inject(TUNNEL_SUBSCRIBER_FACTORY) subscriberFactory?: TunnelSubscriberFactory,
  ) {
    this.#redisService = redisService;
    this.#replyChannel = tunnelWorkerReplyChannel(this.#workerInstanceId);
    this.#subscriberFactory =
      subscriberFactory ??
      ((): Redis =>
        this.#redisService.getClient().duplicate({
          lazyConnect: true,
          maxRetriesPerRequest: null,
        }));
  }

  get workerInstanceId(): string {
    return this.#workerInstanceId;
  }

  get replyChannel(): string {
    return this.#replyChannel;
  }

  createSubscriberClient(): TunnelSubscriberClient {
    return this.#subscriberFactory();
  }

  async registerSession(
    workspaceId: string,
    sessionId: string,
    nowMs: number = Date.now(),
    maxSessions: number = MAX_TUNNELS_PER_WORKSPACE,
  ): Promise<RegisterTunnelSessionResult> {
    const raw = await this.#redisService.eval(
      REGISTER_TUNNEL_SESSION_LUA,
      [tunnelSessionsKey(workspaceId)],
      [nowMs, TUNNEL_SESSION_LEASE_MS, TUNNEL_SESSIONS_KEY_TTL_MS, maxSessions, sessionId],
    );

    if (Array.isArray(raw) && raw.length >= 2) {
      return {
        registered: Number(raw[0]) === 1,
        activeCount: Number(raw[1]),
      };
    }

    throw new Error('Unexpected response from Redis tunnel session registration script');
  }

  async refreshSession(
    workspaceId: string,
    sessionId: string,
    nowMs: number = Date.now(),
  ): Promise<void> {
    await this.#redisService.eval(
      REFRESH_TUNNEL_SESSION_LUA,
      [tunnelSessionsKey(workspaceId)],
      [nowMs, TUNNEL_SESSION_LEASE_MS, TUNNEL_SESSIONS_KEY_TTL_MS, sessionId],
    );
  }

  async unregisterSession(workspaceId: string, sessionId: string): Promise<boolean> {
    const removed = await this.#redisService.eval(
      UNREGISTER_TUNNEL_SESSION_LUA,
      [tunnelSessionsKey(workspaceId)],
      [sessionId],
    );
    return Number(removed) > 0;
  }

  async hasActiveSession(workspaceId: string, nowMs: number = Date.now()): Promise<boolean> {
    const count = await this.#redisService
      .getClient()
      .zcount(tunnelSessionsKey(workspaceId), `(${nowMs}`, '+inf');
    return count > 0;
  }

  async listLiveSessions(workspaceId: string, nowMs: number = Date.now()): Promise<string[]> {
    const raw = await this.#redisService.eval(
      LIST_LIVE_TUNNEL_SESSIONS_LUA,
      [tunnelSessionsKey(workspaceId)],
      [nowMs],
    );
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }

  async dispatch(input: TunnelDispatchInput): Promise<TunnelDispatchResult> {
    const startedAt = performance.now();
    if (this.#shuttingDown) {
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: 'Local tunnel dispatcher is shutting down',
        retryable: true,
        statusCode: null,
        responseBody: null,
        durationMs: 0,
      });
    }

    const candidates = await this.listLiveSessions(input.workspaceId);
    if (candidates.length === 0) {
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: 'No active local tunnel session connected for workspace',
        retryable: true,
        statusCode: null,
        responseBody: null,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }

    await this.#ensureReplySubscriber();

    const requestId = randomUUID();
    const timeoutMs = input.timeoutMs ?? TUNNEL_REQUEST_TIMEOUT_MS;
    const envelope: TunnelPubSubRequestEnvelope = {
      requestId,
      workspaceId: input.workspaceId,
      replyChannel: this.#replyChannel,
      deliveryId: input.deliveryId,
      eventId: input.eventId,
      eventName: input.eventName,
      direction: input.direction,
      method: 'POST',
      headers: input.headers,
      rawBody: input.rawBody,
    };
    const serialized = JSON.stringify(envelope);

    const replyPromise = new Promise<TunnelPubSubReplyEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(requestId);
        reject(
          new ProviderDeliveryError({
            provider: IntegrationProvider.CUSTOM_WEBHOOK,
            message: `Local tunnel request timed out after ${timeoutMs}ms`,
            retryable: true,
            statusCode: null,
            responseBody: null,
            durationMs: Math.round(performance.now() - startedAt),
          }),
        );
      }, timeoutMs);

      this.#pendingRequests.set(requestId, {
        workspaceId: input.workspaceId,
        startedAt,
        timer,
        resolve,
        reject,
      });
    });

    let deliveredToGateway = false;
    try {
      for (const sessionId of candidates) {
        const subscribers = await this.#redisService
          .getClient()
          .publish(tunnelSessionChannel(sessionId), serialized);
        if (subscribers > 0) {
          deliveredToGateway = true;
          break;
        }
        await this.unregisterSession(input.workspaceId, sessionId);
      }
    } catch (error: unknown) {
      const pending = this.#pendingRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pendingRequests.delete(requestId);
      }
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: `Local tunnel publish failed: ${error instanceof Error ? error.message : 'unknown Redis error'}`,
        retryable: true,
        statusCode: null,
        responseBody: null,
        durationMs: Math.round(performance.now() - startedAt),
        cause: error,
      });
    }

    if (!deliveredToGateway) {
      const pending = this.#pendingRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pendingRequests.delete(requestId);
      }
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: 'No active local tunnel session connected for workspace',
        retryable: true,
        statusCode: null,
        responseBody: null,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }

    const reply = await replyPromise;
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const effectiveDurationMs = reply.durationMs > 0 ? reply.durationMs : elapsedMs;

    if (reply.statusCode === null) {
      const reason =
        reply.error && reply.error.trim().length > 0
          ? `Local tunnel forwarding failed: ${reply.error}`
          : 'Local tunnel target connection failed';
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: reason,
        retryable: true,
        statusCode: null,
        responseBody: reply.responseBody,
        durationMs: effectiveDurationMs,
      });
    }

    if (reply.statusCode < 200 || reply.statusCode > 299) {
      throw new ProviderDeliveryError({
        provider: IntegrationProvider.CUSTOM_WEBHOOK,
        message: `Local tunnel target responded with HTTP ${reply.statusCode}`,
        retryable: isRetryableTunnelStatus(reply.statusCode),
        statusCode: reply.statusCode,
        responseBody: reply.responseBody,
        durationMs: effectiveDurationMs,
      });
    }

    return {
      statusCode: reply.statusCode,
      responseBody: reply.responseBody ?? '',
      durationMs: effectiveDurationMs,
    };
  }

  async onApplicationShutdown(): Promise<void> {
    this.#shuttingDown = true;

    for (const [requestId, pending] of this.#pendingRequests) {
      clearTimeout(pending.timer);
      this.#pendingRequests.delete(requestId);
      pending.reject(
        new ProviderDeliveryError({
          provider: IntegrationProvider.CUSTOM_WEBHOOK,
          message: 'Worker shutting down before local tunnel response arrived',
          retryable: true,
          statusCode: null,
          responseBody: null,
          durationMs: Math.round(performance.now() - pending.startedAt),
        }),
      );
    }

    const subscriber = this.#replySubscriber;
    this.#replySubscriber = null;
    this.#subscriberInitPromise = null;

    if (subscriber) {
      await closeSubscriberSafely(subscriber, this.#replyChannel);
    }
  }

  async #ensureReplySubscriber(): Promise<void> {
    if (this.#replySubscriber !== null) {
      return;
    }
    if (this.#subscriberInitPromise !== null) {
      return this.#subscriberInitPromise;
    }

    this.#subscriberInitPromise = (async () => {
      const sub = this.#subscriberFactory();
      sub.on('error', (err) => {
        this.#logger.warn(`Tunnel worker reply subscriber error: ${err.message}`);
      });
      sub.on('message', (channel, rawMessage) => {
        if (channel !== this.#replyChannel) {
          return;
        }
        this.#handleReplyMessage(rawMessage);
      });

      try {
        if (sub.status === 'wait') {
          await sub.connect();
        }
        await sub.subscribe(this.#replyChannel);
        this.#replySubscriber = sub;
      } catch (error: unknown) {
        this.#subscriberInitPromise = null;
        try {
          sub.disconnect();
        } catch {
          // ignore cleanup failure
        }
        throw error;
      }
    })();

    return this.#subscriberInitPromise;
  }

  #handleReplyMessage(rawMessage: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawMessage);
    } catch {
      this.#logger.warn('Ignoring malformed JSON on tunnel worker reply channel');
      return;
    }

    const parsed = tunnelPubSubReplySchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.#logger.warn('Ignoring invalid tunnel reply envelope on worker reply channel');
      return;
    }

    const reply = parsed.data;
    const pending = this.#pendingRequests.get(reply.requestId);
    if (!pending) {
      return;
    }

    if (pending.workspaceId !== reply.workspaceId) {
      this.#logger.warn(
        `Rejected cross-workspace tunnel reply for requestId=${reply.requestId}`,
      );
      return;
    }

    clearTimeout(pending.timer);
    this.#pendingRequests.delete(reply.requestId);
    pending.resolve(reply);
  }
}

export async function closeSubscriberSafely(
  subscriber: TunnelSubscriberClient,
  channel?: string,
): Promise<void> {
  if (subscriber.status === 'end') {
    return;
  }
  if (subscriber.status === 'wait') {
    subscriber.disconnect();
    return;
  }
  try {
    if (channel !== undefined) {
      await subscriber.unsubscribe(channel);
    }
    await subscriber.quit();
  } catch {
    subscriber.disconnect();
  }
}

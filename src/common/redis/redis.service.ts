import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { EnvConfig } from '../../config/env.validation.js';

export interface SlidingWindowRateLimitResult {
  readonly allowed: boolean;
  readonly currentCount: number;
  readonly retryAfterMs: number;
}

export interface ConcurrencySlotResult {
  readonly acquired: boolean;
  readonly inFlight: number;
  readonly slotToken: string;
}

const COMPARE_AND_DEL_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const ACQUIRE_CONCURRENCY_SLOT_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local maxConcurrency = tonumber(ARGV[3])
local slotToken = ARGV[4]

redis.call("ZREMRANGEBYSCORE", key, "-inf", nowMs)
local currentCount = redis.call("ZCARD", key)

if currentCount >= maxConcurrency then
  return { 0, currentCount }
end

redis.call("ZADD", key, nowMs + ttlMs, slotToken)
redis.call("PEXPIRE", key, ttlMs + 1000)
return { 1, currentCount + 1 }
`;

const RELEASE_CONCURRENCY_SLOT_LUA = `
local key = KEYS[1]
local slotToken = ARGV[1]

redis.call("ZREM", key, slotToken)
if redis.call("ZCARD", key) == 0 then
  redis.call("DEL", key)
end
return 1
`;

const SLIDING_WINDOW_RATE_LIMIT_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxRequests = tonumber(ARGV[3])
local member = ARGV[4]
local minScore = nowMs - windowMs

redis.call("ZREMRANGEBYSCORE", key, "-inf", minScore)
local currentCount = redis.call("ZCARD", key)

if currentCount >= maxRequests then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  local retryAfterMs = windowMs
  if oldest ~= nil and #oldest >= 2 then
    local oldestScore = tonumber(oldest[2])
    if oldestScore ~= nil then
      retryAfterMs = math.max(1, windowMs - (nowMs - oldestScore))
    end
  end
  return { 0, currentCount, retryAfterMs }
end

redis.call("ZADD", key, nowMs, member)
redis.call("PEXPIRE", key, windowMs + 1000)
return { 1, currentCount + 1, 0 }
`;

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  readonly #client: Redis;

  constructor(configService: ConfigService<EnvConfig, true>) {
    const redisUrl = configService.get('REDIS_URL', { infer: true });
    this.#client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });
  }

  getClient(): Redis {
    return this.#client;
  }

  async get(key: string): Promise<string | null> {
    return this.#client.get(key);
  }

  async setEx(key: string, ttlSeconds: number, value: string): Promise<void> {
    await this.#client.set(key, value, 'EX', ttlSeconds);
  }

  async setPx(key: string, ttlMs: number, value: string): Promise<void> {
    await this.#client.set(key, value, 'PX', ttlMs);
  }

  async setNxEx(key: string, ttlSeconds: number, value: string): Promise<boolean> {
    const result = await this.#client.set(key, value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  async compareAndDel(key: string, expectedValue: string): Promise<boolean> {
    const deleted = await this.eval(COMPARE_AND_DEL_LUA, [key], [expectedValue]);
    return Number(deleted) === 1;
  }

  async acquireConcurrencySlot(
    key: string,
    maxConcurrency: number,
    ttlMs = 60_000,
    nowMs: number = Date.now(),
    slotToken: string = randomUUID(),
  ): Promise<ConcurrencySlotResult> {
    const rawResult = await this.eval(
      ACQUIRE_CONCURRENCY_SLOT_LUA,
      [key],
      [nowMs, ttlMs, maxConcurrency, slotToken],
    );

    if (Array.isArray(rawResult) && rawResult.length >= 2) {
      const acquiredFlag = Number(rawResult[0]);
      const inFlight = Number(rawResult[1]);
      return {
        acquired: acquiredFlag === 1,
        inFlight: Number.isFinite(inFlight) ? inFlight : 0,
        slotToken,
      };
    }

    throw new Error('Unexpected response from Redis concurrency semaphore script');
  }

  async releaseConcurrencySlot(key: string, slotToken: string): Promise<void> {
    await this.eval(RELEASE_CONCURRENCY_SLOT_LUA, [key], [slotToken]);
  }

  async checkSlidingWindowRateLimit(
    key: string,
    maxRequests: number,
    windowMs = 1_000,
    nowMs: number = Date.now(),
    memberId: string = `${nowMs}:${randomUUID()}`,
  ): Promise<SlidingWindowRateLimitResult> {
    const rawResult = await this.eval(
      SLIDING_WINDOW_RATE_LIMIT_LUA,
      [key],
      [nowMs, windowMs, maxRequests, memberId],
    );

    if (Array.isArray(rawResult) && rawResult.length >= 3) {
      const allowedFlag = Number(rawResult[0]);
      const currentCount = Number(rawResult[1]);
      const retryAfterMs = Number(rawResult[2]);
      return {
        allowed: allowedFlag === 1,
        currentCount: Number.isFinite(currentCount) ? currentCount : 0,
        retryAfterMs: Number.isFinite(retryAfterMs) ? Math.max(0, Math.ceil(retryAfterMs)) : windowMs,
      };
    }

    throw new Error('Unexpected response from Redis sliding-window rate limiter script');
  }

  /** Atomically increments an integer counter and (re)applies a TTL so abandoned counters expire. */
  async incrWithTtl(key: string, ttlSeconds: number): Promise<number> {
    const [incrResult] = (await this.#client.multi().incr(key).expire(key, ttlSeconds).exec()) ?? [];
    const value = Number(incrResult?.[1]);
    if (!Number.isFinite(value)) {
      throw new Error('Unexpected response from Redis INCR');
    }
    return value;
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }
    return this.#client.del(...keys);
  }

  async eval(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    return this.#client.eval(script, keys.length, ...keys, ...args);
  }

  async ping(): Promise<string> {
    return this.#client.ping();
  }

  async onModuleInit(): Promise<void> {
    if (this.#client.status === 'wait') {
      await this.#client.connect();
    }
  }

  /** Runs after the HTTP server has closed, so in-flight requests keep their connections. */
  async onApplicationShutdown(): Promise<void> {
    const status = this.#client.status;
    if (status === 'end') {
      return;
    }
    if (status === 'wait') {
      this.#client.disconnect();
      return;
    }

    try {
      await this.#client.quit();
    } catch {
      this.#client.disconnect();
    }
  }
}

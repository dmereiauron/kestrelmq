import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { isSensitiveKey, REDACTED_VALUE } from '../../common/utils/mask-sensitive.util.js';
import { resolveActivePreviousSecret } from '../workspaces/utils/previous-signing-secret.util.js';

export const SANDBOX_MODES = ['200', '500', '429', 'timeout'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export interface SandboxConfig {
  readonly mode: SandboxMode;
}

export interface SandboxRecordedRequest {
  readonly id: string;
  readonly receivedAt: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly bodyTruncated: boolean;
  readonly mode: SandboxMode;
  readonly statusCode: number;
  /** `null` when the request carried no KestrelMQ signature headers. */
  readonly signatureValid: boolean | null;
}

export interface SandboxIncomingRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
  /** Raw `?simulate=` query value; takes precedence over the workspace config when provided. */
  readonly simulate?: string | undefined;
  readonly signal?: AbortSignal;
}

export interface SandboxResponsePlan {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

export const SANDBOX_CONFIG_TTL_SEC = 86_400;
export const SANDBOX_MAX_STORED_REQUESTS = 20;
export const SANDBOX_TIMEOUT_DELAY_MS = 12_000;
export const SANDBOX_MAX_BODY_CHARS = 16_384;
export const SANDBOX_MAX_HEADER_CHARS = 2_048;
const SANDBOX_RATE_LIMIT_MAX = 300;
const SANDBOX_RATE_LIMIT_WINDOW_MS = 60_000;
const SANDBOX_MAX_CONCURRENT_DELAYED = 200;

/** Credential-bearing header values are never persisted or echoed (the sink is publicly writable). */
const REDACTED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

const PUSH_AND_TRIM_LUA = `
redis.call('LPUSH', KEYS[1], ARGV[1])
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[2]) - 1)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1
`;

/** Resolves after `ms`, or early (without error) when `signal` aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && (SANDBOX_MODES as readonly string[]).includes(value);
}

@Injectable()
export class SandboxService {
  static readonly CONFIG_KEY_PREFIX = 'sandbox:sink:config:' as const;
  static readonly REQUESTS_KEY_PREFIX = 'sandbox:sink:requests:' as const;
  static readonly RATE_LIMIT_KEY_PREFIX = 'sandbox:sink:rl:' as const;

  readonly #prismaService: PrismaService;
  readonly #redisService: RedisService;
  readonly #cryptoService: CryptoService;
  #delayedInFlight = 0;

  constructor(prismaService: PrismaService, redisService: RedisService, cryptoService: CryptoService) {
    this.#cryptoService = cryptoService;
    this.#prismaService = prismaService;
    this.#redisService = redisService;
  }

  async getConfig(workspaceId: string): Promise<SandboxConfig> {
    const raw = await this.#redisService.get(`${SandboxService.CONFIG_KEY_PREFIX}${workspaceId}`);
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        const mode = (parsed as { mode?: unknown } | null)?.mode;
        if (isSandboxMode(mode)) {
          return { mode };
        }
      } catch {
        // fall through to the default
      }
    }
    return { mode: '200' };
  }

  async updateConfig(workspaceId: string, mode: SandboxMode): Promise<SandboxConfig> {
    await this.#redisService.setEx(
      `${SandboxService.CONFIG_KEY_PREFIX}${workspaceId}`,
      SANDBOX_CONFIG_TTL_SEC,
      JSON.stringify({ mode }),
    );
    return { mode };
  }

  async listRequests(workspaceId: string): Promise<readonly SandboxRecordedRequest[]> {
    const rows = await this.#redisService
      .getClient()
      .lrange(`${SandboxService.REQUESTS_KEY_PREFIX}${workspaceId}`, 0, SANDBOX_MAX_STORED_REQUESTS - 1);
    const requests: SandboxRecordedRequest[] = [];
    for (const row of rows) {
      try {
        requests.push(JSON.parse(row) as SandboxRecordedRequest);
      } catch {
        // skip corrupt entries
      }
    }
    return requests;
  }

  /**
   * Public sink entry point: rate-limits, records the request, then simulates the configured behaviour.
   * Resolves with the response the controller must send (after the artificial delay for `timeout`).
   */
  async receive(workspaceId: string, incoming: SandboxIncomingRequest): Promise<SandboxResponsePlan> {
    const limit = await this.#redisService.checkSlidingWindowRateLimit(
      `${SandboxService.RATE_LIMIT_KEY_PREFIX}${workspaceId}`,
      SANDBOX_RATE_LIMIT_MAX,
      SANDBOX_RATE_LIMIT_WINDOW_MS,
    );
    if (!limit.allowed) {
      throw new HttpException('Sandbox sink rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }

    const workspace = await this.#prismaService.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        webhookSigningSecret: true,
        previousSigningSecretEncrypted: true,
        previousSigningSecretExpiresAt: true,
      },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    let mode: SandboxMode;
    if (incoming.simulate !== undefined && incoming.simulate !== '') {
      if (!isSandboxMode(incoming.simulate)) {
        throw new BadRequestException(`simulate must be one of: ${SANDBOX_MODES.join(', ')}`);
      }
      mode = incoming.simulate;
    } else {
      mode = (await this.getConfig(workspaceId)).mode;
    }
    const planned = this.#planFor(mode);
    const entry = this.#describe(incoming, mode, planned.status, this.#verifySignature(workspace, incoming));
    await this.#record(workspaceId, entry);
    const plan: SandboxResponsePlan = {
      ...planned,
      body: {
        ...planned.body,
        receivedAt: entry.receivedAt,
        method: entry.method,
        headers: entry.headers,
        body: entry.body,
        bodyTruncated: entry.bodyTruncated,
        signatureValid: entry.signatureValid,
      },
    };

    if (mode === 'timeout') {
      if (this.#delayedInFlight >= SANDBOX_MAX_CONCURRENT_DELAYED) {
        throw new ServiceUnavailableException('Too many concurrent sandbox timeout simulations');
      }
      this.#delayedInFlight += 1;
      try {
        // Resolves early when the caller disconnects (the very behaviour being simulated).
        await delay(SANDBOX_TIMEOUT_DELAY_MS, incoming.signal);
      } finally {
        this.#delayedInFlight -= 1;
      }
    }
    return plan;
  }

  #planFor(mode: SandboxMode): SandboxResponsePlan {
    switch (mode) {
      case '500':
        return {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          headers: {},
          body: { received: false, mode, error: 'Simulated sandbox failure' },
        };
      case '429':
        return {
          status: HttpStatus.TOO_MANY_REQUESTS,
          headers: { 'Retry-After': '5' },
          body: { received: false, mode, error: 'Simulated sandbox rate limit' },
        };
      case 'timeout':
      case '200':
        return { status: HttpStatus.OK, headers: {}, body: { received: true, mode } };
    }
  }

  #verifySignature(
    workspace: {
      readonly webhookSigningSecret: string;
      readonly previousSigningSecretEncrypted: string | null;
      readonly previousSigningSecretExpiresAt: Date | null;
    },
    incoming: SandboxIncomingRequest,
  ): boolean | null {
    const signature = incoming.headers['x-kestrelmq-signature'];
    const timestamp = incoming.headers['x-kestrelmq-timestamp'];
    if (typeof signature !== 'string' || typeof timestamp !== 'string') {
      return null;
    }
    let previous: string | undefined;
    try {
      previous = resolveActivePreviousSecret(workspace, (packed) => this.#cryptoService.decrypt(packed));
    } catch {
      previous = undefined;
    }
    return [workspace.webhookSigningSecret, previous].some(
      (secret) =>
        secret !== undefined &&
        this.#cryptoService.verifyWebhookSignature(incoming.body, signature, timestamp, secret),
    );
  }

  #describe(
    incoming: SandboxIncomingRequest,
    mode: SandboxMode,
    statusCode: number,
    signatureValid: boolean | null,
  ): SandboxRecordedRequest {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      const lower = name.toLowerCase();
      if (value === undefined) {
        continue;
      }
      const joined = Array.isArray(value) ? value.join(', ') : value;
      headers[lower] =
        REDACTED_HEADERS.has(lower) || isSensitiveKey(lower)
          ? REDACTED_VALUE
          : joined.slice(0, SANDBOX_MAX_HEADER_CHARS);
    }

    return {
      id: randomUUID(),
      receivedAt: new Date().toISOString(),
      method: incoming.method,
      headers,
      body: incoming.body.slice(0, SANDBOX_MAX_BODY_CHARS),
      bodyTruncated: incoming.body.length > SANDBOX_MAX_BODY_CHARS,
      mode,
      statusCode,
      signatureValid,
    };
  }

  async #record(workspaceId: string, entry: SandboxRecordedRequest): Promise<void> {
    await this.#redisService.eval(
      PUSH_AND_TRIM_LUA,
      [`${SandboxService.REQUESTS_KEY_PREFIX}${workspaceId}`],
      [JSON.stringify(entry), SANDBOX_MAX_STORED_REQUESTS, SANDBOX_CONFIG_TTL_SEC],
    );
  }
}

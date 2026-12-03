import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as dnsPromises, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import type { EnvConfig } from '../../config/env.validation.js';

export type SsrfViolationReason =
  | 'INVALID_URL'
  | 'UNSUPPORTED_PROTOCOL'
  | 'EMBEDDED_CREDENTIALS'
  | 'MISSING_HOSTNAME'
  | 'BLOCKED_ADDRESS'
  | 'CROSS_WORKSPACE_SANDBOX';

/** Raised when a target URL (or any address it resolves to) must never be contacted. */
export class SsrfViolationError extends Error {
  readonly reason: SsrfViolationReason;
  readonly hostname: string | null;
  readonly blockedAddress: string | null;

  constructor(
    reason: SsrfViolationReason,
    message: string,
    details: { readonly hostname?: string | null; readonly blockedAddress?: string | null } = {},
  ) {
    super(message);
    this.name = 'SsrfViolationError';
    this.reason = reason;
    this.hostname = details.hostname ?? null;
    this.blockedAddress = details.blockedAddress ?? null;
  }
}

/** Raised when DNS could not resolve the hostname (transient/unknown host, not a policy violation). */
export class SsrfResolutionError extends Error {
  readonly hostname: string;

  constructor(hostname: string, cause?: unknown) {
    super(`Unable to resolve hostname "${hostname}"`, cause !== undefined ? { cause } : undefined);
    this.name = 'SsrfResolutionError';
    this.hostname = hostname;
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface ValidatedTarget {
  readonly url: URL;
  /** Hostname without IPv6 brackets. */
  readonly hostname: string;
  /** Every address the hostname resolved to; each one passed the block-list. Pin these on the socket. */
  readonly addresses: readonly ResolvedAddress[];
}

export type SsrfLookupFn = (
  hostname: string,
  options: { readonly all: true; readonly verbatim: true },
) => Promise<LookupAddress[]>;

export interface SsrfValidationOptions {
  /** Dev/test bypass (`ALLOW_PRIVATE_WEBHOOK_TARGETS`): skips the address block-list but still pins DNS. */
  readonly allowPrivateTargets?: boolean;
  /** Injectable resolver (defaults to `dns.promises.lookup`). */
  readonly lookup?: SsrfLookupFn;
  /**
   * Origin of this API (`PUBLIC_API_URL`). When set, ONLY `<origin>/v1/sandbox/sink/<workspaceId>[/<mode>]` of the
   * owning workspace skips the address block-list; every other path on that origin stays fully guarded.
   */
  readonly sandboxSinkOrigin?: string;
  /**
   * Origin this process uses to reach the API when `sandboxSinkOrigin` is not routable from it (e.g. a worker
   * container). Applies only to URLs that already qualify for the sandbox exemption.
   */
  readonly sandboxSinkInternalOrigin?: string;
  /** Workspace on whose behalf the target is contacted. Without it no sandbox exemption applies. */
  readonly workspaceId?: string;
}

/** Only an empty query or the sink's own `?simulate=<mode>` override is allowed on the exempt URL. */
const SANDBOX_SINK_QUERY = /^(\?simulate=(200|500|429|timeout))?$/;

const SANDBOX_SINK_PATH =
  /^\/v1\/sandbox\/sink\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/(200|500|429|timeout))?$/i;

/** Matches the way the router does (case-insensitive, extra slashes), to catch other tenants' sinks. */
const SANDBOX_SINK_PREFIX = /^\/+v1\/+sandbox\/+sink\/+([^/]+)/i;

function isOnOrigin(url: URL, origin: string | undefined): boolean {
  if (origin === undefined) {
    return false;
  }
  try {
    return url.origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/** `true` only for the exact sink URL of `workspaceId` on the configured public API origin. */
export function isSandboxSinkUrl(
  url: URL,
  sandboxSinkOrigin: string | undefined,
  workspaceId: string | undefined,
): boolean {
  const match = SANDBOX_SINK_PATH.exec(url.pathname);
  return (
    workspaceId !== undefined &&
    isOnOrigin(url, sandboxSinkOrigin) &&
    SANDBOX_SINK_QUERY.test(url.search) &&
    url.hash === '' &&
    match?.[1]?.toLowerCase() === workspaceId.toLowerCase()
  );
}

function assertNotForeignSandboxSink(url: URL, options: SsrfValidationOptions): void {
  const owner = SANDBOX_SINK_PREFIX.exec(url.pathname)?.[1];
  if (
    owner !== undefined &&
    options.workspaceId !== undefined &&
    isOnOrigin(url, options.sandboxSinkOrigin) &&
    owner.toLowerCase() !== options.workspaceId.toLowerCase()
  ) {
    throw new SsrfViolationError(
      'CROSS_WORKSPACE_SANDBOX',
      'Target is the sandbox sink of another workspace',
      { hostname: url.hostname },
    );
  }
}

interface Ipv4Range {
  readonly base: number;
  readonly prefix: number;
}

function ipv4ToInt(octets: readonly number[]): number {
  return (
    (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>>
    0
  );
}

function parseIpv4(address: string): readonly number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

function range(cidr: string): Ipv4Range {
  const [ip = '', prefix = '32'] = cidr.split('/');
  return { base: ipv4ToInt(parseIpv4(ip) ?? [0, 0, 0, 0]), prefix: Number(prefix) };
}

const BLOCKED_IPV4_RANGES: readonly Ipv4Range[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
].map(range);

function isBlockedIpv4Octets(octets: readonly number[]): boolean {
  const value = ipv4ToInt(octets);
  return BLOCKED_IPV4_RANGES.some(({ base, prefix }) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

function parseIpv6(address: string): Uint8Array | null {
  let text = address;
  const zoneIndex = text.indexOf('%');
  if (zoneIndex !== -1) {
    text = text.slice(0, zoneIndex);
  }

  const lastColon = text.lastIndexOf(':');
  if (lastColon === -1) {
    return null;
  }
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (v4 === null) {
      return null;
    }
    const high = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
    const low = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] !== undefined && halves[0].length > 0 ? halves[0].split(':') : [];
  const rest = halves[1] !== undefined && halves[1].length > 0 ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) {
      return null;
    }
    groups = [...head, ...new Array<string>(missing).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) {
    return null;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i] ?? '';
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return null;
    }
    const value = Number.parseInt(group, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  const at = (index: number): number => bytes[index] ?? 0;
  const leadingZeroBytes = (count: number): boolean => {
    for (let i = 0; i < count; i += 1) {
      if (at(i) !== 0) {
        return false;
      }
    }
    return true;
  };

  // ::/96 covers unspecified (::), loopback (::1) and deprecated IPv4-compatible addresses.
  if (leadingZeroBytes(12)) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96 -> judge the embedded IPv4 address.
  if (leadingZeroBytes(10) && at(10) === 0xff && at(11) === 0xff) {
    return isBlockedIpv4Octets([at(12), at(13), at(14), at(15)]);
  }
  // NAT64 64:ff9b::/96 -> judge the embedded IPv4 address.
  if (
    at(0) === 0x00 &&
    at(1) === 0x64 &&
    at(2) === 0xff &&
    at(3) === 0x9b &&
    bytes.subarray(4, 12).every((b) => b === 0)
  ) {
    return isBlockedIpv4Octets([at(12), at(13), at(14), at(15)]);
  }
  // 6to4 2002::/16 -> judge the embedded IPv4 address.
  if (at(0) === 0x20 && at(1) === 0x02) {
    return isBlockedIpv4Octets([at(2), at(3), at(4), at(5)]);
  }
  // fc00::/7 unique local
  if ((at(0) & 0xfe) === 0xfc) {
    return true;
  }
  // fe80::/10 link-local and deprecated fec0::/10 site-local
  if (at(0) === 0xfe && ((at(1) & 0xc0) === 0x80 || (at(1) & 0xc0) === 0xc0)) {
    return true;
  }
  // ff00::/8 multicast
  return at(0) === 0xff;
}

/** `true` when the literal IP is private/loopback/link-local/multicast/reserved (or unparseable). */
export function isBlockedIpAddress(address: string): boolean {
  const version = isIP(address.includes('%') ? (address.split('%')[0] ?? '') : address);
  if (version === 4) {
    const octets = parseIpv4(address);
    return octets === null ? true : isBlockedIpv4Octets(octets);
  }
  if (version === 6) {
    const bytes = parseIpv6(address);
    return bytes === null ? true : isBlockedIpv6Bytes(bytes);
  }
  return true;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** Synchronous structural checks (scheme, credentials, hostname). Does not touch the network. */
export function parseSafeUrlShape(candidate: string): URL {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new SsrfViolationError('INVALID_URL', 'Target must be a valid absolute URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfViolationError(
      'UNSUPPORTED_PROTOCOL',
      'Target must use the http:// or https:// scheme',
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new SsrfViolationError(
      'EMBEDDED_CREDENTIALS',
      'Target URL must not contain embedded credentials',
    );
  }
  if (url.hostname.length === 0) {
    throw new SsrfViolationError('MISSING_HOSTNAME', 'Target URL must include a hostname');
  }
  return url;
}

const defaultLookup: SsrfLookupFn = (hostname, options) => dnsPromises.lookup(hostname, options);

/**
 * Validates the URL shape, resolves the hostname and rejects the target when ANY resolved address is blocked.
 * The returned addresses must be pinned onto the outbound socket (see `createPinnedLookup`) so the connection
 * cannot be redirected by a second, different DNS answer (DNS rebinding).
 */
export async function resolveAndValidateTarget(
  candidate: string,
  options: SsrfValidationOptions = {},
): Promise<ValidatedTarget> {
  const requested = parseSafeUrlShape(candidate);
  assertNotForeignSandboxSink(requested, options);
  const isOwnSink = isSandboxSinkUrl(requested, options.sandboxSinkOrigin, options.workspaceId);
  const url =
    isOwnSink && options.sandboxSinkInternalOrigin !== undefined
      ? new URL(`${requested.pathname}${requested.search}`, options.sandboxSinkInternalOrigin)
      : requested;
  const hostname = stripIpv6Brackets(url.hostname);
  const allowPrivate = options.allowPrivateTargets === true || isOwnSink;

  let resolved: ResolvedAddress[];
  if (isIP(hostname) !== 0) {
    resolved = [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }];
  } else {
    const lookup = options.lookup ?? defaultLookup;
    let answers: LookupAddress[];
    try {
      answers = await lookup(hostname, { all: true, verbatim: true });
    } catch (error: unknown) {
      throw new SsrfResolutionError(hostname, error);
    }
    resolved = answers.map((answer) => ({
      address: answer.address,
      family: answer.family === 6 ? 6 : 4,
    }));
  }

  if (resolved.length === 0) {
    throw new SsrfResolutionError(hostname);
  }

  if (!allowPrivate) {
    for (const entry of resolved) {
      if (isBlockedIpAddress(entry.address)) {
        throw new SsrfViolationError(
          'BLOCKED_ADDRESS',
          `Target host "${hostname}" resolves to a blocked (private, loopback, link-local or reserved) address`,
          { hostname, blockedAddress: entry.address },
        );
      }
    }
  }

  return { url, hostname, addresses: resolved };
}

/**
 * Builds a socket `lookup` that only ever answers with the pre-validated addresses, so the TCP connection
 * (and TLS SNI / `Host`, which keep using the original hostname) cannot be re-resolved to another IP.
 */
export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return (_hostname: string, options: LookupOptions, callback): void => {
    const family = typeof options.family === 'number' ? options.family : 0;
    const candidates =
      family === 4 || family === 6 ? addresses.filter((entry) => entry.family === family) : addresses;

    if (candidates.length === 0) {
      const error: NodeJS.ErrnoException = new Error('No pinned address for requested family');
      error.code = 'ENOTFOUND';
      callback(error, '', 0);
      return;
    }

    if (options.all === true) {
      callback(
        null,
        candidates.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }

    const first = candidates[0];
    if (first === undefined) {
      callback(new Error('No pinned address available'), '', 0);
      return;
    }
    callback(null, first.address, first.family);
  };
}

/** Config-aware wrapper used by Nest providers (adapter, integrations). */
@Injectable()
export class SsrfGuard {
  readonly #logger = new Logger(SsrfGuard.name);
  readonly #allowPrivateTargets: boolean;
  readonly #sandboxSinkOrigin: string | undefined;
  readonly #sandboxSinkInternalOrigin: string | undefined;

  constructor(configService: ConfigService<EnvConfig, true>) {
    this.#allowPrivateTargets =
      configService.get('ALLOW_PRIVATE_WEBHOOK_TARGETS', { infer: true }) === true;
    const publicApiUrl: unknown = configService.get('PUBLIC_API_URL', { infer: true });
    this.#sandboxSinkOrigin =
      typeof publicApiUrl === 'string' && publicApiUrl.length > 0 ? publicApiUrl : undefined;
    const internalUrl: unknown = configService.get('SANDBOX_INTERNAL_URL', { infer: true });
    this.#sandboxSinkInternalOrigin =
      typeof internalUrl === 'string' && internalUrl.length > 0 ? internalUrl : undefined;
    if (this.#allowPrivateTargets) {
      this.#logger.warn(
        'ALLOW_PRIVATE_WEBHOOK_TARGETS is enabled: SSRF address block-list is bypassed (dev/test only).',
      );
    }
  }

  get allowPrivateTargets(): boolean {
    return this.#allowPrivateTargets;
  }

  resolveAndValidate(candidate: string, workspaceId?: string): Promise<ValidatedTarget> {
    return resolveAndValidateTarget(candidate, {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      allowPrivateTargets: this.#allowPrivateTargets,
      ...(this.#sandboxSinkOrigin !== undefined ? { sandboxSinkOrigin: this.#sandboxSinkOrigin } : {}),
      ...(this.#sandboxSinkInternalOrigin !== undefined
        ? { sandboxSinkInternalOrigin: this.#sandboxSinkInternalOrigin }
        : {}),
    });
  }
}

import { createHash } from 'node:crypto';
import { parseSafeUrlShape } from '../../common/security/ssrf-guard.js';

export const TUNNEL_HTTP_PATH = '/v1/tunnel' as const;
export const TUNNEL_SENTINEL_HOSTNAME = 'tunnel.kestrelmq.local' as const;
export const TUNNEL_DEFAULT_SENTINEL_URL = 'https://tunnel.kestrelmq.local/' as const;

export const MAX_TUNNELS_PER_WORKSPACE = 5 as const;
export const TUNNEL_HEARTBEAT_INTERVAL_MS = 15_000 as const;
export const TUNNEL_SESSION_LEASE_MS = 45_000 as const;
export const TUNNEL_SESSIONS_KEY_TTL_MS = 60_000 as const;
export const TUNNEL_REQUEST_TIMEOUT_MS = 10_000 as const;

export const TUNNEL_WS_MAX_PAYLOAD_BYTES = 1_048_576 as const;
export const TUNNEL_MAX_RESPONSE_BODY_CHARS = 16_384 as const;
export const TUNNEL_MAX_ERROR_CHARS = 1_024 as const;

export const TUNNEL_CLOSE_NORMAL = 1_000 as const;
export const TUNNEL_CLOSE_GOING_AWAY = 1_001 as const;
export const TUNNEL_CLOSE_UNAUTHORIZED = 4_001 as const;
export const TUNNEL_CLOSE_WORKSPACE_SUSPENDED = 4_002 as const;

export function tunnelSessionsKey(workspaceId: string): string {
  return `tunnel:sessions:${workspaceId}`;
}

export function tunnelSessionChannel(sessionId: string): string {
  return `tunnel:session:${sessionId}`;
}

export function tunnelWorkerReplyChannel(workerInstanceId: string): string {
  return `tunnel:worker:${workerInstanceId}`;
}

export function isTunnelSentinelHostname(hostname: string): boolean {
  return hostname.trim().toLowerCase() === TUNNEL_SENTINEL_HOSTNAME;
}

/**
 * Returns `true` only when `candidate` is a structurally valid `http://` or `https://` URL
 * without embedded credentials whose hostname is `tunnel.kestrelmq.local`.
 */
export function isTunnelSentinelUrl(candidate: string): boolean {
  try {
    const parsed = parseSafeUrlShape(candidate.trim());
    return isTunnelSentinelHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Delivery id of the ephemeral catch-all row for `eventId`. Deriving it marks the row without a
 * schema change, so deliveries that merely lost their integration are never sent to a tunnel.
 */
export function tunnelDeliveryId(eventId: string): string {
  const hex = createHash('sha256').update(`tunnel-delivery:${eventId}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

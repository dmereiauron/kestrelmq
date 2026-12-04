import { z } from 'zod';
import {
  TUNNEL_MAX_ERROR_CHARS,
  TUNNEL_MAX_RESPONSE_BODY_CHARS,
} from './tunnel.constants.js';

export type TunnelEventDirection = 'OUTBOUND' | 'INBOUND';

export interface TunnelConnectedFrame {
  readonly type: 'connected';
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly heartbeatIntervalMs: number;
}

export interface TunnelEventFrame {
  readonly type: 'event';
  readonly requestId: string;
  readonly deliveryId: string;
  readonly eventId: string;
  readonly eventName: string;
  readonly direction: TunnelEventDirection;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
}

export const tunnelResponseFrameSchema = z.strictObject({
  type: z.literal('response'),
  requestId: z.uuid(),
  statusCode: z.number().int().min(100).max(599).nullable(),
  responseBody: z.string().max(TUNNEL_MAX_RESPONSE_BODY_CHARS).nullable(),
  error: z.string().max(TUNNEL_MAX_ERROR_CHARS).nullable(),
  durationMs: z.number().int().min(0),
});

export type TunnelResponseFrame = z.infer<typeof tunnelResponseFrameSchema>;

export const tunnelPubSubRequestSchema = z.strictObject({
  requestId: z.uuid(),
  workspaceId: z.uuid(),
  replyChannel: z.string().min(1),
  deliveryId: z.uuid(),
  eventId: z.uuid(),
  eventName: z.string().min(1),
  direction: z.enum(['OUTBOUND', 'INBOUND']),
  method: z.literal('POST'),
  headers: z.record(z.string(), z.string()),
  rawBody: z.string(),
});

export type TunnelPubSubRequestEnvelope = z.infer<typeof tunnelPubSubRequestSchema>;

export const tunnelPubSubReplySchema = z.strictObject({
  requestId: z.uuid(),
  workspaceId: z.uuid(),
  statusCode: z.number().int().min(100).max(599).nullable(),
  responseBody: z.string().max(TUNNEL_MAX_RESPONSE_BODY_CHARS).nullable(),
  error: z.string().max(TUNNEL_MAX_ERROR_CHARS).nullable(),
  durationMs: z.number().int().min(0),
});

export type TunnelPubSubReplyEnvelope = z.infer<typeof tunnelPubSubReplySchema>;

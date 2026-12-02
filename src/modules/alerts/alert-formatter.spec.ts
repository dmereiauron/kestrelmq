import { describe, expect, it } from 'vitest';
import { detectAlertDestination, formatAlertBody } from './alert-formatter.js';
import type { DlqAlertEvent } from './alert.types.js';

const event: DlqAlertEvent = {
  type: 'dlq.threshold',
  workspaceId: 'ws1',
  deliveryId: 'd1',
  eventName: 'order.<created>',
  error: '@everyone a & b',
  timestamp: '2026-12-02T10:00:00.000Z',
};

const format = (url: string) =>
  JSON.parse(formatAlertBody(detectAlertDestination(new URL(url)), event)) as Record<
    string,
    unknown
  >;

describe('alert formatter', () => {
  it.each([
    ['https://discord.com/api/webhooks/1/abc', 'discord'],
    ['https://hooks.slack.com/services/T/B/x', 'slack'],
    ['https://api.telegram.org/bot123:abc/sendMessage?chat_id=1', 'telegram'],
    ['https://hooks.slack.com.evil.example/x', 'generic'],
    ['https://example.com/api/webhooks/1', 'generic'],
  ])('detects %s as %s', (url, expected) => {
    expect(detectAlertDestination(new URL(url))).toBe(expected);
  });

  it('formats Discord with embeds and disables mentions', () => {
    const body = format('https://discord.com/api/webhooks/1/abc');
    expect(body).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(body['content']).toEqual(expect.any(String));
    expect(body['embeds']).toHaveLength(1);
  });

  it('formats Slack with escaped text and blocks', () => {
    const body = format('https://hooks.slack.com/services/T/B/x');
    expect(body['text']).toContain('order.&lt;created&gt;');
    expect(body['blocks']).toHaveLength(2);
  });

  it('formats Telegram as escaped HTML', () => {
    const body = format('https://api.telegram.org/bot1:a/sendMessage?chat_id=1');
    expect(body['parse_mode']).toBe('HTML');
    expect(body['text']).toContain('a &amp; b');
  });

  it('sends the raw event to a generic URL', () => {
    expect(format('https://example.com/hook')).toEqual(event);
  });
});

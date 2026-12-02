import type { AlertEvent } from './alert.types.js';

export type AlertDestination = 'discord' | 'slack' | 'telegram' | 'generic';

const DISCORD_HOSTS: ReadonlySet<string> = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
]);

export function detectAlertDestination(url: URL): AlertDestination {
  const host = url.hostname.toLowerCase();
  if (DISCORD_HOSTS.has(host) && url.pathname.startsWith('/api/webhooks/')) {
    return 'discord';
  }
  if (host === 'hooks.slack.com') {
    return 'slack';
  }
  if (host === 'api.telegram.org' && /^\/bot[^/]+\/sendMessage\/?$/.test(url.pathname)) {
    return 'telegram';
  }
  return 'generic';
}

interface AlertText {
  readonly title: string;
  readonly fields: ReadonlyArray<readonly [label: string, value: string]>;
  readonly color: number;
}

const RED = 0xdc2626;
const AMBER = 0xd97706;
const BLUE = 0x2563eb;

function describeAlert(event: AlertEvent): AlertText {
  if (event.type === 'dlq.threshold') {
    return {
      title: 'KestrelMQ: delivery moved to the dead-letter queue',
      color: RED,
      fields: [
        ['Event', event.eventName],
        ['Delivery', event.deliveryId],
        ['Error', event.error],
        ['Workspace', event.workspaceId],
      ],
    };
  }
  if (event.type === 'alert.test') {
    return {
      title: 'KestrelMQ: test alert',
      color: BLUE,
      fields: [['Workspace', event.workspaceId]],
    };
  }

  const titles = {
    'quota.warning': 'KestrelMQ: 80% of the monthly delivery quota used',
    'quota.exceeded': 'KestrelMQ: monthly delivery quota reached, ingestion is suspended',
    'quota.overage': 'KestrelMQ: included deliveries used up, overage billing applies',
  } as const;
  return {
    title: titles[event.type],
    color: event.type === 'quota.warning' ? AMBER : RED,
    fields: [
      ['Usage', `${event.used} of ${event.limit} deliveries`],
      ['Month', event.periodKey],
      ['Workspace', event.workspaceId],
    ],
  };
}

function escapeMarkup(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Builds the request body each destination expects; unknown hosts receive the raw event JSON. */
export function formatAlertBody(destination: AlertDestination, event: AlertEvent): string {
  if (destination === 'generic') {
    return JSON.stringify(event);
  }

  const { title, fields, color } = describeAlert(event);
  const plain = [title, ...fields.map(([label, value]) => `${label}: ${value}`)].join('\n');

  if (destination === 'discord') {
    return JSON.stringify({
      content: title,
      embeds: [
        {
          title,
          color,
          timestamp: event.timestamp,
          fields: fields.map(([name, value]) => ({ name, value: value.slice(0, 1024) || '-' })),
        },
      ],
      // Event names and error text are user-controlled and must never ping anyone.
      allowed_mentions: { parse: [] },
    });
  }

  if (destination === 'slack') {
    return JSON.stringify({
      text: escapeMarkup(plain),
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${escapeMarkup(title)}*` } },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: fields.map(([label, value]) => `*${label}:* ${escapeMarkup(value)}`).join('\n'),
          },
        },
      ],
    });
  }

  return JSON.stringify({
    text: [
      `<b>${escapeMarkup(title)}</b>`,
      ...fields.map(([label, value]) => `${label}: ${escapeMarkup(value)}`),
    ].join('\n'),
    parse_mode: 'HTML',
  });
}

import { REDACTED_VALUE } from './mask-sensitive.util.js';

export function isDeliverySearchUrl(url: string): boolean {
  if (!/^\/v1\/deliveries\/?(?:\?|$)/.test(url)) return false;
  const parsed = new URL(url, 'http://localhost');
  return [...parsed.searchParams.keys()].some((key) => key === 'q' || key.startsWith('q['));
}

export function redactSearchUrl(url: string): string {
  if (!isDeliverySearchUrl(url)) return url;
  const parsed = new URL(url, 'http://localhost');
  for (const key of [...parsed.searchParams.keys()]) {
    if (key === 'q' || key.startsWith('q[')) parsed.searchParams.delete(key);
  }
  parsed.searchParams.set('q', REDACTED_VALUE);
  return parsed.pathname + parsed.search;
}

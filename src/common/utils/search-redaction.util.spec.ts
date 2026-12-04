import { describe, expect, it } from 'vitest';
import { redactSearchUrl } from './search-redaction.util.js';

describe('redactSearchUrl', () => {
  it('redacts encoded and repeated q values only on the delivery list', () => {
    const url = redactSearchUrl('/v1/deliveries?%71=private&q=another&limit=2');
    expect(url).not.toContain('private');
    expect(url).not.toContain('another');
    expect(new URL(url, 'http://localhost').searchParams.get('limit')).toBe('2');
    expect(redactSearchUrl('/v1/deliveries?limit=2')).toBe('/v1/deliveries?limit=2');
    expect(redactSearchUrl('/v1/deliveries?q[]=private')).not.toContain('private');
    expect(redactSearchUrl('//[')).toBe('//[');
    expect(redactSearchUrl('/other?q=value')).toBe('/other?q=value');
  });
});

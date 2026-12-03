import { describe, expect, it } from 'vitest';
import { resolveRestTriggerSource } from './trigger-source.util.js';

describe('resolveRestTriggerSource', () => {
  const apiKey = { id: 'key-1', workspaceId: 'ws-a' };

  it('attributes API key calls to api and user sessions or the declared dashboard to dashboard', () => {
    expect(resolveRestTriggerSource({ headers: {}, apiKey })).toBe('api');
    expect(resolveRestTriggerSource({ headers: {} })).toBe('dashboard');
    expect(resolveRestTriggerSource({ headers: { 'x-kestrelmq-client': 'dashboard' }, apiKey })).toBe('dashboard');
  });

  it('cannot be spoofed into mcp', () => {
    expect(resolveRestTriggerSource({ headers: { 'x-kestrelmq-client': 'mcp' }, apiKey })).toBe('api');
  });
});

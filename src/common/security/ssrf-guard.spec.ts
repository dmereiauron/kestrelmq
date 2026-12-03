import { ConfigService } from '@nestjs/config';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.validation.js';
import { PinnedHttpClient } from './pinned-http.client.js';
import {
  createPinnedLookup,
  isBlockedIpAddress,
  isSandboxSinkUrl,
  parseSafeUrlShape,
  resolveAndValidateTarget,
  SsrfGuard,
  SsrfResolutionError,
  SsrfViolationError,
  type SsrfLookupFn,
} from './ssrf-guard.js';

const lookupReturning =
  (...addresses: { address: string; family: 4 | 6 }[]): SsrfLookupFn =>
  async () =>
    addresses;

describe('isBlockedIpAddress', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.0.3',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
  ])('blocks IPv4 %s', (address) => {
    expect(isBlockedIpAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '198.17.0.1', '198.20.0.1', '223.255.255.255', '192.0.1.1'])(
    'allows public IPv4 %s',
    (address) => {
      expect(isBlockedIpAddress(address)).toBe(false);
    },
  );

  it.each([
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'febf::1',
    'fe80::1%eth0',
    'ff02::1',
    'ff00::',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '0:0:0:0:0:ffff:192.168.0.1',
    '64:ff9b::169.254.169.254',
    '2002:7f00:0001::1',
    '::127.0.0.1',
  ])('blocks IPv6 %s', (address) => {
    expect(isBlockedIpAddress(address)).toBe(true);
  });

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808'])(
    'allows public IPv6 %s',
    (address) => {
      expect(isBlockedIpAddress(address)).toBe(false);
    },
  );

  it('fails closed on unparseable input', () => {
    expect(isBlockedIpAddress('not-an-ip')).toBe(true);
    expect(isBlockedIpAddress('')).toBe(true);
  });
});

describe('parseSafeUrlShape', () => {
  it.each([
    ['file:///etc/passwd', 'UNSUPPORTED_PROTOCOL'],
    ['ftp://example.com/x', 'UNSUPPORTED_PROTOCOL'],
    ['gopher://example.com/', 'UNSUPPORTED_PROTOCOL'],
    ['https://user:pass@example.com/', 'EMBEDDED_CREDENTIALS'],
    ['https://user@example.com/', 'EMBEDDED_CREDENTIALS'],
    ['not a url', 'INVALID_URL'],
    ['https://', 'INVALID_URL'],
  ])('rejects %s', (candidate, reason) => {
    expect(() => parseSafeUrlShape(candidate)).toThrowError(SsrfViolationError);
    try {
      parseSafeUrlShape(candidate);
    } catch (error: unknown) {
      expect((error as SsrfViolationError).reason).toBe(reason);
    }
  });

  it('accepts http and https URLs', () => {
    expect(parseSafeUrlShape('https://hooks.example.com/a?b=1').hostname).toBe('hooks.example.com');
    expect(parseSafeUrlShape('http://hooks.example.com:8080/').port).toBe('8080');
  });
});

describe('resolveAndValidateTarget', () => {
  it('resolves with { all: true, verbatim: true } and returns the pinned public addresses', async () => {
    const lookup = vi.fn(lookupReturning({ address: '93.184.216.34', family: 4 }));

    const result = await resolveAndValidateTarget('https://hooks.example.com/x', { lookup });

    expect(lookup).toHaveBeenCalledWith('hooks.example.com', { all: true, verbatim: true });
    expect(result.hostname).toBe('hooks.example.com');
    expect(result.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('blocks when ANY resolved address is private (mixed public + metadata answer)', async () => {
    const lookup = lookupReturning(
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    );

    await expect(resolveAndValidateTarget('https://rebind.example.com/', { lookup })).rejects.toMatchObject({
      name: 'SsrfViolationError',
      reason: 'BLOCKED_ADDRESS',
      blockedAddress: '169.254.169.254',
      hostname: 'rebind.example.com',
    });
  });

  it('blocks IPv4-mapped IPv6 answers and IPv6 loopback', async () => {
    await expect(
      resolveAndValidateTarget('https://a.example.com/', {
        lookup: lookupReturning({ address: '::ffff:127.0.0.1', family: 6 }),
      }),
    ).rejects.toBeInstanceOf(SsrfViolationError);
    await expect(
      resolveAndValidateTarget('https://b.example.com/', {
        lookup: lookupReturning({ address: '::1', family: 6 }),
      }),
    ).rejects.toBeInstanceOf(SsrfViolationError);
  });

  it('validates IP-literal hosts without DNS (including bracketed IPv6 and decimal-encoded IPv4)', async () => {
    const lookup = vi.fn(lookupReturning());

    for (const url of [
      'http://127.0.0.1/',
      'http://[::1]:8080/',
      'http://[::ffff:169.254.169.254]/',
      'http://2130706433/',
      'http://0x7f.1/',
      'http://169.254.169.254/latest/meta-data',
    ]) {
      await expect(resolveAndValidateTarget(url, { lookup })).rejects.toBeInstanceOf(SsrfViolationError);
    }
    expect(lookup).not.toHaveBeenCalled();

    const publicLiteral = await resolveAndValidateTarget('https://[2606:4700:4700::1111]/', { lookup });
    expect(publicLiteral.addresses).toEqual([{ address: '2606:4700:4700::1111', family: 6 }]);
  });

  it('blocks localhost via DNS answers and wraps DNS failures as SsrfResolutionError', async () => {
    await expect(
      resolveAndValidateTarget('http://localhost:3000/', {
        lookup: lookupReturning({ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }),
      }),
    ).rejects.toBeInstanceOf(SsrfViolationError);

    await expect(
      resolveAndValidateTarget('https://nx.example.com/', {
        lookup: async () => {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        },
      }),
    ).rejects.toBeInstanceOf(SsrfResolutionError);

    await expect(
      resolveAndValidateTarget('https://empty.example.com/', { lookup: lookupReturning() }),
    ).rejects.toBeInstanceOf(SsrfResolutionError);
  });

  it('dev/test bypass allows private targets but still returns pinned addresses', async () => {
    const result = await resolveAndValidateTarget('http://localhost:4010/hook', {
      allowPrivateTargets: true,
      lookup: lookupReturning({ address: '127.0.0.1', family: 4 }),
    });
    expect(result.addresses).toEqual([{ address: '127.0.0.1', family: 4 }]);

    // Structural checks are never bypassed.
    await expect(
      resolveAndValidateTarget('file:///etc/passwd', { allowPrivateTargets: true }),
    ).rejects.toBeInstanceOf(SsrfViolationError);
  });
});

describe('SsrfGuard (config)', () => {
  const buildGuard = (allow: boolean): SsrfGuard =>
    new SsrfGuard({ get: () => allow } as unknown as ConfigService<EnvConfig, true>);

  it('reads ALLOW_PRIVATE_WEBHOOK_TARGETS; blocks loopback literals by default and allows them when enabled', async () => {
    const strict = buildGuard(false);
    expect(strict.allowPrivateTargets).toBe(false);
    await expect(strict.resolveAndValidate('http://127.0.0.1:9/')).rejects.toBeInstanceOf(SsrfViolationError);

    const relaxed = buildGuard(true);
    expect(relaxed.allowPrivateTargets).toBe(true);
    await expect(relaxed.resolveAndValidate('http://127.0.0.1:9/')).resolves.toMatchObject({
      hostname: '127.0.0.1',
    });
  });
});

describe('createPinnedLookup', () => {
  const pinned = createPinnedLookup([
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1::1', family: 6 },
  ]);

  it('answers every lookup from the pinned set, ignoring the requested hostname', async () => {
    const single = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      pinned('rebound.example.com', {}, (error, address, family) => {
        if (error) reject(error);
        else resolve({ address: address as string, family: family as number });
      });
    });
    expect(single).toEqual({ address: '93.184.216.34', family: 4 });

    const all = await new Promise<unknown>((resolve, reject) => {
      pinned('rebound.example.com', { all: true }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses);
      });
    });
    expect(all).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ]);
  });

  it('honors family filters and errors when none match', async () => {
    const v6 = await new Promise<string>((resolve, reject) => {
      pinned('x', { family: 6 }, (error, address) => (error ? reject(error) : resolve(address as string)));
    });
    expect(v6).toBe('2606:2800:220:1::1');

    const only4 = createPinnedLookup([{ address: '93.184.216.34', family: 4 }]);
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      only4('x', { family: 6 }, (err) => resolve(err));
    });
    expect(error?.code).toBe('ENOTFOUND');
  });
});

describe('PinnedHttpClient', () => {
  it('connects only to the pinned address while preserving the original Host header, and never follows redirects', async () => {
    const seen: { host: string | undefined; url: string | undefined; body: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ host: req.headers.host, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('pong');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const client = new PinnedHttpClient();
      // The hostname does not resolve anywhere: success proves the pinned lookup was used for the socket.
      const target = await resolveAndValidateTarget(`http://pinned.invalid:${port}/hook?x=1`, {
        allowPrivateTargets: true,
        lookup: lookupReturning({ address: '127.0.0.1', family: 4 }),
      });

      const response = await client.post({
        target,
        headers: { 'Content-Type': 'application/json' },
        body: '{"a":1}',
      });
      expect(response).toEqual({ statusCode: 200, body: 'pong' });
      expect(seen[0]).toEqual({ host: `pinned.invalid:${port}`, url: '/hook?x=1', body: '{"a":1}' });

      const redirectTarget = await resolveAndValidateTarget(`http://pinned.invalid:${port}/redirect`, {
        allowPrivateTargets: true,
        lookup: lookupReturning({ address: '127.0.0.1', family: 4 }),
      });
      const redirected = await client.post({ target: redirectTarget, headers: {}, body: '{}' });
      expect(redirected.statusCode).toBe(302);
      expect(seen).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('sandbox sink SSRF exemption', () => {
  const WS = '8d0f6f7e-2b0c-4f6e-9a55-0b6a3f1c2d11';
  const ORIGIN = 'https://api.example.com';
  const loopbackLookup = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
  const guard = (publicApiUrl: string | undefined, allowPrivate = false): SsrfGuard =>
    new SsrfGuard({
      get: (key: string) => (key === 'PUBLIC_API_URL' ? publicApiUrl : allowPrivate),
    } as unknown as ConfigService<EnvConfig, true>);

  it('isSandboxSinkUrl only matches the exact sink path on the configured origin', () => {
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}`), ORIGIN, WS)).toBe(true);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}`), undefined, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`http://api.example.com/v1/sandbox/sink/${WS}`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`https://evil.example.com/v1/sandbox/sink/${WS}`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}/config`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}?simulate=500`), ORIGIN, WS)).toBe(true);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}?simulate=timeout`), ORIGIN, WS)).toBe(true);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}?x=1`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}?simulate=500&x=1`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}?simulate=bogus`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/not-a-uuid`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/sandbox/sink/${WS}/../../admin`), ORIGIN, WS)).toBe(false);
    expect(isSandboxSinkUrl(new URL(`${ORIGIN}/v1/workspaces`), ORIGIN, WS)).toBe(false);
  });

  it('allows the sink even when it resolves to a private address (production, ALLOW_PRIVATE=false) and still pins DNS', async () => {
    const target = await resolveAndValidateTarget(`${ORIGIN}/v1/sandbox/sink/${WS}`, {
      lookup: loopbackLookup,
      sandboxSinkOrigin: ORIGIN,
      workspaceId: WS,
    });
    expect(target.addresses).toEqual([{ address: '10.0.0.5', family: 4 }]);
  });

  it('keeps every other private/loopback/metadata target blocked, including other paths on the API origin', async () => {
    const strict = guard(ORIGIN);
    await expect(strict.resolveAndValidate('http://127.0.0.1/v1/sandbox/sink/' + WS)).rejects.toBeInstanceOf(
      SsrfViolationError,
    );
    await expect(strict.resolveAndValidate('http://169.254.169.254/latest/meta-data')).rejects.toBeInstanceOf(
      SsrfViolationError,
    );
    await expect(
      resolveAndValidateTarget(`${ORIGIN}/v1/workspaces`, { lookup: loopbackLookup, sandboxSinkOrigin: ORIGIN }),
    ).rejects.toBeInstanceOf(SsrfViolationError);
  });

  it('allows a localhost self-host sink URL when PUBLIC_API_URL points at it', async () => {
    const selfHost = guard('http://localhost:3000');
    await expect(
      selfHost.resolveAndValidate(`http://127.0.0.1:3000/v1/sandbox/sink/${WS}`, WS),
    ).rejects.toBeInstanceOf(SsrfViolationError);
    await expect(
      resolveAndValidateTarget(`http://127.0.0.1:3000/v1/sandbox/sink/${WS}`, {
        sandboxSinkOrigin: 'http://127.0.0.1:3000',
        workspaceId: WS,
      }),
    ).resolves.toMatchObject({ hostname: '127.0.0.1' });
  });

  it.each(['', '/500', '/timeout'])('allows the owning workspace sink with mode path "%s"', async (suffix) => {
    await expect(
      resolveAndValidateTarget(`${ORIGIN}/v1/sandbox/sink/${WS}${suffix}`, {
        lookup: loopbackLookup,
        sandboxSinkOrigin: ORIGIN,
        workspaceId: WS,
      }),
    ).resolves.toBeDefined();
  });

  it.each([
    '/v1/sandbox/sink/',
    '/V1/Sandbox/Sink/',
    '//v1/sandbox//sink/',
  ])('rejects another workspace sink (%s), even on a public address or with the dev bypass', async (prefix) => {
    const other = '11111111-2222-4333-8444-555555555555';
    await expect(
      resolveAndValidateTarget(`${ORIGIN}${prefix}${other}`, {
        lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
        allowPrivateTargets: true,
        sandboxSinkOrigin: ORIGIN,
        workspaceId: WS,
      }),
    ).rejects.toMatchObject({ reason: 'CROSS_WORKSPACE_SANDBOX' });
  });

  it('grants no exemption without a workspace scope', async () => {
    await expect(
      resolveAndValidateTarget(`${ORIGIN}/v1/sandbox/sink/${WS}`, {
        lookup: loopbackLookup,
        sandboxSinkOrigin: ORIGIN,
      }),
    ).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
  });
});

describe('sandbox sink internal origin', () => {
  const ORIGIN = 'http://localhost:8080';
  const INTERNAL = 'http://core-api:8080';
  const WS = '6f0c1d4e-5a52-4b6e-9c0e-2f6a1f3c9a10';
  const options = {
    sandboxSinkOrigin: ORIGIN,
    sandboxSinkInternalOrigin: INTERNAL,
    workspaceId: WS,
    lookup: async () => [{ address: '172.18.0.5', family: 4 }],
  };

  it('routes the own sink through the internal origin, keeping path and query', async () => {
    const target = await resolveAndValidateTarget(`${ORIGIN}/v1/sandbox/sink/${WS}?simulate=500`, options);
    expect(target.url.href).toBe(`${INTERNAL}/v1/sandbox/sink/${WS}?simulate=500`);
    expect(target.hostname).toBe('core-api');
  });

  it('keeps every other URL guarded and unchanged', async () => {
    await expect(resolveAndValidateTarget(`${ORIGIN}/v1/workspaces`, options)).rejects.toMatchObject({
      reason: 'BLOCKED_ADDRESS',
    });
    await expect(
      resolveAndValidateTarget(`${INTERNAL}/v1/sandbox/sink/${WS}`, options),
    ).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
  });
});

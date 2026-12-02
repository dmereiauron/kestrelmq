import { Injectable } from '@nestjs/common';
import http from 'node:http';
import https from 'node:https';
import { createPinnedLookup, type ValidatedTarget } from './ssrf-guard.js';

export const MAX_CAPTURED_RESPONSE_BYTES = 262_144;

export interface PinnedHttpRequest {
  readonly target: ValidatedTarget;
  readonly headers: Readonly<Record<string, string>>;
  readonly method?: 'GET' | 'POST';
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface PinnedHttpResponse {
  readonly statusCode: number;
  readonly body: string;
}

/**
 * Minimal HTTP client whose sockets can only connect to the SSRF-validated addresses. The URL keeps the original
 * hostname, so the `Host` header and TLS SNI/certificate verification are unchanged. Redirects are never followed.
 */
@Injectable()
export class PinnedHttpClient {
  post(request: PinnedHttpRequest): Promise<PinnedHttpResponse> {
    return this.request({ ...request, method: 'POST' });
  }

  request(request: PinnedHttpRequest): Promise<PinnedHttpResponse> {
    const { target } = request;
    const isTls = target.url.protocol === 'https:';
    const transport = isTls ? https : http;
    const method = request.method ?? 'POST';
    const payload = Buffer.from(request.body ?? '', 'utf8');
    const lookup = createPinnedLookup(target.addresses);

    return new Promise<PinnedHttpResponse>((resolve, reject) => {
      const req = transport.request(
        {
          method,
          hostname: target.hostname,
          port: target.url.port.length > 0 ? Number(target.url.port) : isTls ? 443 : 80,
          path: `${target.url.pathname}${target.url.search}`,
          headers: {
            ...request.headers,
            ...(method === 'POST' ? { 'Content-Length': String(payload.byteLength) } : {}),
          },
          lookup,
          ...(isTls && target.hostname !== '' && !/^[\d.:]+$/.test(target.hostname)
            ? { servername: target.hostname }
            : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let captured = 0;
          res.on('data', (chunk: Buffer) => {
            if (captured < MAX_CAPTURED_RESPONSE_BYTES) {
              chunks.push(chunk);
              captured += chunk.byteLength;
            }
          });
          res.on('error', reject);
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).subarray(0, MAX_CAPTURED_RESPONSE_BYTES).toString('utf8'),
            });
          });
        },
      );

      req.on('error', reject);
      req.end(method === 'POST' ? payload : undefined);
    });
  }
}

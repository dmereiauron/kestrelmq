import { describe, expect, it, vi } from 'vitest';
import { SandboxController } from './sandbox.controller.js';
import type { SandboxService } from './sandbox.service.js';

const WS = '8d0f6f7e-2b0c-4f6e-9a55-0b6a3f1c2d11';

describe('SandboxController', () => {
  it('GET requests wraps results in { data }', async () => {
    const entry = {
      id: 'r1',
      receivedAt: '2026-12-01T00:00:00.000Z',
      method: 'POST',
      headers: {},
      body: '{}',
      bodyTruncated: false,
      mode: '200',
      statusCode: 200,
    };
    const service = { listRequests: vi.fn().mockResolvedValue([entry]) } as unknown as SandboxService;
    await expect(new SandboxController(service).listRequests(WS)).resolves.toEqual({ data: [entry] });
  });

  it('POST forwards ?simulate= and replays the planned response', async () => {
    const receive = vi.fn().mockResolvedValue({ status: 429, headers: { 'Retry-After': '5' }, body: { received: false } });
    const controller = new SandboxController({ receive } as unknown as SandboxService);
    const json = vi.fn();
    const res = {
      once: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn().mockReturnValue({ json }),
      writableEnded: false,
      destroyed: false,
    };
    const req = { method: 'POST', headers: {}, body: { a: 1 }, query: { simulate: '429' } };
    await controller.receive(WS, req as never, res as never);
    expect(receive).toHaveBeenCalledWith(WS, expect.objectContaining({ simulate: '429', body: '{"a":1}' }));
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(res.status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({ received: false });
  });

  it('the :mode path overrides ?simulate=', async () => {
    const receive = vi.fn().mockResolvedValue({ status: 500, headers: {}, body: {} });
    const controller = new SandboxController({ receive } as unknown as SandboxService);
    const res = {
      once: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn().mockReturnValue({ json: vi.fn() }),
      writableEnded: false,
      destroyed: false,
    };
    const req = { method: 'PUT', headers: {}, body: {}, query: { simulate: '200' } };
    await controller.receiveWithMode(WS, '500', req as never, res as never);
    expect(receive).toHaveBeenCalledWith(WS, expect.objectContaining({ method: 'PUT', simulate: '500' }));
  });
});

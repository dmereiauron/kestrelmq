import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  GracefulShutdown,
  registerShutdownHandlers,
  type ShutdownLogger,
  type ShutdownStep,
} from './graceful-shutdown.js';

const silentLogger = (): ShutdownLogger & { messages: string[] } => {
  const messages: string[] = [];
  return {
    messages,
    log: (m) => void messages.push(m),
    warn: (m) => void messages.push(m),
    error: (m) => void messages.push(m),
  };
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('GracefulShutdown', () => {
  it('waits for the in-flight job to drain before closing queues, Prisma and Redis (in order), then exits 0', async () => {
    const events: string[] = [];
    const inFlight = deferred();

    const steps: ShutdownStep[] = [
      {
        name: 'bullmq-workers',
        close: async (force) => {
          events.push(`workers:close(force=${force})`);
          await inFlight.promise;
          events.push('workers:drained');
        },
      },
      { name: 'bullmq-queues', close: async () => void events.push('queues:closed') },
      { name: 'prisma', close: async () => void events.push('prisma:disconnected') },
      { name: 'redis', close: async () => void events.push('redis:quit') },
    ];

    const logger = silentLogger();
    const shutdown = new GracefulShutdown({ steps, timeoutMs: 5_000, logger });

    const running = shutdown.run('SIGTERM');
    await new Promise((r) => setImmediate(r));
    expect(events).toEqual(['workers:close(force=false)']);

    inFlight.resolve();
    await expect(running).resolves.toBe(0);

    expect(events).toEqual([
      'workers:close(force=false)',
      'workers:drained',
      'queues:closed',
      'prisma:disconnected',
      'redis:quit',
    ]);
    expect(logger.messages.some((m) => m.includes('Received SIGTERM'))).toBe(true);
    expect(logger.messages.some((m) => m.includes('completed cleanly'))).toBe(true);
  });

  it('is idempotent: repeated signals share one run and steps execute once', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const shutdown = new GracefulShutdown({
      steps: [{ name: 'only', close }],
      timeoutMs: 1_000,
      logger: silentLogger(),
    });

    const [a, b] = await Promise.all([shutdown.run('SIGTERM'), shutdown.run('SIGINT')]);
    await shutdown.run('SIGTERM');

    expect([a, b]).toEqual([0, 0]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('forces teardown and exits 1 when draining exceeds WORKER_SHUTDOWN_TIMEOUT_MS', async () => {
    const forceCalls: boolean[] = [];
    const prismaClose = vi.fn().mockResolvedValue(undefined);

    const steps: ShutdownStep[] = [
      {
        name: 'bullmq-workers',
        close: (force) => {
          forceCalls.push(force);
          return force ? Promise.resolve() : new Promise<void>(() => undefined);
        },
      },
      { name: 'prisma', close: prismaClose },
    ];

    const logger = silentLogger();
    const shutdown = new GracefulShutdown({ steps, timeoutMs: 20, forceGraceMs: 200, logger });

    await expect(shutdown.run('SIGTERM')).resolves.toBe(1);
    expect(forceCalls).toEqual([false, true]);
    expect(prismaClose).toHaveBeenCalledWith(true);
    expect(logger.messages.some((m) => m.includes('Drain timeout'))).toBe(true);
  });

  it('exits 1 when a step fails', async () => {
    const logger = silentLogger();
    const shutdown = new GracefulShutdown({
      steps: [
        {
          name: 'prisma',
          close: async () => {
            throw new Error('disconnect failed');
          },
        },
      ],
      timeoutMs: 1_000,
      logger,
    });

    await expect(shutdown.run('SIGINT')).resolves.toBe(1);
    expect(logger.messages.some((m) => m.includes('disconnect failed'))).toBe(true);
  });
});

describe('registerShutdownHandlers', () => {
  it('runs shutdown once for SIGTERM/SIGINT and exits with its code', async () => {
    const emitter = new EventEmitter();
    const exit = vi.fn();
    const close = vi.fn().mockResolvedValue(undefined);
    const shutdown = new GracefulShutdown({
      steps: [{ name: 'only', close }],
      timeoutMs: 1_000,
      logger: silentLogger(),
    });

    registerShutdownHandlers({ on: (signal, listener) => emitter.on(signal, listener), exit }, shutdown);

    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    emitter.emit('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});

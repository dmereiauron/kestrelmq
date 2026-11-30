export interface ShutdownStep {
  readonly name: string;
  /** `force: false` must wait for in-flight work; `force: true` tears down immediately (timeout path). */
  close(force: boolean): Promise<void>;
}

export interface ShutdownLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface GracefulShutdownOptions {
  readonly steps: readonly ShutdownStep[];
  readonly timeoutMs: number;
  readonly logger: ShutdownLogger;
  /** Upper bound for the forced teardown that follows a drain timeout. */
  readonly forceGraceMs?: number;
}

const DEFAULT_FORCE_GRACE_MS = 5_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown shutdown failure';
}

/**
 * Runs ordered teardown steps (workers -> queues -> database -> redis). Idempotent: concurrent or repeated
 * signals share a single run. Resolves with the process exit code (`0` clean drain, `1` timeout/error).
 */
export class GracefulShutdown {
  readonly #steps: readonly ShutdownStep[];
  readonly #timeoutMs: number;
  readonly #logger: ShutdownLogger;
  readonly #forceGraceMs: number;
  #run: Promise<number> | null = null;

  constructor(options: GracefulShutdownOptions) {
    this.#steps = options.steps;
    this.#timeoutMs = options.timeoutMs;
    this.#logger = options.logger;
    this.#forceGraceMs = options.forceGraceMs ?? DEFAULT_FORCE_GRACE_MS;
  }

  get started(): boolean {
    return this.#run !== null;
  }

  run(signal: string): Promise<number> {
    this.#run ??= this.#execute(signal);
    return this.#run;
  }

  async #execute(signal: string): Promise<number> {
    this.#logger.log(
      `Received ${signal}. Draining in-flight jobs (timeout ${this.#timeoutMs}ms) before shutdown...`,
    );

    const drain = (async (): Promise<void> => {
      for (const step of this.#steps) {
        this.#logger.log(`Shutdown step "${step.name}" started`);
        await step.close(false);
        this.#logger.log(`Shutdown step "${step.name}" completed`);
      }
    })();
    // Avoid an unhandled rejection if the drain fails after the timeout already won the race.
    const settledDrain = drain.then(
      () => ({ kind: 'done' as const }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    );

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ readonly kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), this.#timeoutMs);
    });

    try {
      const outcome = await Promise.race([settledDrain, timeout]);

      if (outcome.kind === 'done') {
        this.#logger.log('Graceful shutdown completed cleanly.');
        return 0;
      }

      if (outcome.kind === 'error') {
        this.#logger.error(`Graceful shutdown failed: ${describeError(outcome.error)}`);
        return 1;
      }

      this.#logger.error(
        `Drain timeout of ${this.#timeoutMs}ms exceeded. Forcing teardown; unfinished jobs will be retried by BullMQ.`,
      );
      await this.#forceTeardown();
      return 1;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async #forceTeardown(): Promise<void> {
    const forced = (async (): Promise<void> => {
      for (const step of this.#steps) {
        try {
          await step.close(true);
        } catch (error: unknown) {
          this.#logger.warn(`Forced shutdown step "${step.name}" failed: ${describeError(error)}`);
        }
      }
    })();

    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, this.#forceGraceMs);
    });
    try {
      await Promise.race([forced, grace]);
    } finally {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
    }
  }
}

export interface SignalTarget {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  exit(code: number): void;
}

/** Registers idempotent `SIGTERM`/`SIGINT` handlers that run the shutdown once and exit with its code. */
export function registerShutdownHandlers(target: SignalTarget, shutdown: GracefulShutdown): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    target.on(signal, () => {
      if (shutdown.started) {
        return;
      }
      void shutdown.run(signal).then((code) => target.exit(code));
    });
  }
}

import { Injectable, Logger } from '@nestjs/common';
import type { QuotaAlertJobPayload } from '../../common/queue/queue.constants.js';

export type QuotaDomainEvent = QuotaAlertJobPayload & { readonly type: 'quota.threshold_reached' };
export type QuotaEventListener = (event: QuotaDomainEvent) => void;

/** In-process domain event hook for quota thresholds (listener errors never affect ingestion). */
@Injectable()
export class QuotaEvents {
  readonly #logger = new Logger(QuotaEvents.name);
  readonly #listeners = new Set<QuotaEventListener>();

  subscribe(listener: QuotaEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emit(event: QuotaDomainEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error: unknown) {
        this.#logger.warn(
          `Quota event listener failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }
  }
}

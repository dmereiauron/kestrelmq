import { HttpStatus, ServiceUnavailableException } from '@nestjs/common';

export const QUEUE_BACKPRESSURE_CODE = 'QUEUE_BACKPRESSURE' as const;
export const DEFAULT_BACKPRESSURE_RETRY_AFTER_SEC = 5 as const;

/** `503` raised when the BullMQ `deliveries` queue waiting count reaches `MAX_QUEUE_WAITING_JOBS`. */
export class QueueBackpressureException extends ServiceUnavailableException {
  readonly waitingJobs: number;
  readonly maxWaitingJobs: number;
  readonly retryAfterSec: number;

  constructor(
    waitingJobs: number,
    maxWaitingJobs: number,
    retryAfterSec: number = DEFAULT_BACKPRESSURE_RETRY_AFTER_SEC,
  ) {
    super({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: QUEUE_BACKPRESSURE_CODE,
      message: `Delivery queue is at capacity (${waitingJobs}/${maxWaitingJobs} waiting jobs); retry after ${retryAfterSec}s`,
    });
    this.waitingJobs = waitingJobs;
    this.maxWaitingJobs = maxWaitingJobs;
    this.retryAfterSec = retryAfterSec;
  }
}

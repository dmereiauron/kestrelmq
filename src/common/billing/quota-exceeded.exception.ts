import { HttpException, HttpStatus } from '@nestjs/common';

export interface QuotaExceededDetails {
  readonly limit: number;
  /** Unix epoch seconds of the next UTC calendar-month boundary. */
  readonly resetEpochSec: number;
  readonly period: string;
}

/** `429` raised when a hard-capped (`FREE`) workspace exhausts its monthly delivery quota. */
export class QuotaExceededException extends HttpException {
  readonly quota: QuotaExceededDetails;

  constructor(quota: QuotaExceededDetails) {
    super(
      `Monthly delivery quota of ${quota.limit} exceeded for the current plan`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
    this.quota = quota;
  }
}

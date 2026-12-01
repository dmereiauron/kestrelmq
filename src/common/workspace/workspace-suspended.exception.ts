import { HttpException, HttpStatus } from '@nestjs/common';

export const WORKSPACE_SUSPENDED_CODE = 'WORKSPACE_SUSPENDED' as const;

/** `402` raised when event ingestion targets a suspended workspace. */
export class WorkspaceSuspendedException extends HttpException {
  readonly reason: string | null;

  constructor(reason: string | null) {
    super(
      {
        code: WORKSPACE_SUSPENDED_CODE,
        message: 'Workspace ingestion is suspended',
        reason,
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
    this.reason = reason;
  }
}

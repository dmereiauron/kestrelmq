import { ForbiddenException } from '@nestjs/common';

export const SOLE_OWNER_DEMOTION_FORBIDDEN = 'SOLE_OWNER_DEMOTION_FORBIDDEN' as const;

/** 403 raised when a role change would leave a workspace without any OWNER. */
export class SoleOwnerDemotionForbiddenException extends ForbiddenException {
  constructor() {
    super({
      message: 'Cannot demote the sole workspace owner',
      code: SOLE_OWNER_DEMOTION_FORBIDDEN,
    });
  }
}

import { ForbiddenException } from '@nestjs/common';

export const FREE_WORKSPACE_LIMIT_REACHED = 'FREE_WORKSPACE_LIMIT_REACHED' as const;

/** 403 raised in `BILLING_MODE=cloud` when a user without a PRO workspace tries to own a second workspace. */
export class FreeWorkspaceLimitReachedException extends ForbiddenException {
  constructor() {
    super({
      message: 'Free accounts are limited to one workspace. Upgrade a workspace to PRO to create more.',
      code: FREE_WORKSPACE_LIMIT_REACHED,
    });
  }
}

import { BadRequestException } from '@nestjs/common';
import {
  type SsrfGuard,
  SsrfResolutionError,
  SsrfViolationError,
} from '../../common/security/ssrf-guard.js';
import { detectAlertDestination } from './alert-formatter.js';

/**
 * Validates an alert destination before it is saved. Returns `null` to clear it. The worker validates
 * again (and pins the addresses) at send time, so a later DNS change cannot bypass this check.
 */
export async function normalizeAlertWebhookUrl(
  ssrfGuard: SsrfGuard,
  candidate: string | null,
  workspaceId?: string,
): Promise<string | null> {
  const value = candidate?.trim() ?? '';
  if (value.length === 0) {
    return null;
  }

  try {
    const { url } = await ssrfGuard.resolveAndValidate(value, workspaceId);
    if (detectAlertDestination(url) === 'telegram' && !url.searchParams.get('chat_id')) {
      throw new BadRequestException(
        'Telegram alert URLs must be a sendMessage URL with a chat_id query parameter',
      );
    }
  } catch (error: unknown) {
    if (error instanceof SsrfViolationError || error instanceof SsrfResolutionError) {
      throw new BadRequestException(`alertWebhookUrl rejected: ${error.message}`);
    }
    throw error;
  }
  return value;
}

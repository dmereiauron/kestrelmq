import type { TriggerSource } from '../../generated/prisma/enums.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';

export const CLIENT_HEADER = 'x-kestrelmq-client' as const;

/**
 * Audit attribution for REST calls. A user session (no API key) is the dashboard; the dashboard also declares
 * itself when it sends with an API key. Informational only, never used for authorization.
 */
export function resolveRestTriggerSource(
  request: Pick<AuthenticatedRequest, 'headers' | 'apiKey'>,
): TriggerSource {
  return request.headers[CLIENT_HEADER] === 'dashboard' || request.apiKey === undefined
    ? 'dashboard'
    : 'api';
}

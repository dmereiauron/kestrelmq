import type { Request } from 'express';

export const ACCESS_COOKIE_NAME = 'kmq_access';
export const REFRESH_COOKIE_NAME = 'kmq_refresh';

/**
 * Reads a cookie populated by `cookie-parser`; returns `undefined` when the middleware
 * did not run or the cookie is absent/blank.
 */
export function readCookie(request: Pick<Request, 'cookies'>, name: string): string | undefined {
  const cookies: unknown = request.cookies;
  if (typeof cookies !== 'object' || cookies === null) {
    return undefined;
  }
  const value = (cookies as Record<string, unknown>)[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);

/** Well-known disposable / throwaway mailbox providers (matched on the domain and any subdomain). */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  'dispostable.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'grr.la',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'moakt.com',
  'mohmal.com',
  'sharklasers.com',
  'spam4.me',
  'temp-mail.org',
  'tempail.com',
  'tempinbox.com',
  'tempmail.com',
  'tempmail.net',
  'tempmailo.com',
  'throwawaymail.com',
  'trashmail.com',
  'trashmail.net',
  'yopmail.com',
  'yopmail.net',
  'yopmail.fr',
]);

function splitEmail(email: string): { local: string; domain: string } {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at === -1) {
    return { local: normalized, domain: '' };
  }
  return { local: normalized.slice(0, at), domain: normalized.slice(at + 1) };
}

/**
 * Canonical form used for uniqueness checks: lower-cased, and for `gmail.com` / `googlemail.com` the local part
 * loses `.` dots and any `+tag`, and the domain collapses to `gmail.com`.
 */
export function normalizeEmailForUniqueness(email: string): string {
  const { local, domain } = splitEmail(email);
  if (!GMAIL_DOMAINS.has(domain)) {
    return `${local}@${domain}`;
  }
  const withoutTag = local.split('+')[0] ?? '';
  return `${withoutTag.replaceAll('.', '')}@gmail.com`;
}

export function isDisposableEmailDomain(email: string): boolean {
  const { domain } = splitEmail(email);
  if (domain.length === 0) {
    return false;
  }
  const labels = domain.split('.');
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (DISPOSABLE_EMAIL_DOMAINS.has(labels.slice(i).join('.'))) {
      return true;
    }
  }
  return false;
}

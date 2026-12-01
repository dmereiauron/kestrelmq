import { describe, expect, it } from 'vitest';
import { isDisposableEmailDomain, normalizeEmailForUniqueness } from './email-policy.util.js';

describe('normalizeEmailForUniqueness', () => {
  it('strips dots and +tags for gmail.com and collapses googlemail.com', () => {
    expect(normalizeEmailForUniqueness('User+1@gmail.com')).toBe('user@gmail.com');
    expect(normalizeEmailForUniqueness('u.s.e.r+promo@googlemail.com')).toBe('user@gmail.com');
    expect(normalizeEmailForUniqueness('  Us.er@GMAIL.com ')).toBe('user@gmail.com');
  });

  it('only lower-cases other domains (dots and tags are significant)', () => {
    expect(normalizeEmailForUniqueness('Jane.Doe+x@Example.com')).toBe('jane.doe+x@example.com');
  });
});

describe('isDisposableEmailDomain', () => {
  it('flags well-known disposable domains and their subdomains', () => {
    for (const email of [
      'a@mailinator.com',
      'a@10minutemail.com',
      'a@TempMail.com',
      'a@guerrillamail.com',
      'a@yopmail.com',
      'a@trashmail.com',
      'a@inbox.mailinator.com',
    ]) {
      expect(isDisposableEmailDomain(email)).toBe(true);
    }
  });

  it('allows regular providers and look-alike suffixes', () => {
    expect(isDisposableEmailDomain('a@gmail.com')).toBe(false);
    expect(isDisposableEmailDomain('a@notmailinator.com')).toBe(false);
    expect(isDisposableEmailDomain('a@company.io')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { resolveActivePreviousSecret } from './previous-signing-secret.util.js';

const decrypt = (packed: string): string => `decrypted:${packed}`;
const now = new Date('2026-12-01T12:00:00.000Z');

describe('resolveActivePreviousSecret', () => {
  it('returns the decrypted secret while the grace window is open', () => {
    expect(
      resolveActivePreviousSecret(
        { previousSigningSecretEncrypted: 'blob', previousSigningSecretExpiresAt: new Date(now.getTime() + 1) },
        decrypt,
        now,
      ),
    ).toBe('decrypted:blob');
  });

  it('returns undefined once expired (boundary inclusive), or when absent, without decrypting', () => {
    const boom = (): string => {
      throw new Error('must not decrypt');
    };
    expect(
      resolveActivePreviousSecret(
        { previousSigningSecretEncrypted: 'blob', previousSigningSecretExpiresAt: now },
        boom,
        now,
      ),
    ).toBeUndefined();
    expect(
      resolveActivePreviousSecret(
        { previousSigningSecretEncrypted: null, previousSigningSecretExpiresAt: null },
        boom,
        now,
      ),
    ).toBeUndefined();
    expect(
      resolveActivePreviousSecret(
        { previousSigningSecretEncrypted: 'blob', previousSigningSecretExpiresAt: null },
        boom,
        now,
      ),
    ).toBeUndefined();
  });
});

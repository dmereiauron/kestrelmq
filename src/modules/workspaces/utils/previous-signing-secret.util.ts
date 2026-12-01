export interface PreviousSigningSecretFields {
  readonly previousSigningSecretEncrypted: string | null;
  readonly previousSigningSecretExpiresAt: Date | null;
}

/**
 * Lazy expiry check: returns the decrypted previous signing secret only while its grace window is open,
 * otherwise `undefined` (so expired secrets stop signing even before the cleanup job nulls them out).
 */
export function resolveActivePreviousSecret(
  fields: PreviousSigningSecretFields,
  decrypt: (packedBase64: string) => string,
  now: Date = new Date(),
): string | undefined {
  if (
    !fields.previousSigningSecretEncrypted ||
    !fields.previousSigningSecretExpiresAt ||
    fields.previousSigningSecretExpiresAt.getTime() <= now.getTime()
  ) {
    return undefined;
  }
  return decrypt(fields.previousSigningSecretEncrypted);
}

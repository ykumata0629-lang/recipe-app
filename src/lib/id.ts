import * as Crypto from 'expo-crypto';

/** UUID v4 — sync-friendly primary keys for future remote backends. */
export function newId(): string {
  return Crypto.randomUUID();
}

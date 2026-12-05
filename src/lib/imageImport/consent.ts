export type StoredImageConsent = 'granted' | 'declined' | null;

/** Ask until the user has granted once. A decline or a dismiss does not stick. */
export function shouldAskImageConsent(stored: StoredImageConsent): boolean {
  return stored !== 'granted';
}

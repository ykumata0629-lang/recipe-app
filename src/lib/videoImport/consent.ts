export type StoredVideoConsent = 'granted' | 'declined' | null;

/** Ask until the user has granted once. A decline or a dismiss does not stick. */
export function shouldAskVideoConsent(stored: StoredVideoConsent): boolean {
  return stored !== 'granted';
}

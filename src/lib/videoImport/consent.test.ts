import { shouldAskImageConsent } from '@/src/lib/imageImport/consent';

import { shouldAskVideoConsent } from './consent';

describe('shouldAskVideoConsent', () => {
  it('asks until a video grant is stored', () => {
    expect(shouldAskVideoConsent(null)).toBe(true);
    expect(shouldAskVideoConsent('declined')).toBe(true);
    expect(shouldAskVideoConsent('granted')).toBe(false);
  });

  it('does not read the photo consent', () => {
    expect(shouldAskImageConsent('granted')).toBe(false);
    expect(shouldAskVideoConsent(null)).toBe(true);
    expect(shouldAskVideoConsent('granted')).toBe(false);
    expect(shouldAskImageConsent(null)).toBe(true);
  });
});

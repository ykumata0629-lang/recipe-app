import { shouldAskImageConsent } from './consent';

describe('photo consent', () => {
  it('asks until the choice is granted', () => {
    expect(shouldAskImageConsent(null)).toBe(true);
    expect(shouldAskImageConsent('declined')).toBe(true);
    expect(shouldAskImageConsent('granted')).toBe(false);
  });
});

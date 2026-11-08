import { consentChoiceAfter, shouldAskYoutubeConsent } from './consent';

describe('YouTube consent settings', () => {
  it('asks again unless a grant is stored', () => {
    expect(shouldAskYoutubeConsent(null)).toBe(true);
    expect(shouldAskYoutubeConsent('declined')).toBe(true);
    expect(shouldAskYoutubeConsent('granted')).toBe(false);
  });

  it('treats dismiss as no decision and keeps a decline revisitable', () => {
    expect(consentChoiceAfter(null, 'dismiss')).toBeNull();
    expect(consentChoiceAfter('declined', 'dismiss')).toBe('declined');
    expect(consentChoiceAfter('granted', 'dismiss')).toBe('granted');
    expect(shouldAskYoutubeConsent(consentChoiceAfter('declined', 'dismiss'))).toBe(true);
    expect(shouldAskYoutubeConsent(consentChoiceAfter(null, 'decline'))).toBe(true);
    expect(shouldAskYoutubeConsent(consentChoiceAfter('declined', 'grant'))).toBe(false);
    expect(consentChoiceAfter('granted', 'decline')).toBe('declined');
  });
});

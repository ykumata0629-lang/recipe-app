export type YoutubeConsentChoice = 'granted' | 'declined';

export type ConsentAction = 'grant' | 'decline' | 'dismiss';

/**
 * Ask again unless the user has an active grant.
 * A previous decline is not permanent. Dismiss (back button) is not a decline.
 */
export function shouldAskYoutubeConsent(stored: YoutubeConsentChoice | null): boolean {
  return stored !== 'granted';
}

/** Back / dismiss keeps the stored choice. Only the buttons change it. */
export function consentChoiceAfter(
  previous: YoutubeConsentChoice | null,
  action: ConsentAction,
): YoutubeConsentChoice | null {
  if (action === 'grant') return 'granted';
  if (action === 'decline') return 'declined';
  return previous;
}

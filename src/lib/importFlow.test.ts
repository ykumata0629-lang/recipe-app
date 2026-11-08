import type { ExtractResult } from '@/src/shared/extract/types';
import { consentChoiceAfter, type YoutubeConsentChoice } from '@/src/shared/youtube/consent';

import { decideImportAttempt, outcomeOfConsentAction, type ExtractionCaller } from './importFlow';

const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const PAGE = 'https://example.com/recipe';

type Call = { url: string; youtubeConsent?: true };

function memoryConsent(initial: YoutubeConsentChoice | null) {
  let stored = initial;
  return {
    get: () => stored,
    set(next: YoutubeConsentChoice) {
      stored = next;
    },
  };
}

function draftResult(sourceUrl: string): ExtractResult {
  return {
    ok: true,
    drafts: [
      {
        title: 'Soup',
        description: null,
        servings: 2,
        sourceUrl,
        totalMinutes: 10,
        ingredients: [],
        steps: [],
        provenance: null,
      },
    ],
  };
}

function record(calls: Call[]): ExtractionCaller {
  return async (url, options) => {
    calls.push(options.youtubeConsent ? { url, youtubeConsent: true } : { url });
    return draftResult(url);
  };
}

describe('import consent flow', () => {
  it('sends youtubeConsent when consent is already granted', async () => {
    const calls: Call[] = [];
    const outcome = await decideImportAttempt({
      rawUrl: VIDEO,
      storedConsent: 'granted',
      token: 'tok',
      extract: record(calls),
    });
    expect(outcome.type).toBe('draft');
    expect(calls).toEqual([{ url: VIDEO, youtubeConsent: true }]);
  });

  it('asks again after a decline, and a dismiss makes no decision', async () => {
    const consent = memoryConsent('declined');
    const calls: Call[] = [];
    const extract = record(calls);
    const first = await decideImportAttempt({
      rawUrl: VIDEO,
      storedConsent: consent.get(),
      token: 'tok',
      extract,
    });
    expect(first).toEqual({ type: 'needs-consent', url: VIDEO });
    expect(calls).toHaveLength(0);

    expect(outcomeOfConsentAction('dismiss', VIDEO)).toEqual({ type: 'none' });
    expect(consentChoiceAfter(consent.get(), 'dismiss')).toBe('declined');
    const again = await decideImportAttempt({
      rawUrl: VIDEO,
      storedConsent: consentChoiceAfter(consent.get(), 'dismiss'),
      token: 'tok',
      extract,
    });
    expect(again.type).toBe('needs-consent');
    expect(calls.every((call) => call.youtubeConsent !== true)).toBe(true);
  });

  it('turns a decline into a URL-only draft and never sends youtubeConsent without a grant', async () => {
    const consent = memoryConsent(null);
    const calls: Call[] = [];
    const extract: ExtractionCaller = async (url, options) => {
      calls.push(options.youtubeConsent ? { url, youtubeConsent: true } : { url });
      if (url === PAGE) {
        return {
          ok: false,
          code: 'redirected_to_youtube',
          message: 'redirect',
          videoUrl: VIDEO,
        };
      }
      return draftResult(url);
    };

    const asked = await decideImportAttempt({
      rawUrl: PAGE,
      storedConsent: consent.get(),
      token: 'tok',
      extract,
    });
    expect(asked).toEqual({ type: 'needs-consent', url: VIDEO });
    const declined = outcomeOfConsentAction('decline', asked.type === 'needs-consent' ? asked.url : null);
    expect(declined.type).toBe('url-only');
    if (declined.type === 'url-only') {
      const next = consentChoiceAfter(consent.get(), 'decline');
      expect(next).toBe('declined');
      if (next) consent.set(next);
      expect(declined.url).toBe(VIDEO);
    }
    expect(calls).toEqual([{ url: PAGE }]);
    expect(calls.some((call) => call.youtubeConsent === true)).toBe(false);

    const dismissed = outcomeOfConsentAction('dismiss', VIDEO);
    expect(dismissed.type).toBe('none');
    expect(consent.get()).toBe('declined');

    consent.set('granted');
    calls.length = 0;
    const followed = await decideImportAttempt({
      rawUrl: PAGE,
      decision: undefined,
      storedConsent: consent.get(),
      token: 'tok',
      extract,
    });
    expect(followed.type).toBe('draft');
    expect(calls).toEqual([{ url: PAGE }, { url: VIDEO, youtubeConsent: true }]);
  });
});

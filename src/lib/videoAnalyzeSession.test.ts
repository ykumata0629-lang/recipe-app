import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';

import {
  clearVideoAnalyzeSession,
  isSessionResumable,
  putVideoAnalyzeSession,
  readVideoAnalyzeSession,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';

const NOW = Date.parse('2026-06-02T00:00:00.000Z');

function session(overrides: Partial<VideoAnalyzeSession> = {}): VideoAnalyzeSession {
  return {
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: '2026-06-01T00:00:00.000Z',
    clips: [{ start: 0, end: 30, interactionId: 'interactionOk1', status: 'in_progress' }],
    ...overrides,
  };
}

describe('videoAnalyzeSession', () => {
  afterEach(() => {
    clearVideoAnalyzeSession();
  });

  it('replaces the previous session and keeps only clip ids, not observations or secrets', () => {
    putVideoAnalyzeSession(session());
    putVideoAnalyzeSession(
      session({
        videoId: 'abcdefghijk',
        clips: [{ start: 0, end: 10, interactionId: null, status: 'unpolled' }],
      }),
    );
    const stored = readVideoAnalyzeSession();
    expect(stored?.videoId).toBe('abcdefghijk');
    expect(stored?.clips).toEqual([{ start: 0, end: 10, interactionId: null, status: 'unpolled' }]);
    expect(JSON.stringify(stored).includes('observations')).toBe(false);
    expect(JSON.stringify(stored)).not.toMatch(/token|apiKey|AIza/i);
    clearVideoAnalyzeSession();
    expect(readVideoAnalyzeSession()).toBeNull();
  });

  it('is resumable within 24h when a clip can be polled again', () => {
    expect(isSessionResumable(session(), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, interactionId: 'interactionOk1', status: 'completed' }] }), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, interactionId: 'interactionOk1', status: 'unpolled' }] }), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, interactionId: 'interactionOk1', status: 'failed' }] }), NOW)).toBe(false);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, interactionId: 'interactionOk1', status: 'cancelled' }] }), NOW)).toBe(false);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, interactionId: null, status: 'unpolled' }] }), NOW)).toBe(true);
    expect(
      isSessionResumable(
        session({
          clips: [
            { start: 0, end: 30, interactionId: 'interactionOk1', status: 'failed' },
            { start: 30, end: 60, interactionId: null, status: 'unpolled' },
          ],
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isSessionResumable(
        session({
          clips: [{ start: 0, end: 30, interactionId: null, status: 'failed' }],
        }),
        NOW,
      ),
    ).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW - SESSION_TTL_MS).toISOString() }), NOW)).toBe(true);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW - SESSION_TTL_MS - 1).toISOString() }), NOW)).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: 'not-a-date' }), NOW)).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW + 1000).toISOString() }), NOW)).toBe(false);
  });

  it('copies duration, description, and duration_unknown without raw model output', () => {
    putVideoAnalyzeSession(
      session({
        durationSec: null,
        warning: 'duration_unknown',
        description: {
          lines: [{ name: '架空塩', amountText: '少々', group: null }],
          meta: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
        },
      }),
    );
    const stored = readVideoAnalyzeSession();
    expect(stored?.durationSec).toBeNull();
    expect(stored?.warning).toBe('duration_unknown');
    expect(stored?.description?.lines).toEqual([{ name: '架空塩', amountText: '少々', group: null }]);
    expect(stored?.description?.meta.expiresAt).toBe('2026-07-01T00:00:00.000Z');
    expect(JSON.stringify(stored)).not.toMatch(/candidates|apiKey|Bearer/i);
  });
});

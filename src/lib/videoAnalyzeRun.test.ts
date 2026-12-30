import type { VideoObservation } from '@/src/shared/reconcile/types';

import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import { canConfirm, initReviewState } from './videoDraft/reviewState';
import {
  CLIP_GIVE_UP_RESUME_JA,
  CLIP_TIMEOUT_JA,
  CONSENT_REVOKED_CLIP_JA,
  CONSENT_REVOKED_REMAINING_JA,
  formatVideoAnalyzeProgress,
  NOT_STARTED_CLOSED_JA,
  resetRequestBudgetForTests,
  STATUS_RATE_LIMITED_RESUME_JA,
} from './videoAnalyzeFlow';
import {
  noteVideoAnalysisConsentGranted,
  registerVideoAnalysisListener,
  resetVideoAnalysisRunForTests,
  revokeVideoAnalysisConsent,
  startVideoAnalysis,
  videoAnalysisConsentGate,
  videoAnalysisConsentRevoked,
  videoAnalysisInFlight,
  type VideoAnalysisResult,
} from './videoAnalyzeRun';
import {
  clearVideoAnalyzeSession,
  clipCanRefetch,
  flushVideoAnalyzeSessionStore,
  putVideoAnalyzeSession,
  forgetVideoAnalyzeSessionMemoryForTests,
  hydrateVideoAnalyzeSession,
  isSessionResumable,
  readVideoAnalyzePersistNotice,
  readVideoAnalyzeSession,
  VIDEO_ANALYZE_PERSIST_NOTICE,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';
import { clearVideoReviewSession, readCurrentVideoReviewSession, readVideoReviewSession } from './videoReviewStore';

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

const secureGetMock = jest.mocked(secureGet);
const secureSetMock = jest.mocked(secureSet);
const secureDeleteMock = jest.mocked(secureDelete);
const store = new Map<string, string>();

const HANDLE = 'run-handle-not-logged';

function observation(): VideoObservation {
  return {
    kind: 'step',
    text: '切る',
    amountText: null,
    group: null,
    absSec: 1,
    evidence: 'audio',
    clipId: '0-30',
    provenance: 'in_process',
  };
}

function session(overrides: Partial<VideoAnalyzeSession> = {}): VideoAnalyzeSession {
  return {
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: new Date().toISOString(),
    clips: [{ start: 0, end: 30, handle: HANDLE, status: 'in_progress' }],
    ...overrides,
  };
}

async function tick(times = 20): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

describe('startVideoAnalysis', () => {
  beforeEach(() => {
    store.clear();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
    resetVideoAnalysisRunForTests();
    resetRequestBudgetForTests();
    clearVideoAnalyzeSession();
    clearVideoReviewSession();
  });

  afterEach(async () => {
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
  });

  it('attaches a second caller while a loop is running and does not start the clip again', async () => {
    let release = () => {};
    let polls = 0;
    const requestVideoStart = jest.fn(async () => ({
      ok: true as const,
      handle: 'should-not-start',
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
    }));
    const requestVideoStatus = jest.fn(async () => {
      polls += 1;
      if (polls === 1) return { ok: true as const, status: 'in_progress' as const };
      return { ok: true as const, status: 'completed' as const, observations: [observation()] };
    });
    const firstSeen: string[] = [];
    const stopFirst = registerVideoAnalysisListener({
      onSession: (next) => firstSeen.push(next.clips[0]?.status ?? ''),
      onComplete: () => undefined,
    });
    const first = startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: '架空',
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      minRoundGapMs: 0,
    });
    await tick(200);
    expect(polls).toBe(1);
    expect(videoAnalysisInFlight()).toBe(true);

    const later: string[] = [];
    let completed: VideoAnalysisResult | null = null;
    const stopLater = registerVideoAnalysisListener({
      onSession: (next) => later.push(next.clips[0]?.status ?? ''),
      onComplete: (result) => {
        completed = result;
      },
    });
    expect(later[0]).toBe('in_progress');

    const second = startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(second).toBe(first);
    expect(requestVideoStart).not.toHaveBeenCalled();

    release();
    const result = await first;
    expect(result.type).toBe('review');
    expect(polls).toBe(2);
    expect(later.includes('completed')).toBe(true);
    expect(completed?.type).toBe('review');
    expect(videoAnalysisInFlight()).toBe(false);
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(firstSeen.includes('completed')).toBe(true);
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    expect(await hydrateVideoAnalyzeSession()).toBeNull();
    expect(store.size).toBe(0);
    stopFirst();
    stopLater();
  });

  it('starts a fresh resume after the lock is clear', async () => {
    const requestVideoStart = jest.fn(async () => ({
      ok: false as const,
      code: 'gemini_error',
      message: '動画解析に失敗しました',
    }));
    const requestVideoStatus = jest.fn(async () => ({
      ok: true as const,
      status: 'failed' as const,
      errorCode: 'gemini_failed',
    }));
    const failed = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(failed).toMatchObject({ type: 'failed', canResume: false });
    expect(videoAnalysisInFlight()).toBe(false);
    expect(readVideoAnalyzeSession()).toBeNull();
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);

    requestVideoStart.mockClear();
    requestVideoStatus.mockReset();
    requestVideoStatus.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [observation()],
    });
    const again = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(again.type).toBe('review');
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(requestVideoStatus).toHaveBeenCalledTimes(1);
    expect(videoAnalysisInFlight()).toBe(false);
  });

  it('releases the lock when status throws and does not surface the error text', async () => {
    const secret = 'thrown-handle-text';
    const requestVideoStatus = jest.fn(async () => {
      throw new Error(secret);
    });
    const result = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus,
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('error');
    expect(result.type === 'error' && result.message === '動画解析に失敗しました').toBe(true);
    expect(result.type === 'error' && result.message.includes(secret)).toBe(false);
    expect(videoAnalysisInFlight()).toBe(false);

    const next = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        })),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(next.type).toBe('review');
  });

  it('hides a thrown string unless it is an allowlisted message', async () => {
    const secret = 'https://example.invalid/not-a-message';
    const hidden = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => {
          throw secret;
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(hidden).toMatchObject({ type: 'error', message: '動画解析に失敗しました' });
    expect(JSON.stringify(hidden).includes('example.invalid')).toBe(false);

    const shown = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => {
          throw '取得がタイムアウトしました';
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(shown).toMatchObject({ type: 'error', message: '取得がタイムアウトしました' });
  });

  it('delivers a finished result to the next listener and drops it after that', async () => {
    const result = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: '架空',
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        })),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('review');
    expect(videoAnalysisInFlight()).toBe(false);

    let delivered: VideoAnalysisResult | null = null;
    const stop = registerVideoAnalysisListener({
      onSession: () => undefined,
      onComplete: (next) => {
        delivered = next;
      },
    });
    expect(delivered).toEqual(result);
    stop();

    let again = false;
    const stopLater = registerVideoAnalysisListener({
      onSession: () => undefined,
      onComplete: () => {
        again = true;
      },
    });
    expect(again).toBe(false);
    stopLater();
  });

  it('does not hand the previous result to a listener on a new run', async () => {
    await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        })),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });

    let release = () => {};
    let polls = 0;
    const running = startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(async () => ({
          ok: true as const,
          handle: 'next-run-handle',
          videoId: 'dQw4w9WgXcQ',
          start: 0,
          end: 30,
        })),
        requestVideoStatus: jest.fn(async () => {
          polls += 1;
          if (polls === 1) return { ok: true as const, status: 'in_progress' as const };
          return { ok: true as const, status: 'completed' as const, observations: [observation()] };
        }),
      },
      nowMs: () => Date.now(),
      sleep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      minRoundGapMs: 0,
    });
    await tick(200);
    const events: string[] = [];
    const stop = registerVideoAnalysisListener({
      onSession: () => {
        events.push('session');
      },
      onComplete: (next) => {
        events.push(next.type);
      },
    });
    expect(events).toEqual(['session']);
    release();
    const next = await running;
    expect(next.type).toBe('review');
    expect(events[0]).toBe('session');
    expect(events.includes('review')).toBe(true);
    stop();
  });

  it('keeps a review that finished in the background resumable across process death', async () => {
    const requestVideoStart = jest.fn(async () => ({ ok: false as const, code: 'gemini_error', message: 'x' }));
    const requestVideoStatus = jest.fn(async () => ({
      ok: true as const,
      status: 'completed' as const,
      observations: [observation()],
    }));
    const client = { requestVideoStart, requestVideoStatus };
    // No screen is listening, as when the app is in the background.
    const first = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client,
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(first.type).toBe('review');
    await flushVideoAnalyzeSessionStore();

    // The OS kills the process: memory (run state, review draft, session cache) is gone.
    resetVideoAnalysisRunForTests();
    clearVideoReviewSession();
    forgetVideoAnalyzeSessionMemoryForTests();

    const hydrated = await hydrateVideoAnalyzeSession();
    expect(hydrated).not.toBeNull();
    expect(hydrated != null && isSessionResumable(hydrated, Date.now())).toBe(true);
    expect(hydrated?.clips[0]).toMatchObject({ handle: HANDLE, status: 'completed' });

    const results: VideoAnalysisResult[] = [];
    const stop = registerVideoAnalysisListener({
      onSession: () => undefined,
      onComplete: (result) => results.push(result),
    });
    const resumed = await startVideoAnalysis({
      session: hydrated as VideoAnalyzeSession,
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client,
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    stop();
    expect(resumed.type).toBe('review');
    expect(results.map((result) => result.type)).toEqual(['review']);
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(requestVideoStatus).toHaveBeenCalledTimes(2);
    // Delivered to a screen: now the stored session is cleared.
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
    clearVideoReviewSession();
  });

  it('resume polls the stored handle and never starts an unstarted clip', async () => {
    const requestVideoStart = jest.fn(async () => ({
      ok: true as const,
      handle: 'must-not-start',
      videoId: 'dQw4w9WgXcQ',
      start: 30,
      end: 60,
    }));
    const requestVideoStatus = jest.fn(async () => ({
      ok: true as const,
      status: 'completed' as const,
      observations: [observation()],
    }));
    const result = await startVideoAnalysis({
      session: session({
        clips: [
          { start: 0, end: 30, handle: HANDLE, status: 'in_progress' },
          { start: 30, end: 60, handle: null, status: 'unpolled' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(requestVideoStatus).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('review');
    await flushVideoAnalyzeSessionStore();
    // No screen took the review yet: the stored handles stay for a resume after process death.
    expect(store.size).toBe(1);
    const stopTaker = registerVideoAnalysisListener({ onSession: () => undefined, onComplete: () => undefined });
    stopTaker();
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('resume with only unstarted clips fails without calling start and clears the session', async () => {
    const requestVideoStart = jest.fn();
    const result = await startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus: jest.fn() },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'failed', canResume: false });
    expect(videoAnalysisInFlight()).toBe(false);
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('a fresh run stores the new handle before the first status poll', async () => {
    const storedAtPoll: boolean[] = [];
    const result = await startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(async () => ({
          ok: true as const,
          handle: 'fresh-handle-not-logged',
          videoId: 'dQw4w9WgXcQ',
          start: 0,
          end: 30,
        })),
        requestVideoStatus: jest.fn(async () => {
          storedAtPoll.push([...store.values()].some((value) => value.includes('fresh-handle-not-logged')));
          return { ok: true as const, status: 'completed' as const, observations: [observation()] };
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(storedAtPoll).toEqual([true]);
    expect(result.type).toBe('review');
  });

  it('a rejected token stops the loop, releases the lock, and keeps the session resumable', async () => {
    const result = await startVideoAnalysis({
      session: session(),
      token: 'wrong-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => ({
          ok: false as const,
          code: 'unauthorized',
          message: '取り込みサーバーがトークンを拒否しました',
        })),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result).toMatchObject({
      type: 'error',
      message: '取り込みサーバーがトークンを拒否しました',
      canResume: true,
    });
    expect(videoAnalysisInFlight()).toBe(false);
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    expect((await hydrateVideoAnalyzeSession())?.clips[0]?.handle).toBe(HANDLE);
  });

  it('an expired handle ends the run without polling again and clears the session', async () => {
    const requestVideoStatus = jest.fn(async () => ({
      ok: false as const,
      code: 'expired_handle',
      message: '取得に失敗しました',
    }));
    const result = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: { requestVideoStart: jest.fn(), requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStatus).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ type: 'failed', canResume: false });
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('replaces a stop message that is not allowlisted and keeps the session resumable', async () => {
    const result = await startVideoAnalysis({
      session: session(),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: jest.fn(async () => ({
          ok: false as const,
          code: 'quota_exhausted',
          message: 'https://example.invalid/raw-server-text',
        })),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result).toMatchObject({ type: 'error', message: '動画解析に失敗しました', canResume: true });
    expect(JSON.stringify(result).includes('example.invalid')).toBe(false);
    expect(videoAnalysisInFlight()).toBe(false);
  });

  it('keeps polling when SecureStore never settles, so the lock cannot stick', async () => {
    jest.useFakeTimers();
    const hung: (() => void)[] = [];
    try {
      secureSetMock.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            hung.push(resolve);
          }),
      );
      const requestVideoStatus = jest.fn(async () => ({
        ok: true as const,
        status: 'completed' as const,
        observations: [observation()],
      }));
      const running = startVideoAnalysis({
        session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
        token: 'device-token',
        title: null,
        mode: 'fresh',
        readConsent: async () => 'granted',
        client: {
          requestVideoStart: jest.fn(async () => ({
            ok: true as const,
            handle: 'hung-store-handle',
            videoId: 'dQw4w9WgXcQ',
            start: 0,
            end: 30,
          })),
          requestVideoStatus,
        },
        nowMs: () => Date.now(),
        sleep: async () => undefined,
      });
      await jest.advanceTimersByTimeAsync(4_000);
      expect(requestVideoStatus).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(20_000);
      const result = await running;
      expect(requestVideoStatus).toHaveBeenCalledTimes(1);
      expect(result.type).toBe('review');
      expect(videoAnalysisInFlight()).toBe(false);
    } finally {
      // Let the stuck writes finish so later tests start with an idle store queue.
      secureSetMock.mockImplementation(async (key: string, value: string) => {
        store.set(key, value);
      });
      for (let round = 0; round < 20 && hung.length > 0; round += 1) {
        for (const resolve of hung.splice(0, hung.length)) resolve();
        await jest.advanceTimersByTimeAsync(0);
      }
      jest.useRealTimers();
    }
  });

  function freshClips(): VideoAnalyzeSession {
    return session({
      durationSec: 80,
      clips: [0, 20, 40, 60].map((start) => ({
        start,
        end: start + 20,
        handle: null,
        status: 'unpolled' as const,
      })),
    });
  }

  it('returns the rate-limit reason when the first start fails and does not poll', async () => {
    const requestVideoStart = jest.fn(async () => ({
      ok: false as const,
      code: 'rate_limited',
      message: 'リクエストが多すぎます',
    }));
    const requestVideoStatus = jest.fn();
    const result = await startVideoAnalysis({
      session: freshClips(),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).toHaveBeenCalledTimes(1);
    expect(requestVideoStatus).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'failed',
      message: '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 1〜4 は解析を始められませんでした。',
      canResume: false,
    });
    expect(videoAnalysisInFlight()).toBe(false);
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('reviews the clips that started and carries the quota notice while polling is still going', async () => {
    const seen: VideoAnalyzeSession[] = [];
    let release = () => {};
    let polls = 0;
    const stop = registerVideoAnalysisListener({
      onSession: (next) => {
        seen.push(next);
      },
      onComplete: () => undefined,
    });
    const running = startVideoAnalysis({
      session: freshClips(),
      token: 'device-token',
      title: '架空',
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(async (input: { start: number; end: number }) => {
          if (input.start === 40) {
            return { ok: false as const, code: 'quota_exhausted', message: '無料枠の上限に達しました' };
          }
          return {
            ok: true as const,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          };
        }),
        requestVideoStatus: jest.fn(async () => {
          polls += 1;
          if (polls <= 2) return { ok: true as const, status: 'in_progress' as const };
          return { ok: true as const, status: 'completed' as const, observations: [observation()] };
        }),
      },
      nowMs: () => Date.now(),
      sleep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      minRoundGapMs: 0,
      startSpacingMs: 0,
    });
    await tick(400);
    const notice =
      'Gemini の無料枠の上限に達したため、区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。';
    const withNotice = seen.find((next) => next.notice === notice);
    expect(withNotice).toBeTruthy();
    expect(formatVideoAnalyzeProgress(withNotice as VideoAnalyzeSession)).toContain(notice);
    expect(formatVideoAnalyzeProgress(withNotice as VideoAnalyzeSession)).toContain('完了 0・解析中 2・失敗 1・未開始 1');
    expect(formatVideoAnalyzeProgress(withNotice as VideoAnalyzeSession)).toContain(
      '区間 3（0:40〜1:00）：失敗（Gemini の無料枠の上限に達しました）',
    );
    expect(withNotice?.clips[2]?.reason).toBe('quota_exhausted');
    expect(polls).toBe(2);
    expect(videoAnalysisInFlight()).toBe(true);
    release();
    const result = await running;
    expect(result).toMatchObject({ type: 'review', notice });
    if (result.type === 'review') {
      expect(readVideoReviewSession(result.reviewId)?.notice).toBe(notice);
      expect(readVideoReviewSession(result.reviewId)?.draft.coverage.unprocessed).toEqual([[40, 80]]);
      expect(readVideoReviewSession(result.reviewId)?.failedClips).toBeUndefined();
    }
    expect(videoAnalysisInFlight()).toBe(false);
    stop();
    clearVideoReviewSession();
  });

  it('carries the Japanese reason for a failed clip onto the review handoff', async () => {
    const result = await startVideoAnalysis({
      session: session({
        durationSec: 608,
        clips: [
          { start: 0, end: 180, handle: HANDLE, status: 'in_progress' },
          { start: 510, end: 608, handle: 'clip-4-handle', status: 'in_progress' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async (input: { start: number }) => {
          if (input.start === 510) return { ok: true as const, status: 'failed' as const, errorCode: 'gemini_failed' };
          return { ok: true as const, status: 'completed' as const, observations: [observation()] };
        },
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.draft.coverage.failed).toEqual([[510, 608]]);
    expect(review?.failedClips).toEqual([
      { start: 510, end: 608, reasonJa: 'Gemini 側で解析が失敗しました' },
    ]);
    expect(JSON.stringify(review).includes('clip-4-handle')).toBe(false);
    clearVideoReviewSession();
  });

  it('puts a give-up reason on the review when a terminal timeout clip is part of a draft', async () => {
    const result = await startVideoAnalysis({
      session: session({
        durationSec: 60,
        clips: [
          { start: 0, end: 30, handle: HANDLE, status: 'in_progress' },
          { start: 30, end: 60, handle: 'closed-handle', status: 'failed', reason: 'timeout' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => ({ ok: true as const, status: 'completed' as const, observations: [observation()] }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    expect(readVideoReviewSession(result.reviewId)?.failedClips).toEqual([
      { start: 30, end: 60, reasonJa: CLIP_TIMEOUT_JA },
    ]);
    clearVideoReviewSession();
  });

  it('keeps a rate_limited clip resumable when the deadline passes', async () => {
    const createdAt = Date.parse('2026-06-01T00:00:00.000Z');
    let now = createdAt;
    const result = await startVideoAnalysis({
      session: session({
        createdAtIso: new Date(createdAt).toISOString(),
        clips: [{ start: 0, end: 30, handle: HANDLE, status: 'in_progress' }],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => ({ ok: false as const, code: 'rate_limited', message: 'リクエストが多すぎます' }),
      },
      nowMs: () => now,
      sleep: async () => {
        now = createdAt + 1_000;
      },
      giveUpMs: 1_000,
      pollIntervalMs: 10,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
    });
    expect(result).toEqual({ type: 'failed', message: STATUS_RATE_LIMITED_RESUME_JA, canResume: true });
    const kept = readVideoAnalyzeSession();
    expect(kept?.clips[0]).toMatchObject({ handle: HANDLE, status: 'in_progress' });
    expect(kept?.clips[0]?.reason).toBeUndefined();
    expect(kept && clipCanRefetch(kept.clips[0]!)).toBe(true);
    expect(kept && isSessionResumable(kept, now)).toBe(true);
    expect(kept && isSessionResumable(kept, createdAt + 24 * 60 * 60 * 1000 + 1)).toBe(false);
    expect(readCurrentVideoReviewSession()).toBeNull();

    const resumed = await startVideoAnalysis({
      session: kept as VideoAnalyzeSession,
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => ({ ok: true as const, status: 'completed' as const, observations: [observation()] }),
      },
      nowMs: () => now,
      sleep: async () => undefined,
      minRoundGapMs: 0,
    });
    expect(resumed.type).toBe('review');
    expect(readVideoAnalyzeSession()).not.toBeNull();
    const stopTaker = registerVideoAnalysisListener({ onSession: () => undefined, onComplete: () => undefined });
    stopTaker();
    expect(readVideoAnalyzeSession()).toBeNull();
  });

  it('keeps an in-progress clip resumable at the deadline and offers resume instead of a draft', async () => {
    const createdAt = Date.parse('2026-06-01T00:00:00.000Z');
    let now = createdAt;
    const result = await startVideoAnalysis({
      session: session({
        createdAtIso: new Date(createdAt).toISOString(),
        durationSec: 60,
        clips: [
          { start: 0, end: 30, handle: HANDLE, status: 'in_progress' },
          { start: 30, end: 60, handle: 'fast-handle', status: 'in_progress' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async (input: { start: number }) => {
          if (input.start === 30) {
            return { ok: true as const, status: 'completed' as const, observations: [observation()] };
          }
          return { ok: true as const, status: 'in_progress' as const };
        },
      },
      nowMs: () => now,
      sleep: async () => {
        now = createdAt + 1_000;
      },
      giveUpMs: 1_000,
      pollIntervalMs: 10,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
    });
    expect(result).toEqual({ type: 'failed', message: CLIP_GIVE_UP_RESUME_JA, canResume: true });
    const kept = readVideoAnalyzeSession();
    expect(kept?.clips[0]).toMatchObject({ handle: HANDLE, status: 'in_progress' });
    expect(kept?.clips[1]).toMatchObject({ handle: 'fast-handle', status: 'completed' });
    expect(kept && clipCanRefetch(kept.clips[0]!)).toBe(true);
    expect(kept && isSessionResumable(kept, now)).toBe(true);
    expect(readCurrentVideoReviewSession()).toBeNull();
  });

  it('lists clips the app closed before sending when resume builds a draft', async () => {
    const requestVideoStart = jest.fn();
    const result = await startVideoAnalysis({
      session: session({
        durationSec: 80,
        clips: [
          { start: 0, end: 20, handle: 'h.0', status: 'in_progress' },
          { start: 20, end: 40, handle: 'h.20', status: 'unpolled' },
          { start: 40, end: 60, handle: null, status: 'unpolled' },
          { start: 60, end: 80, handle: null, status: 'unpolled' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart,
        requestVideoStatus: async () => ({ ok: true as const, status: 'completed' as const, observations: [observation()] }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
      minRoundGapMs: 0,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.failedClips).toEqual([
      { start: 40, end: 60, reasonJa: NOT_STARTED_CLOSED_JA },
      { start: 60, end: 80, reasonJa: NOT_STARTED_CLOSED_JA },
    ]);
    expect(review?.draft.coverage.complete).toBe(false);
    expect(review?.draft.coverage.unprocessed).toEqual([[40, 80]]);
    expect(review?.draft.coverage.processed).toEqual([[0, 40]]);
    clearVideoReviewSession();
  });

  it('still lists unsent clips when the video length is unknown', async () => {
    const result = await startVideoAnalysis({
      session: session({
        durationSec: null,
        clips: [
          { start: 0, end: 20, handle: 'h.0', status: 'in_progress' },
          { start: 20, end: 40, handle: null, status: 'unpolled' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => ({ ok: true as const, status: 'completed' as const, observations: [observation()] }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
      minRoundGapMs: 0,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.failedClips).toEqual([{ start: 20, end: 40, reasonJa: NOT_STARTED_CLOSED_JA }]);
    expect(review?.draft.coverage.complete).toBe(false);
    clearVideoReviewSession();
  });

  it('builds a draft when give-up can no longer resume and keeps the finished observation', async () => {
    const createdAt = Date.parse('2026-06-01T00:00:00.000Z');
    let now = createdAt + 25 * 60 * 60 * 1000;
    const result = await startVideoAnalysis({
      session: session({
        createdAtIso: new Date(createdAt).toISOString(),
        durationSec: 60,
        clips: [
          { start: 0, end: 30, handle: HANDLE, status: 'in_progress' },
          { start: 30, end: 60, handle: 'done-handle', status: 'in_progress' },
        ],
      }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async (input: { start: number }) => {
          if (input.start === 30) {
            return { ok: true as const, status: 'completed' as const, observations: [observation()] };
          }
          return { ok: true as const, status: 'in_progress' as const };
        },
      },
      nowMs: () => now,
      sleep: async () => {
        now += 1_000;
      },
      giveUpMs: 1_000,
      pollIntervalMs: 10,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.draft.coverage.failed).toEqual([[0, 30]]);
    expect(review?.draft.coverage.processed).toEqual([[30, 60]]);
    expect(review?.failedClips).toEqual([{ start: 0, end: 30, reasonJa: CLIP_TIMEOUT_JA }]);
    expect(JSON.stringify(review?.draft).includes('切る')).toBe(true);
    expect(readVideoAnalyzeSession()).not.toBeNull();
    const stopTaker = registerVideoAnalysisListener({ onSession: () => undefined, onComplete: () => undefined });
    stopTaker();
    expect(readVideoAnalyzeSession()).toBeNull();
    clearVideoReviewSession();
  });

  it('stops further starts when the handle flush does not finish and still polls the started clip', async () => {
    jest.useFakeTimers();
    const hung: (() => void)[] = [];
    try {
      secureSetMock.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            hung.push(resolve);
          }),
      );
      const starts: number[] = [];
      const statuses: string[] = [];
      const running = startVideoAnalysis({
        session: session({
          clips: [
            { start: 0, end: 20, handle: null, status: 'unpolled' },
            { start: 20, end: 40, handle: null, status: 'unpolled' },
          ],
        }),
        token: 'device-token',
        title: null,
        mode: 'fresh',
        readConsent: async () => 'granted',
        client: {
          requestVideoStart: jest.fn(async (input: { start: number; end: number }) => {
            starts.push(input.start);
            return {
              ok: true as const,
              handle: `h.${input.start}`,
              videoId: 'dQw4w9WgXcQ',
              start: input.start,
              end: input.end,
            };
          }),
          requestVideoStatus: jest.fn(async (input: { handle: string }) => {
            statuses.push(input.handle);
            return { ok: true as const, status: 'completed' as const, observations: [observation()] };
          }),
        },
        nowMs: () => Date.now(),
        sleep: async () => undefined,
      });
      await jest.advanceTimersByTimeAsync(4_000);
      expect(starts).toEqual([0]);
      expect(statuses).toEqual([]);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(readVideoAnalyzePersistNotice()).toBe(VIDEO_ANALYZE_PERSIST_NOTICE);
      expect(starts).toEqual([0]);
      expect(statuses).toEqual(['h.0']);
      expect(videoAnalysisInFlight()).toBe(true);
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await running;
      expect(starts).toEqual([0]);
      expect(statuses).toEqual(['h.0']);
      expect(result.type).toBe('review');
      expect(videoAnalysisInFlight()).toBe(false);
    } finally {
      secureSetMock.mockImplementation(async (key: string, value: string) => {
        store.set(key, value);
      });
      for (let round = 0; round < 20 && hung.length > 0; round += 1) {
        for (const resolve of hung.splice(0, hung.length)) resolve();
        await jest.advanceTimersByTimeAsync(0);
      }
      jest.useRealTimers();
    }
  });
});

describe('video consent and title on the analysis run', () => {
  beforeEach(() => {
    store.clear();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
    resetVideoAnalysisRunForTests();
    resetRequestBudgetForTests();
    clearVideoAnalyzeSession();
    clearVideoReviewSession();
  });

  afterEach(async () => {
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    clearVideoReviewSession();
    await flushVideoAnalyzeSessionStore();
  });

  function openClips(): VideoAnalyzeSession {
    return session({
      durationSec: 40,
      clips: [
        { start: 0, end: 20, handle: null, status: 'unpolled' },
        { start: 20, end: 40, handle: null, status: 'unpolled' },
      ],
    });
  }

  it('does not poll or start a resume when video consent is not granted', async () => {
    const stored = session({ title: '星空シチュー' });
    putVideoAnalyzeSession(stored);
    const requestVideoStart = jest.fn();
    const requestVideoStatus = jest.fn();
    const result = await startVideoAnalysis({
      session: stored,
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => null,
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(requestVideoStatus).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'error',
      message: '動画の解析に同意していないため、始めません。',
      canResume: true,
    });
    expect(readVideoAnalyzeSession()?.title).toBe('星空シチュー');
  });

  it('does not send a start when the consent read fails', async () => {
    const requestVideoStart = jest.fn();
    const result = await startVideoAnalysis({
      session: session({
        clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
      }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => {
        throw new Error('store');
      },
      client: { requestVideoStart, requestVideoStatus: jest.fn() },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
      startSpacingMs: 0,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(result.type).toBe('error');
    expect(result).toMatchObject({ canResume: false });
  });

  function startedClip(starts: number[], statuses: string[], afterFirstStart: () => void) {
    return {
      requestVideoStart: jest.fn(async (input: { start: number; end: number }) => {
        starts.push(input.start);
        if (starts.length === 1) afterFirstStart();
        return {
          ok: true as const,
          handle: `h.${input.start}`,
          videoId: 'dQw4w9WgXcQ',
          start: input.start,
          end: input.end,
        };
      }),
      requestVideoStatus: jest.fn(async (input: { handle: string }) => {
        statuses.push(input.handle);
        return { ok: true as const, status: 'completed' as const, observations: [observation()] };
      }),
    };
  }

  it('stops later starts when consent is withdrawn after a start and still polls the clip already started', async () => {
    const starts: number[] = [];
    const statuses: string[] = [];
    let consent: 'granted' | null = 'granted';
    const result = await startVideoAnalysis({
      session: openClips(),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => consent,
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: startedClip(starts, statuses, () => {
        consent = null;
      }),
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(starts).toEqual([0]);
    expect(statuses).toEqual(['h.0']);
    expect(result.type).toBe('review');
  });

  it('stops later starts when consent is revoked during the run even if the stored value is still granted', async () => {
    const starts: number[] = [];
    const statuses: string[] = [];
    const result = await startVideoAnalysis({
      session: openClips(),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: startedClip(starts, statuses, () => {
        revokeVideoAnalysisConsent();
      }),
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(starts).toEqual([0]);
    expect(statuses).toEqual(['h.0']);
    expect(result.type).toBe('review');
  });

  it('starts clips before the title promise settles and keeps that title on the review', async () => {
    let titleSettled = false;
    let resolveTitle: (value: string | null) => void = () => undefined;
    const pendingTitle = new Promise<string | null>((resolve) => {
      resolveTitle = (value) => {
        titleSettled = true;
        resolve(value);
      };
    });
    const requestVideoStart = jest.fn(async () => {
      expect(titleSettled).toBe(false);
      return {
        ok: true as const,
        handle: 'h.0',
        videoId: 'dQw4w9WgXcQ',
        start: 0,
        end: 30,
      };
    });
    const running = startVideoAnalysis({
      session: session({
        clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
      }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      pendingTitle,
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: {
        requestVideoStart,
        requestVideoStatus: async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    for (let i = 0; i < 40 && requestVideoStart.mock.calls.length === 0; i += 1) await tick(5);
    expect(requestVideoStart).toHaveBeenCalledTimes(1);
    expect(titleSettled).toBe(false);
    resolveTitle('星空シチュー');
    const result = await running;
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.title).toBe('星空シチュー');
    expect(JSON.stringify(review?.draft)).not.toContain('秘密の粉');
    expect(review?.draft.materials).toEqual([]);
    clearVideoReviewSession();
  });

  it('keeps a title already stored on the session when resume has no held title', async () => {
    const result = await startVideoAnalysis({
      session: session({ title: '星空シチュー' }),
      token: 'device-token',
      title: null,
      mode: 'resume',
      readConsent: async () => 'granted',
      pendingTitle: Promise.resolve('別の題'),
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    expect(readVideoReviewSession(result.reviewId)?.title).toBe('星空シチュー');
    clearVideoReviewSession();
  });

  it('leaves the review title empty when the title fetch fails and still builds the review', async () => {
    const pendingTitle = Promise.reject(new Error('timeout'));
    const result = await startVideoAnalysis({
      session: session({
        clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
      }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      pendingTitle,
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: {
        requestVideoStart: jest.fn(async () => ({
          ok: true as const,
          handle: 'h.0',
          videoId: 'dQw4w9WgXcQ',
          start: 0,
          end: 30,
        })),
        requestVideoStatus: async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    expect(readVideoReviewSession(result.reviewId)?.title ?? null).toBeNull();
    clearVideoReviewSession();
  });

  it('does not start after revoke while readConsent is still granted, until the saved grant is noted', async () => {
    revokeVideoAnalysisConsent();
    const requestVideoStart = jest.fn(async () => ({
      ok: true as const,
      handle: 'h.0',
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
    }));
    const blocked = await startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      startSpacingMs: 0,
      client: { requestVideoStart, requestVideoStatus: jest.fn() },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(blocked).toEqual({
      type: 'error',
      message: '動画の解析に同意していないため、始めません。',
      canResume: false,
    });
    expect(noteVideoAnalysisConsentGranted(videoAnalysisConsentGate() - 1)).toBe(false);
    expect(videoAnalysisConsentRevoked()).toBe(true);
    const stillBlocked = await startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      startSpacingMs: 0,
      client: { requestVideoStart, requestVideoStatus: jest.fn() },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(stillBlocked.type).toBe('error');
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(noteVideoAnalysisConsentGranted(videoAnalysisConsentGate())).toBe(true);
    const started = await startVideoAnalysis({
      session: session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: {
        requestVideoStart,
        requestVideoStatus: async () => ({
          ok: true as const,
          status: 'completed' as const,
          observations: [observation()],
        }),
      },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(requestVideoStart).toHaveBeenCalledTimes(1);
    expect(started.type).toBe('review');
    clearVideoReviewSession();
  });

  it('names consent as the reason when no clip finished, instead of a generic failure', async () => {
    let reads = 0;
    const requestVideoStart = jest.fn();
    const result = await startVideoAnalysis({
      session: openClips(),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => {
        reads += 1;
        return reads === 1 ? 'granted' : null;
      },
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: { requestVideoStart, requestVideoStatus: jest.fn() },
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(reads).toBeGreaterThan(1);
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'failed',
      message: CONSENT_REVOKED_REMAINING_JA,
      canResume: false,
    });
  });

  it('puts the consent notice and the unstarted range on the review, and keeps the incomplete gate', async () => {
    const starts: number[] = [];
    const statuses: string[] = [];
    let consent: 'granted' | null = 'granted';
    const result = await startVideoAnalysis({
      session: openClips(),
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => consent,
      startSpacingMs: 0,
      pollIntervalMs: 1,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      client: startedClip(starts, statuses, () => {
        consent = null;
      }),
      nowMs: () => Date.now(),
      sleep: async () => undefined,
    });
    expect(starts).toEqual([0]);
    expect(result.type).toBe('review');
    if (result.type !== 'review') return;
    expect(result.notice).toBe(CONSENT_REVOKED_REMAINING_JA);
    const review = readVideoReviewSession(result.reviewId);
    expect(review?.notice).toBe(CONSENT_REVOKED_REMAINING_JA);
    expect(review?.failedClips).toEqual([{ start: 20, end: 40, reasonJa: CONSENT_REVOKED_CLIP_JA }]);
    expect(review?.draft.coverage.complete).toBe(false);
    expect(review?.draft.coverage.unprocessed).toEqual([[20, 40]]);
    expect(review?.draft.coverage.processed).toEqual([[0, 20]]);
    const gate = canConfirm(initReviewState(review!.draft), Date.now());
    expect(gate.reasons.map((reason) => reason.code)).toContain('coverage_incomplete');
    expect(gate.ok).toBe(false);
    clearVideoReviewSession();
  });
});


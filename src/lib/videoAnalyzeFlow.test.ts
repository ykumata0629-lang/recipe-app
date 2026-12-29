import type { ExtractedDraft } from '@/src/shared/extract/types';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';

import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';

import type { VideoStartResult, VideoStatusResult } from './videoAnalyzeClient';
import {
  buildReconcileInput,
  clipFailureReasonJa,
  coverageFromClipResults,
  createRequestBudget,
  descriptionLinesFromDraft,
  formatVideoAnalyzeProgress,
  MIN_ROUND_GAP_MS,
  REQUEST_BUDGET_LIMIT,
  REQUEST_BUDGET_WINDOW_MS,
  resetRequestBudgetForTests,
  runClips,
  VIDEO_START_SPACING_MS,
  startFailureNotice,
  STATUS_RATE_LIMITED_JA,
  STATUS_SPACING_MS,
  shouldOfferVideoAnalysis,
  videoAnalyzeStageHint,
  VideoPollStoppedError,
} from './videoAnalyzeFlow';
import { waitUntilPollOrForeground, type PollActivity } from './videoAnalyzePollWait';
import {
  clearVideoAnalyzeSession,
  clipCanRefetch,
  flushVideoAnalyzeSessionStore,
  forgetVideoAnalyzeSessionMemoryForTests,
  hydrateVideoAnalyzeSession,
  isSessionResumable,
  putVideoAnalyzeSession,
  readVideoAnalyzeSession,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

function draft(): ExtractedDraft {
  return {
    title: '架空',
    description: null,
    servings: null,
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    totalMinutes: null,
    ingredients: [
      { name: '架空塩', quantity: 1, unit: 'g', note: '少々', raw: '架空塩 少々' },
      { name: '架空水', quantity: 200, unit: 'ml', note: null, raw: '架空水 200ml' },
      { name: '架空胡椒', quantity: null, unit: null, note: '  ', raw: '架空胡椒' },
      { name: '  ', quantity: 1, unit: '個', note: null, raw: '' },
    ],
    steps: [],
    provenance: null,
  };
}

describe('shouldOfferVideoAnalysis', () => {
  it('offers analysis only for a public YouTube video URL', () => {
    expect(shouldOfferVideoAnalysis('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
    expect(shouldOfferVideoAnalysis('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
    expect(shouldOfferVideoAnalysis('https://www.youtube.com/channel/UC123')).toBe(false);
    expect(shouldOfferVideoAnalysis('https://example.com/recipe')).toBe(false);
  });
});

describe('videoAnalyzeFlow helpers', () => {
  it('copies description amounts and forces a null video expiry', () => {
    expect(descriptionLinesFromDraft(draft())).toEqual([
      { name: '架空塩', amountText: '少々', group: null },
      { name: '架空水', amountText: '200ml', group: null },
      { name: '架空胡椒', amountText: null, group: null },
    ]);
    const coverage = coverageFromClipResults(
      [
        { start: 0, end: 30, status: 'completed' },
        { start: 20, end: 40, status: 'failed' },
        { start: 30, end: 50, status: 'cancelled' },
        { start: 40, end: 60, status: 'timeout' },
      ],
      90,
    );
    expect(coverage).toEqual({
      processed: [[0, 30]],
      failed: [
        [20, 40],
        [30, 50],
        [40, 60],
      ],
      durationSec: 90,
    });
    const input = buildReconcileInput({
      observations: [],
      coverage,
      videoMeta: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: null },
      description: {
        lines: descriptionLinesFromDraft(draft()),
        meta: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
      },
    });
    expect(input.video?.meta.expiresAt).toBeNull();
    expect(reconcileDraft(input).provenance.video?.expiresAt).toBeNull();
  });
});

describe('runClips', () => {
  beforeEach(() => {
    resetRequestBudgetForTests();
  });

  it('starts every clip before polling, resumes from a known id, and records a failed start', async () => {
    const calls: string[] = [];
    let now = 1_000;
    const client = {
      requestVideoStart: async (input: { start: number }): Promise<VideoStartResult> => {
        calls.push(`start:${input.start}`);
        if (input.start === 20) return { ok: false, code: 'gemini_error', message: '動画解析に失敗しました' };
        return { ok: true, handle: `id.${input.start}.ok`, videoId: 'dQw4w9WgXcQ', start: input.start, end: input.start + 20 };
      },
      requestVideoStatus: async (input: { handle: string; start: number }): Promise<VideoStatusResult> => {
        calls.push(`status:${input.handle}`);
        if (input.start === 0 && calls.filter((item) => item === 'status:id.0.ok').length === 1) {
          return { ok: true, status: 'in_progress' };
        }
        if (input.handle === 'id.0.ok') {
          return {
            ok: true,
            status: 'completed',
            observations: [
              {
                kind: 'step',
                text: '切る',
                amountText: null,
                group: null,
                absSec: 3,
                evidence: 'audio',
                clipId: '0-20',
                provenance: 'in_process',
              },
            ],
          };
        }
        return { ok: true, status: 'failed', errorCode: 'gemini_failed' };
      },
    };

    const initial: VideoAnalyzeSession = {
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: '2026-06-01T00:00:00.000Z',
      clips: [
        { start: 0, end: 20, handle: null, status: 'unpolled' },
        { start: 20, end: 40, handle: null, status: 'unpolled' },
      ],
    };
    const saved: VideoAnalyzeSession[] = [];
    const first = await runClips({
      session: initial,
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client,
      nowMs: () => now,
      sleep: async () => {
        now += 8000;
      },
      onSession: (session) => {
        saved.push(session);
        putVideoAnalyzeSession(session);
      },
      giveUpMs: 60_000,
    });

    expect(calls).toEqual(['start:0', 'start:20', 'status:id.0.ok', 'status:id.0.ok']);
    expect(saved[0]?.clips[0]?.handle).toBe('id.0.ok');
    expect(JSON.stringify(saved).includes('切る')).toBe(false);
    expect(first.clips[0]?.status).toBe('completed');
    expect(first.clips[0]?.observations).toHaveLength(1);
    expect(first.clips[1]?.status).toBe('start_failed');
    expect(first.session.clips[1]?.status).toBe('failed');
    expect(first.session.clips[1]?.handle).toBeNull();

    const resumeCalls: string[] = [];
    const resumed = await runClips({
      session: {
        ...first.session,
        clips: [
          { start: 0, end: 20, handle: 'id.0.ok', status: 'unpolled' },
          { start: 20, end: 40, handle: 'id.20.ok', status: 'in_progress' },
        ],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async () => {
          resumeCalls.push('start');
          return { ok: false, code: 'gemini_error', message: 'no' };
        },
        requestVideoStatus: async (input) => {
          resumeCalls.push(`status:${input.handle}`);
          if (input.handle === 'id.0.ok') {
            return {
              ok: true,
              status: 'completed',
              observations: [
                {
                  kind: 'step',
                  text: '再取得',
                  amountText: null,
                  group: null,
                  absSec: 1,
                  evidence: 'onscreen',
                  clipId: '0-20',
                  provenance: 'in_process',
                },
              ],
            };
          }
          return { ok: true, status: 'failed', errorCode: 'gemini_failed' };
        },
      },
      nowMs: () => now,
      sleep: async () => {
        now += 8000;
      },
      onSession: () => undefined,
    });
    expect(resumeCalls).toEqual(['status:id.0.ok', 'status:id.20.ok']);
    expect(resumed.clips[0]?.observations[0]?.text).toBe('再取得');
    expect(resumed.clips[1]).toMatchObject({ status: 'failed', handle: 'id.20.ok', errorCode: 'gemini_failed' });
    expect(JSON.stringify(resumed.session).includes('再取得')).toBe(false);
  });

  it('polls on the interval while active, and immediately when the app returns to the foreground', async () => {
    let listener: ((next: PollActivity) => void) | null = null;
    let now = 0;
    const timers: { at: number; cb: () => void; cancelled: boolean }[] = [];
    const sleep = (ms: number) =>
      waitUntilPollOrForeground(ms, {
        subscribeActivity(next) {
          listener = next;
          return () => {
            if (listener === next) listener = null;
          };
        },
        schedule(callback, delay) {
          const timer = { at: now + delay, cb: callback, cancelled: false };
          timers.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
      });
    const advance = async (ms: number) => {
      now += ms;
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= now);
      for (const timer of due) timer.cancelled = true;
      for (const timer of due) timer.cb();
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
    };
    let polls = 0;
    const run = runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: new Date().toISOString(),
        clips: [{ start: 0, end: 30, handle: 'already-open', status: 'in_progress' }],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async () => ({ ok: false, code: 'gemini_error', message: '動画解析に失敗しました' }),
        requestVideoStatus: async (): Promise<VideoStatusResult> => {
          polls += 1;
          if (polls < 3) return { ok: true, status: 'in_progress' };
          return {
            ok: true,
            status: 'completed',
            observations: [
              {
                kind: 'step',
                text: '切る',
                amountText: null,
                group: null,
                absSec: 1,
                evidence: 'audio',
                clipId: '0-30',
                provenance: 'in_process',
              },
            ],
          };
        },
      },
      nowMs: () => 5_000,
      sleep,
      onSession: () => undefined,
      pollIntervalMs: 8000,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      giveUpMs: 60_000,
    });

    for (let i = 0; i < 20 && polls < 1; i += 1) await Promise.resolve();
    expect(polls).toBe(1);
    // Let the awaited session write settle so the poll gap is scheduled at t=0.
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    listener?.('background');
    await Promise.resolve();
    expect(polls).toBe(1);
    await advance(7999);
    expect(polls).toBe(1);
    await advance(1);
    expect(polls).toBe(2);

    listener?.('background');
    listener?.('active');
    for (let i = 0; i < 20 && polls < 3; i += 1) await Promise.resolve();
    expect(polls).toBe(3);
    await run;
  });

  it('does not start or poll clips that already failed or were cancelled', async () => {
    const calls: string[] = [];
    const result = await runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: new Date().toISOString(),
        clips: [
          { start: 0, end: 20, handle: 'id.0.failed', status: 'failed' },
          { start: 20, end: 40, handle: 'id.20.cancelled', status: 'cancelled' },
          { start: 40, end: 60, handle: null, status: 'failed' },
          { start: 60, end: 80, handle: 'id.60.open', status: 'in_progress' },
        ],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async () => {
          calls.push('start');
          return { ok: false, code: 'gemini_error', message: '動画解析に失敗しました' };
        },
        requestVideoStatus: async (input) => {
          calls.push(`status:${input.start}`);
          return {
            ok: true,
            status: 'completed',
            observations: [
              {
                kind: 'step',
                text: '切る',
                amountText: null,
                group: null,
                absSec: 1,
                evidence: 'audio',
                clipId: '60-80',
                provenance: 'in_process',
              },
            ],
          };
        },
      },
      nowMs: () => 1_000,
      sleep: async () => undefined,
      onSession: () => undefined,
    });
    expect(calls).toEqual(['status:60']);
    expect(result.clips[0]).toMatchObject({ status: 'failed', handle: 'id.0.failed', observations: [] });
    expect(result.clips[1]).toMatchObject({ status: 'cancelled', handle: 'id.20.cancelled', observations: [] });
    expect(result.clips[2]).toMatchObject({ status: 'failed', handle: null, observations: [] });
    expect(result.clips[3]?.status).toBe('completed');
    expect(result.session.clips[0]?.status).toBe('failed');
    expect(result.session.clips[2]?.handle).toBeNull();
  });

  describe('resume and stale handles', () => {
    const base = {
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: new Date().toISOString(),
    };
    const completedStatus = async (): Promise<VideoStatusResult> => ({
      ok: true,
      status: 'completed',
      observations: [],
    });

    it('never calls start on resume and reports unstarted clips as not_started', async () => {
      const requestVideoStart = jest.fn(async (): Promise<VideoStartResult> => ({
        ok: true,
        handle: 'must-not-start',
        videoId: 'dQw4w9WgXcQ',
        start: 30,
        end: 60,
      }));
      const requestVideoStatus = jest.fn(completedStatus);
      const result = await runClips({
        session: {
          ...base,
          clips: [
            { start: 0, end: 30, handle: 'stored-handle', status: 'in_progress' },
            { start: 30, end: 60, handle: null, status: 'unpolled' },
          ],
        },
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: { requestVideoStart, requestVideoStatus },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: () => undefined,
        allowStart: false,
      });
      expect(requestVideoStart).not.toHaveBeenCalled();
      expect(requestVideoStatus).toHaveBeenCalledTimes(1);
      expect(result.clips.map((clip) => clip.status)).toEqual(['completed', 'not_started']);
      expect(result.session.clips[1]).toEqual({ start: 30, end: 60, handle: null, status: 'unpolled' });
    });

    it.each(['invalid_handle', 'expired_handle'])(
      'marks the clip failed after one %s poll instead of polling until give-up',
      async (code) => {
        const requestVideoStatus = jest.fn(async (): Promise<VideoStatusResult> => ({
          ok: false,
          code,
          message: '取得に失敗しました',
        }));
        const sleep = jest.fn(async () => undefined);
        const result = await runClips({
          session: { ...base, clips: [{ start: 0, end: 30, handle: 'stale-handle', status: 'in_progress' }] },
          token: 'device-token',
          youtubeConsent: true,
          geminiConsent: true,
          client: { requestVideoStart: jest.fn(), requestVideoStatus },
          nowMs: () => 0,
          sleep,
          onSession: () => undefined,
          allowStart: false,
        });
        expect(requestVideoStatus).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(result.clips[0]).toMatchObject({ status: 'failed', errorCode: code });
        expect(result.session.clips[0]).toMatchObject({ status: 'failed', reason: code });
      },
    );

    it.each(['invalid_clip', 'invalid_interaction'])(
      'keeps polling after one %s and fails only after the same code repeats',
      async (code) => {
        const requestVideoStatus = jest.fn(async (): Promise<VideoStatusResult> => ({
          ok: false,
          code,
          message: '取得に失敗しました',
        }));
        const result = await runClips({
          session: { ...base, clips: [{ start: 0, end: 30, handle: 'stale-handle', status: 'in_progress' }] },
          token: 'device-token',
          youtubeConsent: true,
          geminiConsent: true,
          client: { requestVideoStart: jest.fn(), requestVideoStatus },
          nowMs: () => 0,
          sleep: async () => undefined,
          onSession: () => undefined,
          allowStart: false,
          giveUpMs: 60_000,
          pollIntervalMs: 1,
          statusSpacingMs: 0,
          minRoundGapMs: 0,
        });
        expect(requestVideoStatus).toHaveBeenCalledTimes(2);
        expect(result.clips[0]).toMatchObject({ status: 'failed', errorCode: code });
        expect(result.session.clips[0]).toMatchObject({ status: 'failed', reason: code });
      },
    );

    it('does not fail a clip when one invalid_interaction is followed by completion', async () => {
      let polls = 0;
      const result = await runClips({
        session: { ...base, clips: [{ start: 0, end: 30, handle: 'stale-handle', status: 'in_progress' }] },
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: jest.fn(),
          requestVideoStatus: async () => {
            polls += 1;
            if (polls === 1) return { ok: false, code: 'invalid_interaction', message: '解析IDが不正です' };
            return { ok: true, status: 'completed', observations: [] };
          },
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: () => undefined,
        allowStart: false,
        giveUpMs: 60_000,
        pollIntervalMs: 1,
        statusSpacingMs: 0,
        minRoundGapMs: 0,
      });
      expect(polls).toBe(2);
      expect(result.clips[0]?.status).toBe('completed');
      expect(result.session.clips[0]?.reason).toBeUndefined();
    });

    it('restarts the soft-dead count when the code changes', async () => {
      const codes = ['invalid_clip', 'invalid_interaction', 'invalid_interaction'];
      let polls = 0;
      const result = await runClips({
        session: { ...base, clips: [{ start: 0, end: 30, handle: 'stale-handle', status: 'in_progress' }] },
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: jest.fn(),
          requestVideoStatus: async () => {
            const code = codes[polls] ?? 'invalid_interaction';
            polls += 1;
            return { ok: false, code, message: '取得に失敗しました' };
          },
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: () => undefined,
        allowStart: false,
        giveUpMs: 60_000,
        pollIntervalMs: 1,
        statusSpacingMs: 0,
        minRoundGapMs: 0,
      });
      expect(polls).toBe(3);
      expect(result.clips[0]).toMatchObject({ status: 'failed', errorCode: 'invalid_interaction' });
    });

    it('stops on a rejected token and keeps the handle for a later resume', async () => {
      const seen: VideoAnalyzeSession[] = [];
      const run = runClips({
        session: { ...base, clips: [{ start: 0, end: 30, handle: 'kept-handle', status: 'in_progress' }] },
        token: 'wrong-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: jest.fn(),
          requestVideoStatus: jest.fn(async (): Promise<VideoStatusResult> => ({
            ok: false,
            code: 'unauthorized',
            message: '取り込みサーバーがトークンを拒否しました',
          })),
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: (next) => {
          seen.push(next);
        },
        allowStart: false,
      });
      await expect(run).rejects.toBeInstanceOf(VideoPollStoppedError);
      await expect(run).rejects.toThrow('取り込みサーバーがトークンを拒否しました');
      expect(seen.every((next) => next.clips[0]?.status !== 'failed')).toBe(true);
    });

    it('waits for the session write with the new handle before the first poll', async () => {
      const order: string[] = [];
      await runClips({
        session: { ...base, clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] },
        allowStart: true,
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: async () => ({
            ok: true,
            handle: 'new-handle',
            videoId: 'dQw4w9WgXcQ',
            start: 0,
            end: 30,
          }),
          requestVideoStatus: async () => {
            order.push('poll');
            return { ok: true, status: 'completed', observations: [] };
          },
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: async (next) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
          if (next.clips[0]?.handle === 'new-handle' && next.clips[0].status === 'unpolled') order.push('stored');
        },
      });
      expect(order).toEqual(['stored', 'poll']);
    });

    it('does not start a clip when allowStart is omitted', async () => {
      const requestVideoStart = jest.fn();
      const result = await runClips({
        session: { ...base, clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] },
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: { requestVideoStart, requestVideoStatus: jest.fn() },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: () => undefined,
      });
      expect(requestVideoStart).not.toHaveBeenCalled();
      expect(result.clips[0]?.status).toBe('not_started');
    });

    it('stops on quota_exhausted and keeps the handle instead of polling until give-up', async () => {
      const requestVideoStatus = jest.fn(async (): Promise<VideoStatusResult> => ({
        ok: false,
        code: 'quota_exhausted',
        message: '無料枠の上限に達しました',
      }));
      await expect(
        runClips({
          session: { ...base, clips: [{ start: 0, end: 30, handle: 'quota-handle', status: 'in_progress' }] },
          token: 'device-token',
          youtubeConsent: true,
          geminiConsent: true,
          client: { requestVideoStart: jest.fn(), requestVideoStatus },
          nowMs: () => 0,
          sleep: async () => undefined,
          onSession: () => undefined,
        }),
      ).rejects.toBeInstanceOf(VideoPollStoppedError);
      expect(requestVideoStatus).toHaveBeenCalledTimes(1);
    });

    it('leaves a not_started clip as an unprocessed gap in coverage', () => {
      const coverage = coverageFromClipResults(
        [
          { start: 0, end: 30, status: 'completed' },
          { start: 30, end: 60, status: 'not_started' },
        ],
        60,
      );
      expect(coverage).toEqual({ processed: [[0, 30]], failed: [], durationSec: 60 });
    });
  });

  function fourClips(): VideoAnalyzeSession {
    return {
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: '2026-06-01T00:00:00.000Z',
      durationSec: 80,
      clips: [0, 20, 40, 60].map((start) => ({
        start,
        end: start + 20,
        handle: null,
        status: 'unpolled' as const,
      })),
    };
  }

  function step(text: string, absSec: number) {
    return {
      kind: 'step' as const,
      text,
      amountText: null,
      group: null,
      absSec,
      evidence: 'audio' as const,
      clipId: 'clip',
      provenance: 'in_process' as const,
    };
  }

  it('stores each handle before the next start, and polls only after every start', async () => {
    const events: string[] = [];
    let releasePersist: (() => void) | null = null;
    const run = runClips({
      session: fourClips(),
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async (input) => {
          events.push(`start:${input.start}`);
          return {
            ok: true,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          };
        },
        requestVideoStatus: async (input) => {
          events.push(`status:${input.handle}`);
          return { ok: true, status: 'completed', observations: [] };
        },
      },
      nowMs: () => 0,
      sleep: async () => undefined,
      statusSpacingMs: 0,
      startSpacingMs: 0,
      onSession: async (session) => {
        const handles = session.clips.filter((clip) => clip.handle);
        const onlyFresh = handles.length > 0 && handles.every((clip) => clip.status === 'unpolled');
        if (!onlyFresh) return;
        const label = session.clips.map((clip) => clip.handle ?? '-').join(',');
        events.push(`wait:${label}`);
        await new Promise<void>((resolve) => {
          releasePersist = () => {
            events.push(`stored:${label}`);
            resolve();
          };
        });
      },
    });

    for (let nth = 1; nth <= 4; nth += 1) {
      for (let i = 0; i < 40 && !releasePersist; i += 1) await Promise.resolve();
      expect(events.filter((item) => item.startsWith('status:'))).toEqual([]);
      expect(events.filter((item) => item.startsWith('start:'))).toHaveLength(nth);
      const release = releasePersist;
      expect(release).toEqual(expect.any(Function));
      releasePersist = null;
      release?.();
      for (let i = 0; i < 40; i += 1) await Promise.resolve();
    }

    await run;
    expect(events).toEqual([
      'start:0',
      'wait:h.0,-,-,-',
      'stored:h.0,-,-,-',
      'start:20',
      'wait:h.0,h.20,-,-',
      'stored:h.0,h.20,-,-',
      'start:40',
      'wait:h.0,h.20,h.40,-',
      'stored:h.0,h.20,h.40,-',
      'start:60',
      'wait:h.0,h.20,h.40,h.60',
      'stored:h.0,h.20,h.40,h.60',
      'status:h.0',
      'status:h.20',
      'status:h.40',
      'status:h.60',
    ]);
  });

  it.each([
    [
      'rate_limited',
      '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。',
    ],
    [
      'quota_exhausted',
      'Gemini の無料枠の上限に達したため、区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。',
    ],
    ['unauthorized', '区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。'],
  ] as const)(
    'stops later starts on %s, polls handles already opened, and leaves the tail unprocessed',
    async (code, notice) => {
      const starts: number[] = [];
      const statuses: string[] = [];
      let noticeBeforePoll = '';
      const result = await runClips({
        session: fourClips(),
        allowStart: true,
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: async (input) => {
            starts.push(input.start);
            if (input.start === 40) return { ok: false, code, message: '開始できません' };
            return {
              ok: true,
              handle: `h.${input.start}`,
              videoId: 'dQw4w9WgXcQ',
              start: input.start,
              end: input.end,
            };
          },
          requestVideoStatus: async (input) => {
            statuses.push(input.handle);
            return { ok: true, status: 'completed', observations: [step('切る', input.start + 1)] };
          },
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        statusSpacingMs: 0,
        startSpacingMs: 0,
        onSession: (session) => {
          if (!noticeBeforePoll && session.notice) noticeBeforePoll = session.notice;
        },
      });
      expect(starts).toEqual([0, 20, 40]);
      expect(statuses).toEqual(['h.0', 'h.20']);
      expect(result.clips.map((clip) => clip.status)).toEqual([
        'completed',
        'completed',
        'start_failed',
        'not_started',
      ]);
      expect(result.clips[2]).toMatchObject({ errorCode: code, handle: null, observations: [] });
      expect(result.session.clips[2]).toEqual({ start: 40, end: 60, handle: null, status: 'failed', reason: code });
      expect(result.session.clips[3]).toEqual({ start: 60, end: 80, handle: null, status: 'unpolled' });
      expect(result.notice).toBe(notice);
      expect(noticeBeforePoll).toBe(notice);
      expect(JSON.stringify(result.session).includes('切る')).toBe(false);
      const coverage = coverageFromClipResults(result.clips, 80);
      expect(coverage).toEqual({
        processed: [
          [0, 20],
          [20, 40],
        ],
        failed: [],
        durationSec: 80,
      });
      const draft = reconcileDraft(
        buildReconcileInput({
          observations: result.clips.flatMap((clip) => clip.observations),
          coverage,
          videoMeta: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: null },
        }),
      );
      expect(draft.coverage.unprocessed).toEqual([[40, 80]]);
    },
  );

  it('names a single clip when only that start fails', async () => {
    const starts: number[] = [];
    const result = await runClips({
      session: fourClips(),
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async (input) => {
          starts.push(input.start);
          if (input.start === 60) return { ok: false, code: 'timeout', message: '取得がタイムアウトしました' };
          return { ok: true, handle: `h.${input.start}`, videoId: 'dQw4w9WgXcQ', start: input.start, end: input.end };
        },
        requestVideoStatus: async () => ({ ok: true, status: 'completed', observations: [] }),
      },
      nowMs: () => 0,
      sleep: async () => undefined,
      statusSpacingMs: 0,
      startSpacingMs: 0,
      onSession: () => undefined,
    });
    expect(starts).toEqual([0, 20, 40, 60]);
    expect(result.notice).toBe(
      '区間 4 は解析を始められませんでした。始められた区間だけで下書きを作ります。',
    );
    expect(result.clips.map((clip) => clip.status)).toEqual(['completed', 'completed', 'completed', 'start_failed']);
  });

  it('resume polls stored handles and never starts the clip that has none', async () => {
    const requestVideoStart = jest.fn();
    const polls: number[] = [];
    const result = await runClips({
      session: {
        ...fourClips(),
        clips: [
          { start: 0, end: 20, handle: 'h.0', status: 'in_progress' },
          { start: 20, end: 40, handle: 'h.20', status: 'unpolled' },
          { start: 40, end: 60, handle: 'h.40', status: 'completed' },
          { start: 60, end: 80, handle: null, status: 'unpolled' },
        ],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart,
        requestVideoStatus: async (input) => {
          polls.push(input.start);
          return { ok: true, status: 'completed', observations: [step('再取得', input.start)] };
        },
      },
      nowMs: () => 0,
      sleep: async () => undefined,
      onSession: () => undefined,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(polls).toEqual([0, 20, 40]);
    expect(result.clips.map((clip) => clip.status)).toEqual(['completed', 'completed', 'completed', 'not_started']);
    expect(result.session.clips[3]).toEqual({ start: 60, end: 80, handle: null, status: 'unpolled' });
  });

  it('ends a backgrounded poll wait on foreground and then polls every pending handle', async () => {
    let listener: ((next: PollActivity) => void) | null = null;
    const sleep = (ms: number) =>
      waitUntilPollOrForeground(ms, {
        subscribeActivity(next) {
          listener = next;
          return () => {
            if (listener === next) listener = null;
          };
        },
        schedule(callback) {
          return () => {
            void callback;
          };
        },
      });
    const polls: number[] = [];
    const requestVideoStart = jest.fn();
    const run = runClips({
      session: {
        ...fourClips(),
        clips: [
          { start: 0, end: 20, handle: 'h.0', status: 'in_progress' },
          { start: 20, end: 40, handle: 'h.20', status: 'in_progress' },
          { start: 40, end: 60, handle: 'h.40', status: 'unpolled' },
        ],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart,
        requestVideoStatus: async (input) => {
          polls.push(input.start);
          if (polls.filter((start) => start === input.start).length === 1) {
            return { ok: true, status: 'in_progress' };
          }
          return { ok: true, status: 'completed', observations: [] };
        },
      },
      nowMs: () => 0,
      sleep,
      onSession: () => undefined,
      pollIntervalMs: 60_000,
      statusSpacingMs: 60_000,
      minRoundGapMs: 0,
      giveUpMs: 1_000_000,
    });

    for (let i = 0; i < 50 && polls.length < 3; i += 1) await Promise.resolve();
    expect(polls).toEqual([0, 20, 40]);
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    expect(polls).toHaveLength(3);
    listener?.('background');
    await Promise.resolve();
    expect(polls).toHaveLength(3);
    listener?.('active');
    for (let i = 0; i < 50 && polls.length < 6; i += 1) await Promise.resolve();
    expect(polls).toEqual([0, 20, 40, 0, 20, 40]);
    expect(requestVideoStart).not.toHaveBeenCalled();
    await run;
  });

  it('waits max(poll interval, pending count times spacing) between rounds', async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const pendingThenDone = (starts: number[]) => {
      const seen = new Map<number, number>();
      return async (input: { start: number }): Promise<VideoStatusResult> => {
        const count = (seen.get(input.start) ?? 0) + 1;
        seen.set(input.start, count);
        if (count === 1 && starts.includes(input.start)) return { ok: true, status: 'in_progress' };
        return { ok: true, status: 'completed', observations: [] };
      };
    };
    const baseRun = {
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      nowMs: () => 0,
      sleep,
      onSession: () => undefined,
      giveUpMs: 1_000_000,
      minRoundGapMs: 0,
    };
    const handled = (starts: number[]): VideoAnalyzeSession => ({
      ...fourClips(),
      clips: starts.map((start) => ({
        start,
        end: start + 20,
        handle: `h.${start}`,
        status: 'in_progress' as const,
      })),
    });

    await runClips({
      ...baseRun,
      session: handled([0, 20, 40]),
      client: { requestVideoStart: jest.fn(), requestVideoStatus: pendingThenDone([0, 20, 40]) },
      pollIntervalMs: 8_000,
      statusSpacingMs: 20_000,
    });
    expect(STATUS_SPACING_MS).toBe(20_000);
    expect(sleeps).toEqual([60_000]);

    sleeps.length = 0;
    await runClips({
      ...baseRun,
      session: handled([0]),
      client: { requestVideoStart: jest.fn(), requestVideoStatus: pendingThenDone([0]) },
      pollIntervalMs: 8_000,
      statusSpacingMs: 20_000,
    });
    expect(sleeps).toEqual([20_000]);

    sleeps.length = 0;
    await runClips({
      ...baseRun,
      session: handled([0]),
      client: { requestVideoStart: jest.fn(), requestVideoStatus: pendingThenDone([0]) },
      pollIntervalMs: 30_000,
      statusSpacingMs: 20_000,
    });
    expect(sleeps).toEqual([30_000]);

    sleeps.length = 0;
    await runClips({
      ...baseRun,
      session: handled([0]),
      client: { requestVideoStart: jest.fn(), requestVideoStatus: pendingThenDone([]) },
      pollIntervalMs: 8_000,
      statusSpacingMs: 20_000,
    });
    expect(sleeps).toEqual([]);

    sleeps.length = 0;
    let now = 0;
    let slowPolls = 0;
    await runClips({
      ...baseRun,
      session: handled([0, 20, 40]),
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async (input) => {
          if (input.start !== 0) return { ok: true, status: 'completed', observations: [] };
          slowPolls += 1;
          if (slowPolls < 3) return { ok: true, status: 'in_progress' };
          return { ok: true, status: 'completed', observations: [] };
        },
      },
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      pollIntervalMs: 8_000,
      statusSpacingMs: 20_000,
      giveUpMs: 1_000_000,
    });
    // Three status calls went out. One clip stayed open. The gap uses 3, not 1.
    expect(sleeps[0]).toBe(60_000);
  });

  it('keeps clip order when a later clip finishes first, and times out the one still open', async () => {
    let now = 0;
    const result = await runClips({
      session: {
        ...fourClips(),
        clips: [
          { start: 0, end: 20, handle: 'slow', status: 'in_progress' },
          { start: 20, end: 40, handle: 'fast', status: 'in_progress' },
        ],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async (input) => {
          if (input.handle === 'fast') {
            return { ok: true, status: 'completed', observations: [step('先', 21)] };
          }
          return { ok: true, status: 'in_progress' };
        },
      },
      nowMs: () => now,
      sleep: async () => {
        now = 1_000;
      },
      pollIntervalMs: 50,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      giveUpMs: 1_000,
      onSession: () => undefined,
    });
    expect(result.clips.map((clip) => clip.status)).toEqual(['timeout', 'completed']);
    expect(result.clips[0]).toMatchObject({ errorCode: 'timeout', handle: 'slow', observations: [] });
    expect(result.clips[1]?.observations[0]?.text).toBe('先');
    expect(result.session.clips[0]).toMatchObject({ status: 'in_progress', handle: 'slow' });
    expect(result.session.clips[0]?.reason).toBeUndefined();
    expect(clipCanRefetch(result.session.clips[0]!)).toBe(true);
    expect(result.session.clips[1]?.status).toBe('completed');
  });

  it('treats a rate_limited status as transient and polls again', async () => {
    let polls = 0;
    const result = await runClips({
      session: {
        ...fourClips(),
        clips: [{ start: 0, end: 20, handle: 'open-handle', status: 'in_progress' }],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => {
          polls += 1;
          if (polls === 1) return { ok: false, code: 'rate_limited', message: 'リクエストが多すぎます' };
          return { ok: true, status: 'completed', observations: [] };
        },
      },
      nowMs: () => 0,
      sleep: async () => undefined,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      pollIntervalMs: 10,
      giveUpMs: 60_000,
      onSession: () => undefined,
    });
    expect(polls).toBe(2);
    expect(result.clips[0]?.status).toBe('completed');
  });

  it('keeps the handle resumable when rate_limited lasts until the deadline', async () => {
    const createdAt = Date.parse('2026-06-01T00:00:00.000Z');
    let now = createdAt;
    let polls = 0;
    const result = await runClips({
      session: {
        ...fourClips(),
        createdAtIso: new Date(createdAt).toISOString(),
        clips: [{ start: 0, end: 20, handle: 'open-handle', status: 'in_progress' }],
      },
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: jest.fn(),
        requestVideoStatus: async () => {
          polls += 1;
          return { ok: false, code: 'rate_limited', message: 'リクエストが多すぎます' };
        },
      },
      nowMs: () => now,
      sleep: async () => {
        now = createdAt + 1_000;
      },
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      pollIntervalMs: 10,
      giveUpMs: 1_000,
      onSession: () => undefined,
    });
    expect(polls).toBe(2);
    expect(result.clips[0]).toMatchObject({ status: 'timeout', errorCode: 'rate_limited', handle: 'open-handle' });
    expect(result.session.clips[0]).toMatchObject({ status: 'in_progress', handle: 'open-handle' });
    expect(result.session.clips[0]?.reason).toBeUndefined();
    const kept = result.session.clips[0];
    expect(kept && clipCanRefetch(kept)).toBe(true);
    expect(isSessionResumable(result.session, now)).toBe(true);
    expect(isSessionResumable(result.session, createdAt + 24 * 60 * 60 * 1000 + 1)).toBe(false);
  });

  it('does not promise a draft when no clip could be started', async () => {
    const result = await runClips({
      session: fourClips(),
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async () => ({ ok: false, code: 'rate_limited', message: 'リクエストが多すぎます' }),
        requestVideoStatus: jest.fn(),
      },
      nowMs: () => 0,
      sleep: async () => undefined,
      statusSpacingMs: 0,
      onSession: () => undefined,
    });
    expect(result.notice).toBe(
      '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 1〜4 は解析を始められませんでした。',
    );
  });

  it('round-trips polled handles through the session store and leaves the notice out of storage', async () => {
    const store = new Map<string, string>();
    const secureGetMock = jest.mocked(secureGet);
    const secureSetMock = jest.mocked(secureSet);
    const secureDeleteMock = jest.mocked(secureDelete);
    const prevGet = secureGetMock.getMockImplementation();
    const prevSet = secureSetMock.getMockImplementation();
    const prevDelete = secureDeleteMock.getMockImplementation();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
    try {
      clearVideoAnalyzeSession();
      await flushVideoAnalyzeSessionStore();
      const seen: VideoAnalyzeSession[] = [];
      const seenCount = new Map<string, number>();
      await runClips({
        session: {
          ...fourClips(),
          createdAtIso: new Date().toISOString(),
          clips: [
            { start: 0, end: 20, handle: null, status: 'unpolled' },
            { start: 20, end: 40, handle: null, status: 'unpolled' },
          ],
        },
        allowStart: true,
        token: 'device-token',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: async (input) => ({
            ok: true,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          }),
          requestVideoStatus: async (input) => {
            const count = (seenCount.get(input.handle) ?? 0) + 1;
            seenCount.set(input.handle, count);
            if (count === 1) return { ok: true, status: 'in_progress' };
            return { ok: true, status: 'completed', observations: [step('切る', 1)] };
          },
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        statusSpacingMs: 0,
        minRoundGapMs: 0,
        startSpacingMs: 0,
        onSession: (session) => {
          seen.push(session);
          putVideoAnalyzeSession(session);
        },
      });
      const during = seen.find((session) => session.clips.every((clip) => clip.status === 'in_progress' && clip.handle));
      expect(during?.clips.map((clip) => clip.handle)).toEqual(['h.0', 'h.20']);
      clearVideoAnalyzeSession();
      await flushVideoAnalyzeSessionStore();
      const withNotice: VideoAnalyzeSession = {
        ...(during as VideoAnalyzeSession),
        notice: '区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。',
      };
      putVideoAnalyzeSession(withNotice);
      await flushVideoAnalyzeSessionStore();
      expect(readVideoAnalyzeSession()?.notice).toBe(withNotice.notice);
      expect([...store.values()].join('\n').includes('区間 3')).toBe(false);
      expect([...store.values()].join('\n').includes('切る')).toBe(false);
      expect([...store.values()].join('\n').includes('"k":"gen"')).toBe(true);
      forgetVideoAnalyzeSessionMemoryForTests();
      const hydrated = await hydrateVideoAnalyzeSession();
      expect(hydrated?.clips).toEqual(during?.clips);
      expect(hydrated?.notice).toBe(withNotice.notice);
    } finally {
      if (prevGet) secureGetMock.mockImplementation(prevGet);
      if (prevSet) secureSetMock.mockImplementation(prevSet);
      if (prevDelete) secureDeleteMock.mockImplementation(prevDelete);
      clearVideoAnalyzeSession();
      await flushVideoAnalyzeSessionStore();
    }
  });

  it('keeps one plan, six starts, and 30 minutes of polling inside 27 calls per 600s', async () => {
    expect(REQUEST_BUDGET_LIMIT).toBe(27);
    expect(REQUEST_BUDGET_WINDOW_MS).toBe(600_000);
    const windowMs = REQUEST_BUDGET_WINDOW_MS;
    const halfHourMs = 30 * 60 * 1000;
    let now = 0;
    let wokeEarly = false;
    const stamps: number[] = [0];
    const starts: number[] = [];
    const inWindow = (at: number) => stamps.filter((t) => t > at - windowMs && t <= at).length;

    const result = await runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: '2026-06-01T00:00:00.000Z',
        durationSec: 1030,
        clips: [0, 1, 2, 3, 4, 5].map((index) => ({
          start: index * 170,
          end: index * 170 + 180,
          handle: null,
          status: 'unpolled' as const,
        })),
      },
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async (input) => {
          stamps.push(now);
          starts.push(input.start);
          return {
            ok: true,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          };
        },
        requestVideoStatus: async () => {
          stamps.push(now);
          if (now >= halfHourMs) return { ok: true, status: 'completed', observations: [] };
          return { ok: true, status: 'in_progress' };
        },
      },
      nowMs: () => now,
      sleep: async (ms) => {
        if (!wokeEarly && inWindow(now) >= REQUEST_BUDGET_LIMIT) {
          wokeEarly = true;
          now += 1_000;
          return;
        }
        now += ms;
      },
      onSession: () => undefined,
      giveUpMs: 40 * 60 * 1000,
      pollIntervalMs: 8_000,
      statusSpacingMs: STATUS_SPACING_MS,
    });

    expect(starts).toEqual([0, 170, 340, 510, 680, 850]);
    expect(wokeEarly).toBe(true);
    expect(now).toBeGreaterThanOrEqual(halfHourMs);
    expect(result.clips.every((clip) => clip.status === 'completed')).toBe(true);
    expect(stamps.length).toBeGreaterThan(REQUEST_BUDGET_LIMIT);
    const sorted = [...stamps].sort((a, b) => a - b);
    let maxInWindow = 0;
    let left = 0;
    for (let right = 0; right < sorted.length; right += 1) {
      while ((sorted[right] ?? 0) - (sorted[left] ?? 0) >= windowMs) left += 1;
      maxInWindow = Math.max(maxInWindow, right - left + 1);
    }
    expect(maxInWindow).toBeLessThanOrEqual(REQUEST_BUDGET_LIMIT);
  });

  it('keeps one plan, four starts, and 30 minutes of polling inside 27 calls per 600s when sleeps wake early', async () => {
    expect(REQUEST_BUDGET_LIMIT).toBe(27);
    expect(REQUEST_BUDGET_WINDOW_MS).toBe(600_000);
    const windowMs = REQUEST_BUDGET_WINDOW_MS;
    const halfHourMs = 30 * 60 * 1000;
    let now = 0;
    let wakeTick = 0;
    let earlyWakes = 0;
    const stamps: number[] = [0];
    const inWindow = (at: number) => stamps.filter((t) => t > at - windowMs && t <= at).length;

    const result = await runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: '2026-06-01T00:00:00.000Z',
        durationSec: 80,
        clips: [0, 1, 2, 3].map((index) => ({
          start: index * 20,
          end: index * 20 + 20,
          handle: null,
          status: 'unpolled' as const,
        })),
      },
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async (input) => {
          stamps.push(now);
          return {
            ok: true,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          };
        },
        requestVideoStatus: async () => {
          stamps.push(now);
          if (now >= halfHourMs) return { ok: true, status: 'completed', observations: [] };
          return { ok: true, status: 'in_progress' };
        },
      },
      nowMs: () => now,
      sleep: async (ms) => {
        wakeTick += 1;
        if (ms > 2_000 && wakeTick % 3 !== 0) {
          earlyWakes += 1;
          now += Math.min(1_000, ms);
          return;
        }
        now += ms;
      },
      onSession: () => undefined,
      giveUpMs: 40 * 60 * 1000,
      pollIntervalMs: 8_000,
      statusSpacingMs: STATUS_SPACING_MS,
      minRoundGapMs: MIN_ROUND_GAP_MS,
    });

    expect(earlyWakes).toBeGreaterThan(10);
    expect(now).toBeGreaterThanOrEqual(halfHourMs);
    expect(result.clips.every((clip) => clip.status === 'completed')).toBe(true);
    expect(stamps.length).toBeGreaterThan(REQUEST_BUDGET_LIMIT);
    for (const at of stamps) expect(inWindow(at)).toBeLessThanOrEqual(REQUEST_BUDGET_LIMIT);
    const sorted = [...stamps].sort((a, b) => a - b);
    let maxInWindow = 0;
    let left = 0;
    for (let right = 0; right < sorted.length; right += 1) {
      while ((sorted[right] ?? 0) - (sorted[left] ?? 0) >= windowMs) left += 1;
      maxInWindow = Math.max(maxInWindow, right - left + 1);
    }
    expect(maxInWindow).toBeLessThanOrEqual(REQUEST_BUDGET_LIMIT);
  });

  it('shares the request window between a fresh run and an immediate resume', async () => {
    let now = 0;
    const sleep = async (ms: number) => {
      now += ms;
    };
    const base = {
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      nowMs: () => now,
      sleep,
      onSession: () => undefined,
      budgetLimit: 9,
      budgetWindowMs: 600_000,
      minRoundGapMs: 0,
      statusSpacingMs: 0,
      startSpacingMs: 0,
      pollIntervalMs: 1,
      giveUpMs: 60_000,
    };
    const fresh = await runClips({
      ...base,
      allowStart: true,
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: '2026-06-01T00:00:00.000Z',
        durationSec: 80,
        clips: [0, 20, 40, 60].map((start) => ({
          start,
          end: start + 20,
          handle: null,
          status: 'unpolled' as const,
        })),
      },
      client: {
        requestVideoStart: async (input) => ({
          ok: true,
          handle: `h.${input.start}`,
          videoId: 'dQw4w9WgXcQ',
          start: input.start,
          end: input.end,
        }),
        requestVideoStatus: async () => ({ ok: true, status: 'completed', observations: [] }),
      },
    });
    expect(now).toBe(0);
    expect(fresh.clips.every((clip) => clip.status === 'completed')).toBe(true);
    const resumeAt: number[] = [];
    await runClips({
      ...base,
      allowStart: false,
      session: fresh.session,
      client: {
        requestVideoStart: async () => {
          throw new Error('resume must not start');
        },
        requestVideoStatus: async () => {
          resumeAt.push(now);
          return { ok: true, status: 'completed', observations: [] };
        },
      },
    });
    expect(resumeAt).toHaveLength(4);
    expect(resumeAt[0]).toBeGreaterThanOrEqual(600_000);
  });
});

describe('video start spacing', () => {
  beforeEach(() => {
    resetRequestBudgetForTests();
  });

  it('waits between consecutive starts and not before the first or a clip that already has a handle', async () => {
    expect(VIDEO_START_SPACING_MS).toBe(12_000);
    expect(1 + 8).toBeLessThanOrEqual(REQUEST_BUDGET_LIMIT);
    expect(7 * VIDEO_START_SPACING_MS).toBeLessThan(REQUEST_BUDGET_WINDOW_MS);

    let now = 5_000;
    const startAt: number[] = [];
    const sleeps: number[] = [];
    const result = await runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: '2026-06-01T00:00:00.000Z',
        durationSec: 60,
        clips: [
          { start: 0, end: 20, handle: null, status: 'unpolled' },
          { start: 20, end: 40, handle: 'already', status: 'in_progress' },
          { start: 40, end: 60, handle: null, status: 'unpolled' },
        ],
      },
      allowStart: true,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart: async (input) => {
          startAt.push(now);
          return {
            ok: true,
            handle: `h.${input.start}`,
            videoId: 'dQw4w9WgXcQ',
            start: input.start,
            end: input.end,
          };
        },
        requestVideoStatus: async () => ({ ok: true, status: 'completed', observations: [] }),
      },
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      onSession: () => undefined,
      startSpacingMs: VIDEO_START_SPACING_MS,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      pollIntervalMs: 1,
    });

    expect(startAt).toEqual([5_000, 5_000 + VIDEO_START_SPACING_MS]);
    expect(sleeps).toEqual([VIDEO_START_SPACING_MS]);
    expect(result.clips.map((clip) => clip.status)).toEqual(['completed', 'completed', 'completed']);
  });

  it('does not sleep or start when every clip already has a handle', async () => {
    const sleeps: number[] = [];
    const requestVideoStart = jest.fn();
    await runClips({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: '2026-06-01T00:00:00.000Z',
        clips: [
          { start: 0, end: 20, handle: 'h.0', status: 'unpolled' },
          { start: 20, end: 40, handle: 'h.20', status: 'in_progress' },
        ],
      },
      allowStart: false,
      token: 'device-token',
      youtubeConsent: true,
      geminiConsent: true,
      client: {
        requestVideoStart,
        requestVideoStatus: async () => ({ ok: true, status: 'completed', observations: [] }),
      },
      nowMs: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onSession: () => undefined,
      statusSpacingMs: 0,
      minRoundGapMs: 0,
      pollIntervalMs: 1,
    });
    expect(requestVideoStart).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
  });
});

describe('createRequestBudget', () => {
  it('re-checks after an early wake and does not record until the window has room', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const budget = createRequestBudget({
      limit: 2,
      windowMs: 1_000,
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (ms > 100) {
          now += 100;
          return;
        }
        now += ms;
      },
    });
    budget.record(0);
    budget.record(0);
    await budget.acquire();
    expect(now).toBeGreaterThanOrEqual(1_000);
    expect(sleeps.length).toBeGreaterThan(1);
    expect(sleeps[0]).toBe(1_000);
  });
});

describe('formatVideoAnalyzeProgress', () => {
  const session = (clips: VideoAnalyzeSession['clips'], extra: Partial<VideoAnalyzeSession> = {}): VideoAnalyzeSession => ({
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: '2026-06-01T00:00:00.000Z',
    clips,
    ...extra,
  });

  it('counts finished, running, failed, and unstarted clips', () => {
    expect(
      formatVideoAnalyzeProgress(
        session([{ start: 0, end: 30, handle: 'h', status: 'in_progress' }]),
      ),
    ).toBe('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1');
    expect(
      formatVideoAnalyzeProgress(
        session([
          { start: 0, end: 10, handle: 'a', status: 'completed' },
          { start: 10, end: 20, handle: 'b', status: 'completed' },
          { start: 20, end: 30, handle: 'c', status: 'unpolled' },
          { start: 30, end: 40, handle: 'd', status: 'failed' },
          { start: 40, end: 50, handle: null, status: 'cancelled' },
          { start: 50, end: 60, handle: null, status: 'unpolled' },
        ]),
      ),
    ).toBe(
      [
        'サーバーで解析中：区間 6 個のうち 完了 2・解析中 1・失敗 2・未開始 1',
        '区間 4（0:30〜0:40）：失敗（原因不明のエラー）',
        '区間 5（0:40〜0:50）：失敗（Gemini 側で解析が中止されました）',
      ].join('\n'),
    );
  });

  it('names the Japanese reason for a failed clip', () => {
    expect(
      formatVideoAnalyzeProgress(
        session([
          { start: 0, end: 180, handle: 'a', status: 'completed' },
          { start: 170, end: 350, handle: 'b', status: 'completed' },
          { start: 340, end: 520, handle: 'c', status: 'completed' },
          { start: 510, end: 608, handle: 'd', status: 'failed', reason: 'gemini_failed' },
        ]),
      ),
    ).toBe(
      [
        'サーバーで解析中：区間 4 個のうち 完了 3・解析中 0・失敗 1',
        '区間 4（8:30〜10:08）：失敗（Gemini 側で解析が失敗しました）',
      ].join('\n'),
    );
  });

  it('keeps the unknown-duration line and appends a start notice', () => {
    const notice = '区間 2 は解析を始められませんでした。始められた区間だけで下書きを作ります。';
    expect(
      formatVideoAnalyzeProgress(
        session([{ start: 0, end: 180, handle: 'h', status: 'in_progress' }], {
          warning: 'duration_unknown',
          notice,
        }),
      ),
    ).toBe(`サーバーで解析中：区間 1 個のうち 完了 0・解析中 1\n長さが不明なため先頭3分だけを解析します\n${notice}`);
  });
});

function stageSession(clips: VideoAnalyzeSession['clips']): VideoAnalyzeSession {
  return {
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: '2026-06-01T00:00:00.000Z',
    clips,
  };
}

describe('videoAnalyzeStageHint', () => {
  const neutral = '解析はサーバーで行います。区間をすべて送り終えるまではアプリを開いたままにしてください。';
  const allSent = '全区間をサーバーに送りました。アプリを閉じても解析は進みます。あとで開くと結果を受け取れます。';

  it('does not claim that closing is safe before a session exists', () => {
    expect(videoAnalyzeStageHint(null)).toBe(neutral);
    expect(videoAnalyzeStageHint(null, { running: false })).not.toContain('閉じても');
  });

  it('counts handles and terminal clips as sent while a run is sending the rest', () => {
    const sending = stageSession([
      { start: 0, end: 20, handle: 'h0', status: 'unpolled' },
      { start: 20, end: 40, handle: 'h20', status: 'unpolled' },
      { start: 40, end: 60, handle: null, status: 'unpolled' },
      { start: 60, end: 80, handle: null, status: 'unpolled' },
    ]);
    expect(videoAnalyzeStageHint(sending, { running: true })).toBe(
      '区間をサーバーに送っています（2/4）。送り終わるまでアプリを開いたままにしてください。',
    );
    const failedCounts = stageSession([
      { start: 0, end: 20, handle: 'h0', status: 'unpolled' },
      { start: 20, end: 40, handle: null, status: 'failed' },
      { start: 40, end: 60, handle: null, status: 'unpolled' },
      { start: 60, end: 80, handle: null, status: 'unpolled' },
    ]);
    expect(videoAnalyzeStageHint(failedCounts, { running: true })).toBe(
      '区間をサーバーに送っています（2/4）。送り終わるまでアプリを開いたままにしてください。',
    );
  });

  it('says every clip was sent once each one has a handle or is terminal', () => {
    expect(
      videoAnalyzeStageHint(
        stageSession([
          { start: 0, end: 20, handle: 'h0', status: 'in_progress' },
          { start: 20, end: 40, handle: null, status: 'failed' },
          { start: 40, end: 60, handle: null, status: 'cancelled' },
          { start: 60, end: 80, handle: 'h60', status: 'unpolled' },
        ]),
        { running: true },
      ),
    ).toBe(allSent);
  });

  it('names the unsent span after a cold start, including a single clip', () => {
    const cold = stageSession([
      { start: 0, end: 20, handle: 'h0', status: 'in_progress' },
      { start: 20, end: 40, handle: 'h20', status: 'in_progress' },
      { start: 40, end: 60, handle: null, status: 'unpolled' },
      { start: 60, end: 80, handle: null, status: 'unpolled' },
    ]);
    expect(videoAnalyzeStageHint(cold, { running: false })).toBe(
      '区間 3〜4 はサーバーに送る前にアプリが閉じられたため未開始です。「中断した解析を続ける」は送った区間の結果だけを受け取ります。全区間をやり直すには「動画を解析する」を押してください。',
    );
    const one = stageSession([
      { start: 0, end: 20, handle: 'h0', status: 'in_progress' },
      { start: 20, end: 40, handle: 'h20', status: 'completed' },
      { start: 40, end: 60, handle: 'h40', status: 'in_progress' },
      { start: 60, end: 80, handle: null, status: 'unpolled' },
    ]);
    expect(videoAnalyzeStageHint(one)).toContain('区間 4 はサーバーに送る前にアプリが閉じられたため未開始です。');
    expect(videoAnalyzeStageHint(one)).not.toContain('区間 4〜4');
  });
});

describe('start and status rate_limited wording', () => {
  it('uses the daily-or-burst sentence for a start and the busy sentence for a status', () => {
    expect(MIN_ROUND_GAP_MS).toBe(15_000);
    expect(startFailureNotice('rate_limited', 3, 4, true)).toBe(
      '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 3〜4 は解析を始められませんでした。始められた区間だけで下書きを作ります。',
    );
    expect(startFailureNotice('rate_limited', 1, 1, false)).toBe(
      '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 1 は解析を始められませんでした。',
    );
    expect(clipFailureReasonJa('rate_limited')).toBe(STATUS_RATE_LIMITED_JA);
    expect(clipFailureReasonJa('timeout')).toBe('時間内に終わりませんでした');
    expect(STATUS_RATE_LIMITED_JA).not.toContain('今日の解析回数');
  });
});

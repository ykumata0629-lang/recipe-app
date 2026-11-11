import type { ExtractedDraft } from '@/src/shared/extract/types';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';

import {
  buildReconcileInput,
  coverageFromClipResults,
  descriptionLinesFromDraft,
  runClipsSequentially,
  shouldOfferVideoAnalysis,
  VideoPollStoppedError,
} from './videoAnalyzeFlow';
import { waitUntilPollOrForeground, type PollActivity } from './videoAnalyzePollWait';
import { putVideoAnalyzeSession, type VideoAnalyzeSession } from './videoAnalyzeSession';
import type { VideoStartResult, VideoStatusResult } from './videoAnalyzeClient';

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

describe('runClipsSequentially', () => {
  it('starts clips one at a time, resumes from a known id, and records a failed clip', async () => {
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
    const first = await runClipsSequentially({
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

    expect(calls).toEqual(['start:0', 'status:id.0.ok', 'status:id.0.ok', 'start:20']);
    expect(saved[0]?.clips[0]?.handle).toBe('id.0.ok');
    expect(JSON.stringify(saved).includes('切る')).toBe(false);
    expect(first.clips[0]?.status).toBe('completed');
    expect(first.clips[0]?.observations).toHaveLength(1);
    expect(first.clips[1]?.status).toBe('start_failed');
    expect(first.session.clips[1]?.status).toBe('failed');
    expect(first.session.clips[1]?.handle).toBeNull();

    const resumeCalls: string[] = [];
    const resumed = await runClipsSequentially({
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
    const run = runClipsSequentially({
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
    const result = await runClipsSequentially({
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
      const result = await runClipsSequentially({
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

    it.each(['invalid_handle', 'expired_handle', 'invalid_clip', 'invalid_interaction'])(
      'marks the clip failed after one %s poll instead of polling until give-up',
      async (code) => {
        const requestVideoStatus = jest.fn(async (): Promise<VideoStatusResult> => ({
          ok: false,
          code,
          message: '取得に失敗しました',
        }));
        const sleep = jest.fn(async () => undefined);
        const result = await runClipsSequentially({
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
        expect(result.session.clips[0]?.status).toBe('failed');
      },
    );

    it('stops on a rejected token and keeps the handle for a later resume', async () => {
      const seen: VideoAnalyzeSession[] = [];
      const run = runClipsSequentially({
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
      await runClipsSequentially({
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
      const result = await runClipsSequentially({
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
        runClipsSequentially({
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
});

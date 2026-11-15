import type { ExtractedDraft } from '@/src/shared/extract/types';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';

import {
  buildReconcileInput,
  coverageFromClipResults,
  descriptionLinesFromDraft,
  runClipsSequentially,
  shouldOfferVideoAnalysis,
  VideoAnalyzeAbortedError,
} from './videoAnalyzeFlow';
import { putVideoAnalyzeSession, type VideoAnalyzeSession } from './videoAnalyzeSession';
import type { VideoStartResult, VideoStatusResult } from './videoAnalyzeClient';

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
});

describe('runClipsSequentially stop conditions', () => {
  function session(): VideoAnalyzeSession {
    return {
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: '2026-11-01T00:00:00.000Z',
      durationSec: 60,
      clips: [
        { start: 0, end: 30, handle: 'h1', status: 'unpolled' },
        { start: 30, end: 60, handle: 'h2', status: 'unpolled' },
      ],
    };
  }

  it('stops a clip at once on an unauthorized poll instead of polling until the deadline', async () => {
    const requestVideoStatus = jest.fn(
      async (): Promise<VideoStatusResult> => ({ ok: false, code: 'unauthorized', message: 'x' }),
    );
    const sleep = jest.fn(async () => undefined);
    const out = await runClipsSequentially({
      session: session(),
      token: 't',
      youtubeConsent: true,
      geminiConsent: true,
      client: { requestVideoStart: jest.fn(), requestVideoStatus },
      nowMs: () => 0,
      sleep,
      onSession: () => undefined,
    });
    expect(requestVideoStatus).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
    expect(out.clips.map((c) => [c.status, c.errorCode])).toEqual([
      ['failed', 'unauthorized'],
      ['failed', 'unauthorized'],
    ]);
  });

  it('keeps polling through a transient timeout', async () => {
    const results: VideoStatusResult[] = [
      { ok: false, code: 'timeout', message: 'x' },
      { ok: true, status: 'completed', observations: [] },
      { ok: true, status: 'completed', observations: [] },
    ];
    const out = await runClipsSequentially({
      session: session(),
      token: 't',
      youtubeConsent: true,
      geminiConsent: true,
      client: { requestVideoStart: jest.fn(), requestVideoStatus: async () => results.shift()! },
      nowMs: () => 0,
      sleep: async () => undefined,
      onSession: () => undefined,
    });
    expect(out.clips.map((c) => c.status)).toEqual(['completed', 'completed']);
  });

  it('throws VideoAnalyzeAbortedError once the signal aborts and polls no further', async () => {
    const ctrl = new AbortController();
    const requestVideoStatus = jest.fn(async (): Promise<VideoStatusResult> => ({ ok: true, status: 'in_progress' }));
    await expect(
      runClipsSequentially({
        session: session(),
        token: 't',
        youtubeConsent: true,
        geminiConsent: true,
        client: { requestVideoStart: jest.fn(), requestVideoStatus },
        nowMs: () => 0,
        sleep: async () => {
          ctrl.abort();
        },
        onSession: () => undefined,
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(VideoAnalyzeAbortedError);
    expect(requestVideoStatus).toHaveBeenCalledTimes(1);
  });
});

describe('runClipsSequentially cancellation after start', () => {
  it('saves a returned handle before throwing on abort', async () => {
    const ctrl = new AbortController();
    const saved: VideoAnalyzeSession[] = [];
    const requestVideoStatus = jest.fn();
    await expect(
      runClipsSequentially({
        session: {
          videoId: 'dQw4w9WgXcQ',
          sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          createdAtIso: '2026-11-01T00:00:00.000Z',
          durationSec: 30,
          clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
        },
        token: 't',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: async (): Promise<VideoStartResult> => {
            ctrl.abort();
            return { ok: true, handle: "started-handle", videoId: "dQw4w9WgXcQ", start: 0, end: 30 };
          },
          requestVideoStatus,
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: (next) => saved.push(next),
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(VideoAnalyzeAbortedError);
    expect(saved.at(-1)?.clips[0]?.handle).toBe('started-handle');
    expect(requestVideoStatus).not.toHaveBeenCalled();
  });

  it('does not record an aborted start as a failed clip', async () => {
    const ctrl = new AbortController();
    const saved: VideoAnalyzeSession[] = [];
    await expect(
      runClipsSequentially({
        session: {
          videoId: 'dQw4w9WgXcQ',
          sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          createdAtIso: '2026-11-01T00:00:00.000Z',
          durationSec: 30,
          clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
        },
        token: 't',
        youtubeConsent: true,
        geminiConsent: true,
        client: {
          requestVideoStart: async (): Promise<VideoStartResult> => {
            ctrl.abort();
            return { ok: false, code: 'aborted', message: 'x' };
          },
          requestVideoStatus: jest.fn(),
        },
        nowMs: () => 0,
        sleep: async () => undefined,
        onSession: (next) => saved.push(next),
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(VideoAnalyzeAbortedError);
    expect(saved).toEqual([]);
  });
});

import type { ExtractedDraft } from '@/src/shared/extract/types';
import { POLL_INTERVAL_MS } from '@/src/shared/gemini/constants';
import { extractYouTubeVideoId } from '@/src/shared/youtube/videoId';
import type {
  Coverage,
  DescriptionLine,
  ReconcileInput,
  SourceMeta,
  TimeRange,
  VideoObservation,
} from '@/src/shared/reconcile/types';

import type { VideoStartResult, VideoStatusResult } from './videoAnalyzeClient';
import {
  type VideoAnalyzeClipSession,
  type VideoAnalyzeSession,
  type VideoClipSessionStatus,
} from './videoAnalyzeSession';

const GIVE_UP_MS = 20 * 60 * 1000;

export type ClipTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'timeout' | 'start_failed' | 'not_started';

export type ClipRunResult = {
  start: number;
  end: number;
  handle: string | null;
  status: ClipTerminalStatus;
  observations: VideoObservation[];
  errorCode?: string;
};

export type VideoAnalyzeCaller = {
  requestVideoStart: (input: {
    videoId: string;
    start: number;
    end: number;
    youtubeConsent?: boolean;
    geminiConsent?: boolean;
    token: string | null;
  }) => Promise<VideoStartResult>;
  requestVideoStatus: (input: {
    handle: string;
    start: number;
    end: number;
    token: string | null;
  }) => Promise<VideoStatusResult>;
};

function amountTextFromIngredient(ingredient: ExtractedDraft['ingredients'][number]): string | null {
  const note = ingredient.note?.trim() ?? '';
  if (note) return note;
  const unit = ingredient.unit?.trim() ?? '';
  if (ingredient.quantity != null && Number.isFinite(ingredient.quantity) && unit) {
    return `${ingredient.quantity}${unit}`;
  }
  return null;
}

/** Public YouTube video URLs can offer Gemini clip analysis. Other pages cannot. */
export function shouldOfferVideoAnalysis(url: string): boolean {
  return extractYouTubeVideoId(url.trim()) != null;
}

/** Ingredient lines for reconcile. Group stays null. Amounts are copied, never guessed. */
export function descriptionLinesFromDraft(draft: ExtractedDraft): DescriptionLine[] {
  const lines: DescriptionLine[] = [];
  for (const ingredient of draft.ingredients) {
    const name = ingredient.name.trim();
    if (!name) continue;
    lines.push({
      name,
      amountText: amountTextFromIngredient(ingredient),
      group: null,
    });
  }
  return lines;
}

/** Video expiry is always null (policy B). Description meta is passed through. */
export function buildReconcileInput(input: {
  observations: VideoObservation[];
  coverage: Coverage;
  videoMeta: { retrievedAt: string; expiresAt: null };
  description?: { lines: DescriptionLine[]; meta: SourceMeta };
}): ReconcileInput {
  return {
    video: {
      observations: input.observations,
      coverage: input.coverage,
      meta: { retrievedAt: input.videoMeta.retrievedAt, expiresAt: null },
    },
    ...(input.description ? { description: input.description } : {}),
  };
}

/**
 * Completed windows are processed. Failed and cancelled windows are failed.
 * Other statuses are omitted so a known duration still shows them as unprocessed.
 */
export function coverageFromClipResults(
  clips: { start: number; end: number; status: ClipTerminalStatus | VideoClipSessionStatus }[],
  durationSec: number | null,
): Coverage {
  const processed: TimeRange[] = [];
  const failed: TimeRange[] = [];
  for (const clip of clips) {
    if (clip.status === 'completed') processed.push([clip.start, clip.end]);
    else if (clip.status === 'failed' || clip.status === 'cancelled') failed.push([clip.start, clip.end]);
  }
  const duration =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;
  return { processed, failed, durationSec: duration };
}

/**
 * Overall progress for the import screen.
 * 失敗 and 未開始 are omitted when their counts are zero.
 * A partial-start notice, when the session has one, is the last line.
 */
export function formatVideoAnalyzeProgress(session: VideoAnalyzeSession): string {
  let done = 0;
  let running = 0;
  let failed = 0;
  let notStarted = 0;
  for (const clip of session.clips) {
    if (clip.status === 'completed') done += 1;
    else if (clip.status === 'failed' || clip.status === 'cancelled') failed += 1;
    else if (clip.handle) running += 1;
    else notStarted += 1;
  }
  const parts = [`完了 ${done}`, `解析中 ${running}`];
  if (failed > 0) parts.push(`失敗 ${failed}`);
  if (notStarted > 0) parts.push(`未開始 ${notStarted}`);
  const lines = [`サーバーで解析中：区間 ${session.clips.length} 個のうち ${parts.join('・')}`];
  if (session.warning === 'duration_unknown') {
    lines.push('長さが不明なため先頭3分だけを解析します');
  }
  if (session.notice) lines.push(session.notice);
  return lines.join('\n');
}

function sessionStatusFor(status: ClipTerminalStatus): VideoClipSessionStatus {
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'failed' || status === 'start_failed' || status === 'timeout') return 'failed';
  return 'failed';
}

/** The handle can never succeed again. The clip is marked failed and is not polled again. */
const DEAD_HANDLE_CODES = new Set<string>(['invalid_handle', 'expired_handle', 'invalid_clip', 'invalid_interaction']);

/**
 * The server or device setup refuses every poll. Stop the loop but keep the handle,
 * so the user can fix the token or setting and resume without a new start.
 */
const STOP_POLLING_CODES = new Set<string>([
  'unauthorized',
  'quota_exhausted',
  'not_configured',
  'gemini_not_configured',
  'extractor_not_configured',
]);

/**
 * Minimum gap between status requests when several clips are polled together.
 * The extractor allows 30 requests per 10 minutes (600s) per IP, shared by
 * plan, start, and status. 600s / 30 = 20s, so a round that polls N clips
 * waits at least N * 20s and stays within that budget.
 */
export const STATUS_SPACING_MS = 20_000;

/** 1-based clip numbers. A single clip is 「区間 X」, a span is 「区間 X〜Y」. */
export function startFailureNotice(code: string | undefined, from: number, to: number): string {
  const range = from === to ? `区間 ${from}` : `区間 ${from}〜${to}`;
  if (code === 'rate_limited') {
    return `今日の解析回数の上限に達したため、${range} は解析を始められませんでした。始められた区間だけで下書きを作ります。`;
  }
  if (code === 'quota_exhausted') {
    return `Gemini の無料枠の上限に達したため、${range} は解析を始められませんでした。始められた区間だけで下書きを作ります。`;
  }
  return `${range} は解析を始められませんでした。始められた区間だけで下書きを作ります。`;
}

/** Thrown to stop the loop. The message is an allowlisted user-facing string. */
export class VideoPollStoppedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VideoPollStoppedError';
    this.code = code;
  }
}

function withClip(session: VideoAnalyzeSession, clip: VideoAnalyzeClipSession): VideoAnalyzeSession {
  let found = false;
  const clips = session.clips.map((item) => {
    if (item.start !== clip.start || item.end !== clip.end) return item;
    found = true;
    return clip;
  });
  return { ...session, clips: found ? clips : [...clips, clip] };
}

function findClip(session: VideoAnalyzeSession, start: number, end: number): VideoAnalyzeClipSession | undefined {
  return session.clips.find((clip) => clip.start === start && clip.end === end);
}

type OpenClip = {
  index: number;
  start: number;
  end: number;
  handle: string;
  clip: VideoAnalyzeClipSession;
};

/**
 * 1-based span from the clip whose start just failed through the last clip
 * that will stay unstarted. Clips that already have a handle, or that are
 * already failed or cancelled, are not the end of the span.
 */
function unstartedSpan(session: VideoAnalyzeSession, failedIndex: number): { from: number; to: number } {
  let last = failedIndex;
  for (let index = failedIndex + 1; index < session.clips.length; index += 1) {
    const clip = session.clips[index];
    if (!clip || clip.handle) continue;
    if (clip.status === 'failed' || clip.status === 'cancelled') continue;
    last = index;
  }
  return { from: failedIndex + 1, to: last + 1 };
}

function roundIntervalMs(pendingCount: number, pollIntervalMs: number, statusSpacingMs: number): number {
  return Math.max(pollIntervalMs, pendingCount * statusSpacingMs);
}

/**
 * Start every clip that still needs a handle, then poll the open handles together.
 * After each successful start, the handle is written and onSession is awaited
 * before the next start, so the handle reaches storage before anything else runs.
 * A failed start does not throw: later clips stay unstarted, and handles that
 * already started are still polled. Observations come only from status and are
 * not stored on the session.
 */
export async function runClips(input: {
  session: VideoAnalyzeSession;
  token: string;
  youtubeConsent: boolean;
  geminiConsent: boolean;
  client: VideoAnalyzeCaller;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Awaited so a new handle is stored before the next start and before any poll. */
  onSession: (session: VideoAnalyzeSession) => void | Promise<void>;
  /**
   * Only a fresh run passes true. Otherwise (resume, or omitted) clips without a
   * handle are reported as not_started and requestVideoStart is never called.
   */
  allowStart?: boolean;
  pollIntervalMs?: number;
  giveUpMs?: number;
  /** Defaults to STATUS_SPACING_MS. Tests pass a smaller gap. */
  statusSpacingMs?: number;
}): Promise<{ session: VideoAnalyzeSession; clips: ClipRunResult[]; notice?: string }> {
  let session = input.session;
  const interval = input.pollIntervalMs ?? POLL_INTERVAL_MS;
  const giveUpMs = input.giveUpMs ?? GIVE_UP_MS;
  const spacing = input.statusSpacingMs ?? STATUS_SPACING_MS;
  const planned = session.clips.map((clip) => ({ start: clip.start, end: clip.end }));
  const results: Array<ClipRunResult | undefined> = new Array(planned.length);
  const pending: OpenClip[] = [];
  let notice: string | undefined;
  let stopStarts = false;

  for (let index = 0; index < planned.length; index += 1) {
    const window = planned[index];
    if (!window) continue;
    let clip = findClip(session, window.start, window.end) ?? {
      start: window.start,
      end: window.end,
      handle: null,
      status: 'unpolled' as const,
    };

    // failed and cancelled are terminal. Resume keeps them and does not start or poll again.
    // completed still has no stored observations, so a handle is polled again.
    if (clip.status === 'failed' || clip.status === 'cancelled') {
      results[index] = {
        start: window.start,
        end: window.end,
        handle: clip.handle,
        status: clip.status,
        observations: [],
      };
      continue;
    }

    if (!clip.handle && (input.allowStart !== true || stopStarts)) {
      results[index] = {
        start: window.start,
        end: window.end,
        handle: null,
        status: 'not_started',
        observations: [],
      };
      continue;
    }

    if (!clip.handle) {
      const started = await input.client.requestVideoStart({
        videoId: session.videoId,
        start: window.start,
        end: window.end,
        youtubeConsent: input.youtubeConsent,
        geminiConsent: input.geminiConsent,
        token: input.token,
      });
      if (!started.ok) {
        const span = unstartedSpan(session, index);
        notice = startFailureNotice(started.code, span.from, span.to);
        clip = { ...clip, handle: null, status: 'failed' };
        session = { ...withClip(session, clip), notice };
        await input.onSession(session);
        results[index] = {
          start: window.start,
          end: window.end,
          handle: null,
          status: 'start_failed',
          observations: [],
          errorCode: started.code,
        };
        stopStarts = true;
        continue;
      }
      clip = { start: window.start, end: window.end, handle: started.handle, status: 'unpolled' };
      session = withClip(session, clip);
      // The handle is stored before the next start or any status poll.
      await input.onSession(session);
    }

    const handle = clip.handle;
    if (!handle) continue;
    pending.push({ index, start: window.start, end: window.end, handle, clip });
  }

  // One deadline for this run, taken when polling starts, shared by every open clip.
  const deadline = input.nowMs() + giveUpMs;
  let open = pending;
  while (open.length > 0) {
    const still: OpenClip[] = [];
    for (const item of open) {
      const polled = await input.client.requestVideoStatus({
        handle: item.handle,
        start: item.start,
        end: item.end,
        token: input.token,
      });
      const handle = item.handle;
      let clip = item.clip;
      if (polled.ok && polled.status === 'completed') {
        clip = { ...clip, handle, status: 'completed' };
        session = withClip(session, clip);
        await input.onSession(session);
        results[item.index] = {
          start: item.start,
          end: item.end,
          handle,
          status: 'completed',
          observations: polled.observations,
        };
        continue;
      }
      if (polled.ok && (polled.status === 'failed' || polled.status === 'cancelled')) {
        const status = polled.status;
        clip = { ...clip, handle, status: sessionStatusFor(status) };
        session = withClip(session, clip);
        await input.onSession(session);
        results[item.index] = {
          start: item.start,
          end: item.end,
          handle,
          status,
          observations: [],
          ...(polled.status === 'failed' ? { errorCode: polled.errorCode } : {}),
        };
        continue;
      }
      if (!polled.ok && STOP_POLLING_CODES.has(polled.code)) {
        throw new VideoPollStoppedError(polled.code, polled.message);
      }
      if (!polled.ok && DEAD_HANDLE_CODES.has(polled.code)) {
        clip = { ...clip, handle, status: 'failed' };
        session = withClip(session, clip);
        await input.onSession(session);
        results[item.index] = {
          start: item.start,
          end: item.end,
          handle,
          status: 'failed',
          observations: [],
          errorCode: polled.code,
        };
        continue;
      }
      if (polled.ok && polled.status === 'in_progress') {
        clip = { ...clip, handle, status: 'in_progress' };
        item.clip = clip;
        session = withClip(session, clip);
        await input.onSession(session);
      }
      if (input.nowMs() >= deadline) {
        clip = { ...clip, handle, status: 'failed' };
        session = withClip(session, clip);
        await input.onSession(session);
        results[item.index] = {
          start: item.start,
          end: item.end,
          handle,
          status: 'timeout',
          observations: [],
          errorCode: polled.ok ? 'timeout' : polled.code,
        };
        continue;
      }
      still.push(item);
    }
    open = still;
    if (open.length > 0) {
      await input.sleep(roundIntervalMs(open.length, interval, spacing));
    }
  }

  const clips = results.map((result, index) => {
    if (result) return result;
    const window = planned[index];
    throw new Error(`missing clip result ${window?.start ?? index}`);
  });
  return notice ? { session, clips, notice } : { session, clips };
}

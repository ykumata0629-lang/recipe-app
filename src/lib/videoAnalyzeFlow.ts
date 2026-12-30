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
import { startFailureNotice } from './videoAnalyzeNotice';
import {
  clipReasonCode,
  type VideoAnalyzeClipSession,
  type VideoAnalyzeSession,
  type VideoClipSessionStatus,
} from './videoAnalyzeSession';

export { startFailureNotice } from './videoAnalyzeNotice';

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
 * Completed windows are processed. Failed, cancelled, and give-up timeout
 * windows are failed. A timeout result is only turned into a draft when the
 * session can no longer be resumed. Other statuses are omitted so a known
 * duration still shows them as unprocessed.
 */
export function coverageFromClipResults(
  clips: { start: number; end: number; status: ClipTerminalStatus | VideoClipSessionStatus }[],
  durationSec: number | null,
): Coverage {
  const processed: TimeRange[] = [];
  const failed: TimeRange[] = [];
  for (const clip of clips) {
    if (clip.status === 'completed') processed.push([clip.start, clip.end]);
    else if (clip.status === 'failed' || clip.status === 'cancelled' || clip.status === 'timeout') {
      failed.push([clip.start, clip.end]);
    }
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
  for (let index = 0; index < session.clips.length; index += 1) {
    const clip = session.clips[index];
    if (!clip || (clip.status !== 'failed' && clip.status !== 'cancelled')) continue;
    const code = clip.reason ?? (clip.status === 'cancelled' ? 'cancelled' : undefined);
    lines.push(formatClipFailureLine(index + 1, clip.start, clip.end, code));
  }
  if (session.warning === 'duration_unknown') {
    lines.push('長さが不明なため先頭3分だけを解析します');
  }
  if (session.notice) lines.push(session.notice);
  return lines.join('\n');
}

function formatClipClock(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

const INVALID_HANDLE_JA = '解析の受付情報が無効になりました';
const UNKNOWN_FAILURE_JA = '原因不明のエラー';

/**
 * Give-up while the server job may still be running. The handle stays in the
 * session so resume can collect it. Shown on the import result, not as a
 * per-clip review reason.
 */
export const CLIP_GIVE_UP_RESUME_JA =
  '時間内に受け取れませんでした。あとで「中断した解析を続ける」で受け取れます';

/** Status poll hit the per-IP window. Resume can collect the same handle. */
export const STATUS_RATE_LIMITED_JA =
  'サーバーが混み合っています。少し待ってから「中断した解析を続ける」を押してください';

/** Same sentence with a full stop, used as the run result when resume is offered. */
export const STATUS_RATE_LIMITED_RESUME_JA = `${STATUS_RATE_LIMITED_JA}。`;

/**
 * Give-up that can no longer be resumed (the 24h window passed). The clip is
 * shown as failed on the review screen.
 */
export const CLIP_TIMEOUT_JA = '時間内に終わりませんでした';

/**
 * Resume collected the clips that were already sent. These windows were never
 * started because the app closed during the start loop.
 */
export const NOT_STARTED_CLOSED_JA =
  '未開始（アプリが閉じられたため、サーバーに送れませんでした。「動画を解析する」でやり直せます）';

/** beforeStart returned false. Remaining clips were not sent. */
export const CONSENT_REVOKED_REMAINING_JA = '同意が取り消されたため、残りの区間は解析していません。';

/** One clip left unstarted because video consent was withdrawn. */
export const CONSENT_REVOKED_CLIP_JA = '同意が取り消されたため、この区間は解析していません';

/** Short Japanese line for one allowlisted failure code. Other codes share one fallback. */
export function clipFailureReasonJa(code: string | undefined): string {
  switch (code) {
    case 'gemini_failed':
      return 'Gemini 側で解析が失敗しました';
    case 'quota_exhausted':
      return 'Gemini の無料枠の上限に達しました';
    case 'cancelled':
      return 'Gemini 側で解析が中止されました';
    case 'timeout':
      return CLIP_TIMEOUT_JA;
    case 'expired_handle':
      return '解析の受付期限（24時間）が切れました';
    case 'invalid_handle':
    case 'invalid_clip':
    case 'invalid_interaction':
      return INVALID_HANDLE_JA;
    case 'rate_limited':
      return STATUS_RATE_LIMITED_JA;
    case 'gemini_error':
      return 'Gemini に接続できませんでした';
    case 'extractor_unreachable':
      return '取り込みサーバーに接続できませんでした';
    default:
      return UNKNOWN_FAILURE_JA;
  }
}

const KNOWN_FAILURE_REASON_JA = new Set<string>([
  'Gemini 側で解析が失敗しました',
  'Gemini の無料枠の上限に達しました',
  'Gemini 側で解析が中止されました',
  CLIP_TIMEOUT_JA,
  '解析の受付期限（24時間）が切れました',
  INVALID_HANDLE_JA,
  STATUS_RATE_LIMITED_JA,
  'Gemini に接続できませんでした',
  '取り込みサーバーに接続できませんでした',
  NOT_STARTED_CLOSED_JA,
  CONSENT_REVOKED_CLIP_JA,
  UNKNOWN_FAILURE_JA,
]);

/** True only for the fixed Japanese phrases. Free text is not a reason. */
export function isKnownClipFailureReasonJa(value: string): boolean {
  return KNOWN_FAILURE_REASON_JA.has(value);
}

function formatClipFailureLine(index: number, start: number, end: number, code: string | undefined): string {
  return `区間 ${index}（${formatClipClock(start)}〜${formatClipClock(end)}）：失敗（${clipFailureReasonJa(code)}）`;
}

const STAGE_NEUTRAL_JA =
  '解析はサーバーで行います。区間をすべて送り終えるまではアプリを開いたままにしてください。';
const STAGE_ALL_SENT_JA =
  '全区間をサーバーに送りました。アプリを閉じても解析は進みます。あとで開くと結果を受け取れます。';

/**
 * Hint for the import screen. A null session does not claim that closing is safe.
 * `running` is false after a cold start: clips that were never sent stay 未開始,
 * and resume only collects the ones that already have a handle.
 * Failed and cancelled clips count as sent. Once every clip has a handle or is
 * terminal, closing the app does not stop the server jobs.
 */
export function videoAnalyzeStageHint(
  session: VideoAnalyzeSession | null,
  options?: { running?: boolean },
): string | null {
  if (!session || session.clips.length === 0) return STAGE_NEUTRAL_JA;
  const total = session.clips.length;
  const unsent: number[] = [];
  let sent = 0;
  for (let index = 0; index < session.clips.length; index += 1) {
    const clip = session.clips[index];
    if (!clip) continue;
    const terminal = clip.status === 'failed' || clip.status === 'cancelled';
    if (clip.handle || terminal) sent += 1;
    else unsent.push(index);
  }
  if (unsent.length === 0) return STAGE_ALL_SENT_JA;
  if (options?.running) {
    return `区間をサーバーに送っています（${sent}/${total}）。送り終わるまでアプリを開いたままにしてください。`;
  }
  const from = (unsent[0] ?? 0) + 1;
  const to = (unsent[unsent.length - 1] ?? 0) + 1;
  const range = from === to ? `区間 ${from}` : `区間 ${from}〜${to}`;
  return `${range} はサーバーに送る前にアプリが閉じられたため未開始です。「中断した解析を続ける」は送った区間の結果だけを受け取ります。全区間をやり直すには「動画を解析する」を押してください。`;
}

function sessionStatusFor(status: ClipTerminalStatus): VideoClipSessionStatus {
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'failed' || status === 'start_failed' || status === 'timeout') return 'failed';
  return 'failed';
}

/**
 * The handle itself is dead. One response is enough: invalid_handle never
 * decodes, and expired_handle is past the 24h window.
 */
const HARD_DEAD_HANDLE_CODES = new Set<string>(['invalid_handle', 'expired_handle']);

/**
 * A single 400 can be a bad gateway or a one-off mismatch. invalid_interaction
 * is also what a local id check returns, but a Gemini HTTP 400 on GET is
 * gemini_error (retried), not this code. Confirm the same code twice in a row
 * before the clip is failed.
 */
const SOFT_DEAD_HANDLE_CODES = new Set<string>(['invalid_clip', 'invalid_interaction']);
const SOFT_DEAD_CONFIRMATIONS = 2;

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
 * The extractor allows 30 accepted requests per 10 minutes (600s) per IP,
 * shared by plan, start, and status. Rejected requests are not counted.
 * A round that sent N status calls waits at least N * 20s. Spacing alone does
 * not keep the window: the per-call budget does. A foreground wake may end
 * that gap early, but not before MIN_ROUND_GAP_MS from the round's first status.
 */
export const STATUS_SPACING_MS = 20_000;

/**
 * Margin under the server's 30 accepted requests per 600s. The fresh-run plan
 * call occupies one slot, so starts and status polls share the rest.
 * One budget is shared by every run in this JS process, so a resume right
 * after a fresh run does not start the count over.
 */
export const REQUEST_BUDGET_LIMIT = 27;
export const REQUEST_BUDGET_WINDOW_MS = 600_000;

/** Floor between status rounds. Early wakes cannot start the next round sooner. */
export const MIN_ROUND_GAP_MS = 15_000;

/**
 * Minimum gap between consecutive `requestVideoStart` calls in one run.
 * The first start does not wait. A clip that already has a handle is only
 * polled, so it does not wait and does not move this clock. A failed start
 * is not sent again.
 *
 * This does not replace REQUEST_BUDGET (27 calls per 10 minutes, under the
 * server's 30). Each start is still recorded when it is sent. A full video
 * is at most 8 starts: the plan call plus those starts, even 12s apart, stay
 * inside that window. The budget is what stops a longer burst.
 */
export const VIDEO_START_SPACING_MS = 12_000;

/** Call times shared by every runClips in this process. Tests reset it. */
let sharedBudgetTimes: number[] = [];

/** Test-only. Drops recorded plan, start, and status times. */
export function resetRequestBudgetForTests(): void {
  sharedBudgetTimes = [];
}

export type RequestBudget = {
  /** Remember a call that already happened, such as the plan that started this run. */
  record: (atMs?: number) => void;
  /** Wait until another call fits in the window, then record it. */
  acquire: () => Promise<void>;
};

/**
 * Sliding window of call times. `acquire` sleeps until fewer than `limit`
 * calls sit inside the last `windowMs`, then records the new call.
 * Sleep may return early (the app came to the foreground). The count is
 * checked again after every sleep, so an early wake cannot issue the call
 * while the window is still full.
 */
export function createRequestBudget(input: {
  limit: number;
  windowMs: number;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  /** When set, runs share one sliding window. Omitted callers get a private array. */
  times?: number[];
}): RequestBudget {
  const times = input.times ?? [];
  const recentAt = (now: number): number[] => {
    const windowStart = now - input.windowMs;
    const recent: number[] = [];
    for (const at of times) {
      if (at > windowStart) recent.push(at);
    }
    return recent;
  };
  return {
    record(atMs?: number) {
      times.push(atMs ?? input.nowMs());
    },
    async acquire() {
      for (;;) {
        const now = input.nowMs();
        const recent = recentAt(now);
        if (recent.length < input.limit) {
          times.push(now);
          return;
        }
        recent.sort((a, b) => a - b);
        const excess = recent.length - input.limit + 1;
        const oldestBlocking = recent[excess - 1] ?? now;
        // A timestamp T is inside while T > now - windowMs, so it leaves at now >= T + windowMs.
        const waitMs = oldestBlocking + input.windowMs - now;
        await input.sleep(waitMs > 0 ? waitMs : 1);
      }
    },
  };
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
  softDeadCode?: string;
  softDeadStreak: number;
};

function failureSessionClip(
  start: number,
  end: number,
  handle: string | null,
  status: 'failed' | 'cancelled',
  code: string,
): VideoAnalyzeClipSession {
  return { start, end, handle, status, reason: code };
}

function failureResult(
  start: number,
  end: number,
  handle: string | null,
  status: ClipTerminalStatus,
  code: string,
): ClipRunResult {
  return { start, end, handle, status, observations: [], errorCode: code };
}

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

/** Gap after a round. `issuedInLastRound` is status calls sent, not clips still open. */
function roundIntervalMs(issuedInLastRound: number, pollIntervalMs: number, statusSpacingMs: number): number {
  return Math.max(pollIntervalMs, issuedInLastRound * statusSpacingMs);
}

/**
 * After the round gap returns, including an early foreground wake, wait until
 * `minGap` has passed since the round's first status call. Each sleep is
 * checked again, so a wake before the floor only shortens that one sleep.
 */
async function sleepUntilMinGap(
  roundStartedAt: number,
  minGap: number,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (minGap <= 0) return;
  for (;;) {
    const elapsed = nowMs() - roundStartedAt;
    if (elapsed >= minGap) return;
    const remain = minGap - elapsed;
    await sleep(remain > 0 ? remain : 1);
  }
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
  /**
   * Awaited so a new handle is stored before the next start and before any poll.
   * Return false when the flush did not finish. Further starts then stop.
   * Polling of handles that already started continues.
   */
  onSession: (session: VideoAnalyzeSession) => void | boolean | Promise<void | boolean>;
  /**
   * Only a fresh run passes true. Otherwise (resume, or omitted) clips without a
   * handle are reported as not_started and requestVideoStart is never called.
   */
  allowStart?: boolean;
  pollIntervalMs?: number;
  giveUpMs?: number;
  /** Defaults to STATUS_SPACING_MS. Tests pass a smaller gap. */
  statusSpacingMs?: number;
  /** Defaults to REQUEST_BUDGET_LIMIT. Tests shrink the shared window. */
  budgetLimit?: number;
  /** Defaults to REQUEST_BUDGET_WINDOW_MS. */
  budgetWindowMs?: number;
  /** Defaults to MIN_ROUND_GAP_MS. Pass 0 to let a test sleep return immediately. */
  minRoundGapMs?: number;
  /** Defaults to VIDEO_START_SPACING_MS. Pass 0 to start the next clip immediately. */
  startSpacingMs?: number;
  /**
   * Called after the start gap and again immediately before requestVideoStart.
   * False stops this start and every later start. Handles already started are
   * still polled. Omitted means every start is allowed.
   */
  beforeStart?: () => Promise<boolean>;
}): Promise<{ session: VideoAnalyzeSession; clips: ClipRunResult[]; notice?: string }> {
  let session = input.session;
  const interval = input.pollIntervalMs ?? POLL_INTERVAL_MS;
  const giveUpMs = input.giveUpMs ?? GIVE_UP_MS;
  const spacing = input.statusSpacingMs ?? STATUS_SPACING_MS;
  const minGap = input.minRoundGapMs ?? MIN_ROUND_GAP_MS;
  const startSpacing = input.startSpacingMs ?? VIDEO_START_SPACING_MS;
  let lastStartAt: number | null = null;
  const budget = createRequestBudget({
    limit: input.budgetLimit ?? REQUEST_BUDGET_LIMIT,
    windowMs: input.budgetWindowMs ?? REQUEST_BUDGET_WINDOW_MS,
    nowMs: input.nowMs,
    sleep: input.sleep,
    times: sharedBudgetTimes,
  });
  // The plan request already happened for a fresh run and shares the server window.
  if (input.allowStart === true) budget.record(input.nowMs());
  const planned = session.clips.map((clip) => ({ start: clip.start, end: clip.end }));
  const results: (ClipRunResult | undefined)[] = new Array(planned.length);
  const pending: OpenClip[] = [];
  let notice: string | undefined;
  let stopStarts = false;
  let stoppedForConsent = false;

  function notStartedResult(start: number, end: number): ClipRunResult {
    return {
      start,
      end,
      handle: null,
      status: 'not_started',
      observations: [],
      ...(stoppedForConsent ? { errorCode: 'consent_revoked' } : {}),
    };
  }

  function markConsentStop(): void {
    stopStarts = true;
    stoppedForConsent = true;
    if (notice) return;
    notice = CONSENT_REVOKED_REMAINING_JA;
    session = { ...session, notice };
  }

  async function publish(next: VideoAnalyzeSession): Promise<void> {
    const flushed = await input.onSession(next);
    if (flushed === false) stopStarts = true;
  }

  async function waitForNextStart(): Promise<void> {
    if (lastStartAt == null || startSpacing <= 0) return;
    for (;;) {
      const elapsed = input.nowMs() - lastStartAt;
      if (elapsed >= startSpacing) return;
      const remain = startSpacing - elapsed;
      await input.sleep(remain > 0 ? remain : 1);
    }
  }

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
      const code = clip.reason ?? (clip.status === 'cancelled' ? 'cancelled' : 'unknown');
      results[index] = failureResult(window.start, window.end, clip.handle, clip.status, code);
      continue;
    }

    if (!clip.handle && (input.allowStart !== true || stopStarts)) {
      results[index] = notStartedResult(window.start, window.end);
      continue;
    }

    if (!clip.handle) {
      await waitForNextStart();
      if (input.beforeStart && !(await input.beforeStart())) {
        markConsentStop();
        results[index] = notStartedResult(window.start, window.end);
        continue;
      }
      await budget.acquire();
      if (input.beforeStart && !(await input.beforeStart())) {
        markConsentStop();
        results[index] = notStartedResult(window.start, window.end);
        continue;
      }
      lastStartAt = input.nowMs();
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
        const anyStarted = session.clips.some((item) => item.handle);
        notice = startFailureNotice(started.code, span.from, span.to, anyStarted);
        const code = clipReasonCode(started.code);
        clip = failureSessionClip(window.start, window.end, null, 'failed', code);
        session = { ...withClip(session, clip), notice };
        await publish(session);
        results[index] = failureResult(window.start, window.end, null, 'start_failed', code);
        stopStarts = true;
        continue;
      }
      clip = { start: window.start, end: window.end, handle: started.handle, status: 'unpolled' };
      session = withClip(session, clip);
      // The handle is stored before the next start or any status poll.
      // A flush that does not finish stops later starts. This handle is still polled.
      await publish(session);
    }

    const handle = clip.handle;
    if (!handle) continue;
    pending.push({ index, start: window.start, end: window.end, handle, clip, softDeadStreak: 0 });
  }

  // One deadline for this run, taken when polling starts, shared by every open clip.
  const deadline = input.nowMs() + giveUpMs;
  let open = pending;
  while (open.length > 0) {
    const still: OpenClip[] = [];
    let issuedInLastRound = 0;
    let roundStartedAt = 0;
    for (const item of open) {
      await budget.acquire();
      if (issuedInLastRound === 0) roundStartedAt = input.nowMs();
      issuedInLastRound += 1;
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
        await publish(session);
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
        const code = polled.status === 'failed' ? clipReasonCode(polled.errorCode) : 'cancelled';
        const sessionStatus = sessionStatusFor(polled.status);
        clip = failureSessionClip(item.start, item.end, handle, sessionStatus === 'cancelled' ? 'cancelled' : 'failed', code);
        session = withClip(session, clip);
        await publish(session);
        results[item.index] = failureResult(item.start, item.end, handle, polled.status, code);
        continue;
      }
      if (!polled.ok && STOP_POLLING_CODES.has(polled.code)) {
        throw new VideoPollStoppedError(polled.code, polled.message);
      }
      if (!polled.ok && HARD_DEAD_HANDLE_CODES.has(polled.code)) {
        const code = clipReasonCode(polled.code);
        clip = failureSessionClip(item.start, item.end, handle, 'failed', code);
        session = withClip(session, clip);
        await publish(session);
        results[item.index] = failureResult(item.start, item.end, handle, 'failed', code);
        continue;
      }
      if (!polled.ok && SOFT_DEAD_HANDLE_CODES.has(polled.code)) {
        const streak = item.softDeadCode === polled.code ? item.softDeadStreak + 1 : 1;
        item.softDeadCode = polled.code;
        item.softDeadStreak = streak;
        if (streak >= SOFT_DEAD_CONFIRMATIONS) {
          const code = clipReasonCode(polled.code);
          clip = failureSessionClip(item.start, item.end, handle, 'failed', code);
          session = withClip(session, clip);
          await publish(session);
          results[item.index] = failureResult(item.start, item.end, handle, 'failed', code);
          continue;
        }
      } else {
        item.softDeadCode = undefined;
        item.softDeadStreak = 0;
        if (polled.ok && polled.status === 'in_progress') {
          clip = { start: item.start, end: item.end, handle, status: 'in_progress' };
          item.clip = clip;
          session = withClip(session, clip);
          await publish(session);
        }
      }
      if (input.nowMs() >= deadline) {
        // rate_limited, gemini_error, timeout, extractor_unreachable,
        // extractor_bad_response, network, and in_progress are not terminal.
        // The server job may still finish. Keep the handle and the current
        // non-terminal status so resume can collect it. The result keeps the
        // last code so the resume message can tell rate_limited apart.
        const code = polled.ok ? 'timeout' : polled.code;
        results[item.index] = failureResult(item.start, item.end, handle, 'timeout', code);
        continue;
      }
      still.push(item);
    }
    open = still;
    if (open.length > 0) {
      // A foreground wake may return before this gap ends. The next call still waits on the budget.
      await input.sleep(roundIntervalMs(issuedInLastRound, interval, spacing));
      await sleepUntilMinGap(roundStartedAt, minGap, input.nowMs, input.sleep);
    }
  }

  const clips = results.map((result, index) => {
    if (result) return result;
    const window = planned[index];
    throw new Error(`missing clip result ${window?.start ?? index}`);
  });
  return notice ? { session, clips, notice } : { session, clips };
}

import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';

import {
  buildReconcileInput,
  CLIP_GIVE_UP_RESUME_JA,
  clipFailureReasonJa,
  CONSENT_REVOKED_CLIP_JA,
  coverageFromClipResults,
  NOT_STARTED_CLOSED_JA,
  runClips,
  STATUS_RATE_LIMITED_RESUME_JA,
  type ClipRunResult,
  type VideoAnalyzeCaller,
} from './videoAnalyzeFlow';
import {
  clearVideoAnalyzeSession,
  clipCanRefetch,
  flushVideoAnalyzeSessionStore,
  isSessionResumable,
  noteVideoAnalyzePersistDeferred,
  putVideoAnalyzeSession,
  readVideoAnalyzeSession,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';
import { putVideoReviewSession, type VideoReviewClipFailure } from './videoReviewStore';

export type VideoAnalysisResult =
  | { type: 'review'; reviewId: string; notice?: string }
  | { type: 'failed'; message: string; canResume: boolean }
  | { type: 'error'; message: string; canResume: boolean };

export type VideoAnalysisListener = {
  onSession: (session: VideoAnalyzeSession) => void;
  onComplete: (result: VideoAnalysisResult) => void;
};

export type StartVideoAnalysisInput = {
  session: VideoAnalyzeSession;
  token: string;
  title: string | null;
  client: VideoAnalyzeCaller;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  /** 'resume' only polls clips that already have a handle. It never calls start. */
  mode: 'fresh' | 'resume';
  pollIntervalMs?: number;
  giveUpMs?: number;
  statusSpacingMs?: number;
  budgetLimit?: number;
  budgetWindowMs?: number;
  minRoundGapMs?: number;
  /** Defaults to VIDEO_START_SPACING_MS inside runClips. Pass 0 in tests that start immediately. */
  startSpacingMs?: number;
  /** Reads gemini_video_consent. Required so a start cannot skip the consent check. */
  readConsent: () => Promise<VideoConsentValue>;
  /**
   * Title fetch started beside planning. The clip loop does not wait for it.
   * The review is built after it settles. Null keeps the title empty.
   */
  pendingTitle?: Promise<string | null>;
};

export type VideoConsentValue = 'granted' | 'declined' | null;

const CONSENT_REQUIRED_JA = '動画の解析に同意していないため、始めません。';

type ActiveRun = {
  session: VideoAnalyzeSession;
  promise: Promise<VideoAnalysisResult>;
};

/** Longest wait for SecureStore before polling continues with the handle in memory. */
const PERSIST_WAIT_MS = 5_000;

/** True when `work` settled in time. False when the wait expired or the work rejected. */
function settleWithin(work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    work.then(
      () => finish(true),
      () => finish(false),
    );
  });
}

const listeners = new Set<VideoAnalysisListener>();
let active: ActiveRun | null = null;
/** Finished while no screen was listening. Delivered once, then cleared. */
let pendingResult: VideoAnalysisResult | null = null;
/** Bumped on revoke so an in-flight loop cannot start another clip. */
let interactionGate = 0;
/**
 * Stays set after revoke until a grant is saved.
 * A run that starts after the bump would otherwise capture the new gate and
 * still read the old granted row while DELETE is in flight.
 */
let consentRevoked = false;

/**
 * Stop any new Gemini start. An already-started handle may still be polled.
 * The saved consent is cleared by the caller.
 * The flag stays up until noteVideoAnalysisConsentGranted accepts a saved grant.
 */
export function revokeVideoAnalysisConsent(): void {
  interactionGate += 1;
  consentRevoked = true;
}

export function videoAnalysisConsentRevoked(): boolean {
  return consentRevoked;
}

export function videoAnalysisConsentGate(): number {
  return interactionGate;
}

/**
 * Drop the revoke flag only when no revoke landed after `gateAtSave`.
 * Returns false when a revoke won the race. The flag stays up in that case.
 */
export function noteVideoAnalysisConsentGranted(gateAtSave: number): boolean {
  if (gateAtSave !== interactionGate) return false;
  consentRevoked = false;
  return true;
}

async function consentAllows(
  runGate: number,
  readConsent: () => Promise<VideoConsentValue>,
): Promise<boolean> {
  if (consentRevoked || runGate !== interactionGate) return false;
  try {
    const consent = await readConsent();
    return !consentRevoked && runGate === interactionGate && consent === 'granted';
  } catch {
    return false;
  }
}

const USER_FACING_FAILURE_MESSAGES = new Set<string>([
  '動画解析に失敗しました',
  '取得がタイムアウトしました',
  '取り込みサーバーに接続できませんでした',
  '取り込みサーバーがトークンを拒否しました',
  '取り込みサーバーが設定されていません',
  '取り込み結果を解釈できませんでした',
  'この端末の取り込みトークンが未入力です',
  '取り込みサーバーが未設定です',
  '取得に失敗しました',
]);

export function videoAnalysisInFlight(): boolean {
  return active != null;
}

/**
 * The mounted import screen listens here. A remount replaces the previous
 * listener and immediately receives the in-flight session, if any.
 * A result that finished with no listener is delivered once on the next
 * registration, then dropped. A new run drops it too.
 */
export function registerVideoAnalysisListener(listener: VideoAnalysisListener): () => void {
  listeners.add(listener);
  if (active) listener.onSession(active.session);
  else if (pendingResult) {
    const waiting = pendingResult;
    pendingResult = null;
    if (waiting.type === 'review') clearVideoAnalyzeSession();
    listener.onComplete(waiting);
  }
  return () => {
    listeners.delete(listener);
  };
}

function emitSession(session: VideoAnalyzeSession): void {
  if (active) active.session = session;
  for (const listener of [...listeners]) listener.onSession(session);
}

/**
 * The review draft lives only in memory. The stored session (with its handles)
 * is kept until a screen takes the result, so a process death before that can
 * still resume and poll the completed handles again.
 */
function emitComplete(result: VideoAnalysisResult): void {
  if (listeners.size === 0) {
    pendingResult = result;
    return;
  }
  pendingResult = null;
  if (result.type === 'review') clearVideoAnalyzeSession();
  for (const listener of [...listeners]) listener.onComplete(result);
}

function thrownText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return '';
}

function failureMessage(error: unknown): string {
  const text = thrownText(error);
  if (USER_FACING_FAILURE_MESSAGES.has(text)) return text;
  return '動画解析に失敗しました';
}

/**
 * One analysis run at a time. A second call while that run is going returns
 * the same promise and does not start another.
 */
export function startVideoAnalysis(input: StartVideoAnalysisInput): Promise<VideoAnalysisResult> {
  if (active) return active.promise;
  pendingResult = null;
  let promise!: Promise<VideoAnalysisResult>;
  promise = runAnalysis(input, () => promise);
  active = { session: input.session, promise };
  emitSession(input.session);
  return promise;
}

function titledSession(session: VideoAnalyzeSession, title: string | null): VideoAnalyzeSession {
  const trimmed = title?.trim() || '';
  if (!trimmed || session.title === trimmed) return session;
  return { ...session, title: trimmed };
}

async function runAnalysis(
  input: StartVideoAnalysisInput,
  currentPromise: () => Promise<VideoAnalysisResult>,
): Promise<VideoAnalysisResult> {
  const runGate = interactionGate;
  let result: VideoAnalysisResult;
  try {
    if (!(await consentAllows(runGate, input.readConsent))) {
      result = {
        type: 'error',
        message: CONSENT_REQUIRED_JA,
        canResume: input.mode === 'resume' && isSessionResumable(input.session, input.nowMs()),
      };
    } else {
      const readConsent = input.readConsent;
      const explicit = input.title?.trim() || '';
      let session = explicit ? titledSession(input.session, explicit) : input.session;
      let liveTitle = session.title?.trim() || null;
      if (input.pendingTitle) {
        void input.pendingTitle.then(
          (value) => {
            const trimmed = value?.trim() || '';
            if (trimmed && !liveTitle) liveTitle = trimmed;
          },
          () => undefined,
        );
      }
      putVideoAnalyzeSession(session);
      const outcome = await runClips({
        session,
        token: input.token,
        youtubeConsent: true,
        geminiConsent: true,
        client: input.client,
        nowMs: input.nowMs,
        sleep: input.sleep,
        allowStart: input.mode === 'fresh',
        pollIntervalMs: input.pollIntervalMs,
        giveUpMs: input.giveUpMs,
        statusSpacingMs: input.statusSpacingMs,
        budgetLimit: input.budgetLimit,
        budgetWindowMs: input.budgetWindowMs,
        minRoundGapMs: input.minRoundGapMs,
        startSpacingMs: input.startSpacingMs,
        beforeStart: () => consentAllows(runGate, readConsent),
        onSession: async (next) => {
          const stamped = liveTitle ? titledSession(next, liveTitle) : next;
          putVideoAnalyzeSession(stamped);
          emitSession(stamped);
          // A new handle must reach storage before the next start or any poll,
          // so process death cannot lose it.
          // A store call that never settles must not pin the loop or the lock.
          // False stops further starts. Handles already started are still polled.
          const flushed = await settleWithin(flushVideoAnalyzeSessionStore(), PERSIST_WAIT_MS);
          if (!flushed) noteVideoAnalyzePersistDeferred();
          return flushed;
        },
      });
      let settledTitle = liveTitle;
      if (!settledTitle && input.pendingTitle) {
        try {
          settledTitle = (await input.pendingTitle)?.trim() || null;
        } catch {
          settledTitle = null;
        }
      }
      const withTitle = settledTitle ? titledSession(outcome.session, settledTitle) : outcome.session;
      if (withTitle !== outcome.session && readVideoAnalyzeSession()?.videoId === withTitle.videoId) {
        putVideoAnalyzeSession(withTitle);
      }
      result = finishOutcome({ ...outcome, session: withTitle }, { ...input, title: withTitle.title ?? input.title });
    }
  } catch (error) {
    const existing = readVideoAnalyzeSession();
    result = {
      type: 'error',
      message: failureMessage(error),
      canResume: existing != null && isSessionResumable(existing, input.nowMs()),
    };
  }
  if (active?.promise === currentPromise()) active = null;
  emitComplete(result);
  return result;
}

/**
 * A clip this run did not finish. Give-up keeps the handle and a non-terminal
 * status. A completed clip we could not re-fetch is also still owed a result.
 */
function runLeftClipOpen(outcome: { session: VideoAnalyzeSession; clips: ClipRunResult[] }): boolean {
  if (outcome.clips.some((clip) => clip.status === 'timeout')) return true;
  return outcome.session.clips.some((clip) => {
    if (clip.status === 'completed' || clip.status === 'failed' || clip.status === 'cancelled') return false;
    return clipCanRefetch(clip);
  });
}

function finishOutcome(
  outcome: Awaited<ReturnType<typeof runClips>>,
  input: StartVideoAnalysisInput,
): VideoAnalysisResult {
  const leftOpen = runLeftClipOpen(outcome);
  if (leftOpen && isSessionResumable(outcome.session, input.nowMs())) {
    const rateLimited = outcome.clips.some((clip) => clip.status === 'timeout' && clip.errorCode === 'rate_limited');
    return {
      type: 'failed',
      message: rateLimited ? STATUS_RATE_LIMITED_RESUME_JA : CLIP_GIVE_UP_RESUME_JA,
      canResume: true,
    };
  }
  const observations = outcome.clips.flatMap((clip) => clip.observations);
  const everyClipFailed =
    outcome.clips.length > 0 &&
    outcome.clips.every(
      (clip) =>
        clip.status === 'failed' ||
        clip.status === 'cancelled' ||
        clip.status === 'start_failed' ||
        clip.status === 'timeout' ||
        clip.status === 'not_started',
    );
  // A non-resumable give-up still builds a draft so finished observations
  // and the open clips (shown as failed) are not thrown away.
  if (!leftOpen && everyClipFailed && observations.length === 0) {
    const canResume = isSessionResumable(outcome.session, input.nowMs());
    if (!canResume) clearVideoAnalyzeSession();
    return {
      type: 'failed',
      message: outcome.notice ?? '動画解析に失敗しました',
      canResume,
    };
  }
  const coverage = coverageFromClipResults(outcome.clips, outcome.session.durationSec ?? null);
  const reconcileInput = buildReconcileInput({
    observations,
    coverage,
    videoMeta: { retrievedAt: new Date(input.nowMs()).toISOString(), expiresAt: null },
    ...(outcome.session.description ? { description: outcome.session.description } : {}),
  });
  const draft = reconcileDraft(reconcileInput);
  const failedClips = reviewClipFailures(outcome.clips, input.mode);
  const reviewId = putVideoReviewSession({
    sourceUrl: outcome.session.sourceUrl,
    videoId: outcome.session.videoId,
    modelId: GEMINI_MODEL_ID,
    draft,
    title: outcome.session.title ?? input.title,
    ...(outcome.notice ? { notice: outcome.notice } : {}),
    ...(failedClips.length > 0 ? { failedClips } : {}),
  });
  // Not cleared here: emitComplete clears it once a screen receives the review.
  return outcome.notice ? { type: 'review', reviewId, notice: outcome.notice } : { type: 'review', reviewId };
}

/**
 * Failed, cancelled, give-up, and (on resume) never-sent clips.
 * A fresh run's not_started tail keeps the start-failure notice instead of
 * the app-closed phrase. Clips stopped because consent was withdrawn name
 * that reason so the unstarted ranges stay visible. The phrase is fixed Japanese.
 */
function reviewClipFailures(clips: ClipRunResult[], mode: 'fresh' | 'resume'): VideoReviewClipFailure[] {
  const rows: VideoReviewClipFailure[] = [];
  for (const clip of clips) {
    if (clip.status === 'not_started') {
      if (clip.errorCode === 'consent_revoked') {
        rows.push({ start: clip.start, end: clip.end, reasonJa: CONSENT_REVOKED_CLIP_JA });
        continue;
      }
      if (mode !== 'resume') continue;
      rows.push({ start: clip.start, end: clip.end, reasonJa: NOT_STARTED_CLOSED_JA });
      continue;
    }
    if (clip.status !== 'failed' && clip.status !== 'cancelled' && clip.status !== 'timeout') continue;
    const code = clip.status === 'cancelled' ? 'cancelled' : clip.errorCode;
    rows.push({ start: clip.start, end: clip.end, reasonJa: clipFailureReasonJa(code) });
  }
  return rows;
}

/** Test-only. Does not cancel an in-flight loop; call it after the loop has settled. */
export function resetVideoAnalysisRunForTests(): void {
  listeners.clear();
  active = null;
  pendingResult = null;
  interactionGate = 0;
  consentRevoked = false;
}

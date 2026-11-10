import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';

import {
  buildReconcileInput,
  coverageFromClipResults,
  runClipsSequentially,
  type VideoAnalyzeCaller,
} from './videoAnalyzeFlow';
import {
  clearVideoAnalyzeSession,
  isSessionResumable,
  putVideoAnalyzeSession,
  readVideoAnalyzeSession,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';
import { putVideoReviewSession } from './videoReviewStore';

export type VideoAnalysisResult =
  | { type: 'review'; reviewId: string }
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
};

type ActiveRun = {
  session: VideoAnalyzeSession;
  promise: Promise<VideoAnalysisResult>;
};

const listeners = new Set<VideoAnalysisListener>();
let active: ActiveRun | null = null;

export function videoAnalysisInFlight(): boolean {
  return active != null;
}

/**
 * The mounted import screen listens here. A remount replaces the previous
 * listener and immediately receives the in-flight session, if any.
 */
export function registerVideoAnalysisListener(listener: VideoAnalysisListener): () => void {
  listeners.add(listener);
  if (active) listener.onSession(active.session);
  return () => {
    listeners.delete(listener);
  };
}

function emitSession(session: VideoAnalyzeSession): void {
  if (active) active.session = session;
  for (const listener of [...listeners]) listener.onSession(session);
}

function emitComplete(result: VideoAnalysisResult): void {
  for (const listener of [...listeners]) listener.onComplete(result);
}

function failureMessage(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error;
  return '動画解析に失敗しました';
}

/**
 * One clip loop at a time. A second call while that loop is running returns
 * the same promise and does not start a clip that already has a handle.
 */
export function startVideoAnalysis(input: StartVideoAnalysisInput): Promise<VideoAnalysisResult> {
  if (active) return active.promise;
  let promise!: Promise<VideoAnalysisResult>;
  promise = runAnalysis(input, () => promise);
  active = { session: input.session, promise };
  emitSession(input.session);
  return promise;
}

async function runAnalysis(
  input: StartVideoAnalysisInput,
  currentPromise: () => Promise<VideoAnalysisResult>,
): Promise<VideoAnalysisResult> {
  let result: VideoAnalysisResult;
  try {
    putVideoAnalyzeSession(input.session);
    const outcome = await runClipsSequentially({
      session: input.session,
      token: input.token,
      youtubeConsent: true,
      geminiConsent: true,
      client: input.client,
      nowMs: input.nowMs,
      sleep: input.sleep,
      onSession: (next) => {
        putVideoAnalyzeSession(next);
        emitSession(next);
      },
    });
    result = finishOutcome(outcome, input);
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

function finishOutcome(
  outcome: Awaited<ReturnType<typeof runClipsSequentially>>,
  input: StartVideoAnalysisInput,
): VideoAnalysisResult {
  const observations = outcome.clips.flatMap((clip) => clip.observations);
  const everyClipFailed =
    outcome.clips.length > 0 &&
    outcome.clips.every(
      (clip) =>
        clip.status === 'failed' ||
        clip.status === 'cancelled' ||
        clip.status === 'start_failed' ||
        clip.status === 'timeout',
    );
  if (everyClipFailed && observations.length === 0) {
    const canResume = isSessionResumable(outcome.session, input.nowMs());
    if (!canResume) clearVideoAnalyzeSession();
    return { type: 'failed', message: '動画解析に失敗しました', canResume };
  }
  const coverage = coverageFromClipResults(outcome.clips, outcome.session.durationSec ?? null);
  const reconcileInput = buildReconcileInput({
    observations,
    coverage,
    videoMeta: { retrievedAt: new Date(input.nowMs()).toISOString(), expiresAt: null },
    ...(outcome.session.description ? { description: outcome.session.description } : {}),
  });
  const draft = reconcileDraft(reconcileInput);
  const reviewId = putVideoReviewSession({
    sourceUrl: outcome.session.sourceUrl,
    videoId: outcome.session.videoId,
    modelId: GEMINI_MODEL_ID,
    draft,
    title: input.title,
  });
  clearVideoAnalyzeSession();
  return { type: 'review', reviewId };
}

/** Test-only. Does not cancel an in-flight loop; call it after the loop has settled. */
export function resetVideoAnalysisRunForTests(): void {
  listeners.clear();
  active = null;
}

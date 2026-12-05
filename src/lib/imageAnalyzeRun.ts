import { POLL_INTERVAL_MS } from '@/src/shared/gemini/constants';

import type { ImageStartResult, ImageStatusResult } from './imageAnalyzeClient';
import {
  clearImageAnalyzeSession,
  flushImageAnalyzeSessionStore,
  isImageSessionKept,
  isImageSessionResumable,
  isUnopenedImageResult,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  type ImageAnalyzeSession,
} from './imageAnalyzeSession';
import {
  IMAGE_NO_RECIPE_MESSAGE,
  IMAGE_PHOTOS_AGAIN_MESSAGE,
  IMAGE_RESULT_GONE_MESSAGE,
  IMAGE_UNOPENED_RESULT_MESSAGE,
  imageErrorMessage,
} from './imageImport/messages';
import { hashExtractorToken } from './imageImport/tokenHash';
import type { ImageJpegPayload, ImageRecipeDraft } from './imageImport/types';
import { putImageReviewSession } from './imageReviewStore';
import { waitForClipPoll } from './videoAnalyzePollWait';

export type ImageAnalyzeCaller = {
  start: (input: { images: ImageJpegPayload[]; fallbackOf?: string }) => Promise<ImageStartResult>;
  status: (input: { handle: string }) => Promise<ImageStatusResult>;
};

export type ImageConsentValue = 'granted' | 'declined' | null;

export type ImageAnalysisResult =
  | { type: 'review'; reviewId: string; recipeCount: number }
  | { type: 'empty'; message: string }
  | { type: 'unopened'; message: string }
  | { type: 'failed'; message: string; canResume: boolean }
  | { type: 'error'; message: string; canResume: boolean };

export type ImageAnalysisListener = {
  onSession: (session: ImageAnalyzeSession) => void;
  onComplete: (result: ImageAnalysisResult) => void;
};

export type StartImageAnalysisInput = {
  token: string;
  /** Null when this process no longer has the JPEG bytes (resume after restart). */
  images: ImageJpegPayload[] | null;
  client: ImageAnalyzeCaller;
  mode: 'fresh' | 'resume';
  /** Reads gemini_image_consent. Every start aborts unless this returns granted. */
  readConsent: () => Promise<ImageConsentValue>;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
};

type ActiveRun = {
  session: ImageAnalyzeSession | null;
  promise: Promise<ImageAnalysisResult>;
};

const AMBIGUOUS_START = new Set(['timeout', 'extractor_unreachable', 'extractor_bad_response']);

const listeners = new Set<ImageAnalysisListener>();
let active: ActiveRun | null = null;
let pendingResult: ImageAnalysisResult | null = null;
/** JPEG bytes for a same-process resume. Never written to disk. */
let heldImages: ImageJpegPayload[] | null = null;
/** Bumped on revoke so an in-flight loop cannot start another interaction. */
let interactionGate = 0;

export function imageAnalysisInFlight(): boolean {
  return active != null;
}

export function registerImageAnalysisListener(listener: ImageAnalysisListener): () => void {
  listeners.add(listener);
  // A result stored while the screen was gone wins over a run that is already finished
  // but has not cleared its lock yet. Otherwise the remount only sees the old session.
  if (pendingResult) {
    const waiting = pendingResult;
    pendingResult = null;
    listener.onComplete(waiting);
  } else if (active?.session) {
    listener.onSession(active.session);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** The screen went away while a listener was still registered. Keep the result for the next mount. */
export function retainImageAnalysisResult(result: ImageAnalysisResult): void {
  pendingResult = result;
}

function emitSession(session: ImageAnalyzeSession): void {
  if (active) active.session = session;
  for (const listener of [...listeners]) listener.onSession(session);
}

function emitComplete(result: ImageAnalysisResult): void {
  if (listeners.size === 0) {
    pendingResult = result;
    return;
  }
  pendingResult = null;
  for (const listener of [...listeners]) listener.onComplete(result);
}

function releaseImages(images: ImageJpegPayload[] | null): void {
  if (!images) return;
  for (const image of images) image.data = '';
}

function dropHeldImages(): void {
  releaseImages(heldImages);
  heldImages = null;
}

function hasHeldImages(): boolean {
  return Boolean(heldImages && heldImages.some((image) => image.data.length > 0));
}

/** Drop prepared bytes that this run did not adopt. */
function releaseLoose(images: ImageJpegPayload[] | null): void {
  if (!images || images === heldImages) return;
  releaseImages(images);
}

function remember(session: ImageAnalyzeSession): void {
  putImageAnalyzeSession(session);
  emitSession(session);
}

/**
 * Stop any new Gemini start. An already-started handle may still be polled.
 * Clears the only in-memory copy of the JPEGs.
 */
export function revokeImageAnalysisConsent(): void {
  interactionGate += 1;
  dropHeldImages();
}

/** User confirmed they do not want the stored result. */
export function discardImageAnalysisResult(): void {
  dropHeldImages();
  clearImageAnalyzeSession();
}

export function startImageAnalysis(input: StartImageAnalysisInput): Promise<ImageAnalysisResult> {
  if (active) return active.promise;
  pendingResult = null;
  const run: ActiveRun = {
    session: readImageAnalyzeSession(),
    promise: Promise.resolve({ type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false }),
  };
  const promise = runAnalysis(input, run).finally(() => {
    if (active === run) active = null;
  });
  run.promise = promise;
  active = run;
  return promise;
}

async function runAnalysis(input: StartImageAnalysisInput, run: ActiveRun): Promise<ImageAnalysisResult> {
  const nowMs = input.nowMs ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms: number) => waitForClipPoll(ms));
  const interval = input.pollIntervalMs ?? POLL_INTERVAL_MS;
  const runGate = interactionGate;
  let result: ImageAnalysisResult;
  try {
    result = await pollLoop({ ...input, nowMs, sleep, interval, runGate });
  } catch {
    dropHeldImages();
    result = { type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false };
  }
  if (active === run) active = null;
  emitComplete(result);
  return result;
}

type LoopInput = Omit<StartImageAnalysisInput, 'nowMs' | 'sleep' | 'pollIntervalMs'> & {
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  interval: number;
  runGate: number;
};

async function consentAllows(input: LoopInput): Promise<boolean> {
  if (input.runGate !== interactionGate) return false;
  let consent: ImageConsentValue = null;
  try {
    consent = await input.readConsent();
  } catch {
    return false;
  }
  return input.runGate === interactionGate && consent === 'granted';
}

async function pollLoop(input: LoopInput): Promise<ImageAnalysisResult> {
  let session = readImageAnalyzeSession();
  if (input.mode === 'fresh') {
    if (session && isUnopenedImageResult(session, input.nowMs())) {
      releaseLoose(input.images);
      return { type: 'unopened', message: IMAGE_UNOPENED_RESULT_MESSAGE };
    }
    const pages = input.images;
    if (!pages || pages.length === 0 || pages.some((image) => image.data.length === 0)) {
      return { type: 'error', message: imageErrorMessage('invalid_images'), canResume: false };
    }
    if (!(await consentAllows(input))) {
      releaseLoose(pages);
      return { type: 'error', message: imageErrorMessage('consent_declined'), canResume: false };
    }
    let tokenHash: string;
    try {
      tokenHash = await hashExtractorToken(input.token);
    } catch {
      releaseLoose(pages);
      return { type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false };
    }
    if (!(await consentAllows(input))) {
      releaseLoose(pages);
      return { type: 'error', message: imageErrorMessage('consent_declined'), canResume: false };
    }
    if (heldImages && heldImages !== pages) releaseImages(heldImages);
    heldImages = pages;
    const started = await input.client.start({ images: pages });
    if (!started.ok) {
      dropHeldImages();
      return { type: 'error', message: started.message, canResume: false };
    }
    session = {
      handle: started.handle,
      issuedAtIso: new Date(input.nowMs()).toISOString(),
      role: started.model,
      modelId: '',
      pageCount: pages.length,
      fallbackUsed: started.model === 'fallback',
      tokenHash,
      status: 'in_progress',
    };
    remember(session);
    await flushImageAnalyzeSessionStore();
  } else {
    if (session?.status === 'completed') {
      const recipes = session.recipes ?? [];
      if (recipes.length === 0) {
        clearImageAnalyzeSession();
        dropHeldImages();
        return { type: 'empty', message: IMAGE_NO_RECIPE_MESSAGE };
      }
      if (!isImageSessionKept(session, input.nowMs())) {
        clearImageAnalyzeSession();
        dropHeldImages();
        return { type: 'error', message: imageErrorMessage('expired_handle'), canResume: false };
      }
      dropHeldImages();
      return finishCompleted(recipes, session.modelId);
    }
    if (!session || !isImageSessionResumable(session, input.nowMs())) {
      clearImageAnalyzeSession();
      return { type: 'error', message: imageErrorMessage('expired_handle'), canResume: false };
    }
    const hash = await hashExtractorToken(input.token).catch(() => '');
    if (!hash || !session.tokenHash || session.tokenHash !== hash) {
      clearImageAnalyzeSession();
      dropHeldImages();
      return { type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false };
    }
    if (!hasHeldImages() && input.images && input.images.some((image) => image.data.length > 0)) {
      heldImages = input.images;
    }
    remember(session);
  }
  if (!session) {
    return { type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false };
  }

  for (;;) {
    const status = await input.client.status({ handle: session.handle });
    if (!status.ok) {
      if (status.code === 'result_gone' || status.code === 'invalid_handle') {
        clearImageAnalyzeSession();
        dropHeldImages();
        const message = status.code === 'invalid_handle' ? IMAGE_RESULT_GONE_MESSAGE : imageErrorMessage('result_gone');
        return { type: 'error', message, canResume: false };
      }
      if (status.code === 'expired_handle') {
        clearImageAnalyzeSession();
        dropHeldImages();
        return { type: 'error', message: imageErrorMessage('expired_handle'), canResume: false };
      }
      const resumable = isImageSessionResumable(session, input.nowMs());
      return { type: 'error', message: status.message, canResume: resumable };
    }
    if (status.status === 'completed') {
      const modelId = status.modelId || session.modelId;
      const next: ImageAnalyzeSession = {
        ...session,
        role: status.model,
        modelId,
        status: 'completed',
        recipes: status.recipes,
      };
      remember(next);
      await flushImageAnalyzeSessionStore();
      dropHeldImages();
      return finishCompleted(status.recipes, modelId);
    }
    if (status.status === 'failed') {
      const hadImages = hasHeldImages();
      const outcome = await maybeFallback(input, session, status.fallbackAvailable, true);
      session = readImageAnalyzeSession() ?? session;
      if (outcome.type === 'stop') return switchedResult(input, session);
      if (outcome.type === 'switched') {
        await input.sleep(input.interval);
        continue;
      }
      if (outcome.type === 'ambiguous') {
        const resumable = isImageSessionResumable(session, input.nowMs());
        return { type: 'error', message: imageErrorMessage(outcome.code), canResume: resumable };
      }
      if (outcome.type === 'lost') {
        clearImageAnalyzeSession();
        dropHeldImages();
        return { type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false };
      }
      if (outcome.type === 'denied') {
        clearImageAnalyzeSession();
        dropHeldImages();
        return { type: 'error', message: imageErrorMessage('consent_declined'), canResume: false };
      }
      clearImageAnalyzeSession();
      dropHeldImages();
      if (!hadImages) {
        return { type: 'failed', message: IMAGE_PHOTOS_AGAIN_MESSAGE, canResume: false };
      }
      const code = status.errorCode === 'quota_exhausted' ? 'quota_exhausted' : 'gemini_failed';
      return { type: 'failed', message: imageErrorMessage(code), canResume: false };
    }
    const outcome = await maybeFallback(input, session, status.fallbackAvailable, false);
    session = readImageAnalyzeSession() ?? session;
    if (outcome.type === 'stop') return switchedResult(input, session);
    if (outcome.type === 'ambiguous') {
      const resumable = isImageSessionResumable(session, input.nowMs());
      return { type: 'error', message: imageErrorMessage(outcome.code), canResume: resumable };
    }
    if (outcome.type === 'lost') {
      clearImageAnalyzeSession();
      dropHeldImages();
      return { type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false };
    }
    await input.sleep(input.interval);
  }
}

type FallbackOutcome =
  | { type: 'switched' }
  | { type: 'noop' }
  | { type: 'stop' }
  | { type: 'ambiguous'; code: string }
  | { type: 'lost' }
  | { type: 'denied' }
  | { type: 'failed' };

async function maybeFallback(
  input: LoopInput,
  session: ImageAnalyzeSession,
  fallbackAvailable: boolean,
  primaryFailed: boolean,
): Promise<FallbackOutcome> {
  if (!fallbackAvailable || session.fallbackUsed) return { type: 'noop' };
  if (!(await consentAllows(input))) {
    dropHeldImages();
    return { type: 'denied' };
  }
  const pages = heldImages;
  if (!pages || pages.some((image) => image.data.length === 0)) return { type: 'noop' };
  if (!(await consentAllows(input))) {
    dropHeldImages();
    return { type: 'denied' };
  }
  const started = await input.client.start({ images: pages, fallbackOf: session.handle });
  if (!started.ok) {
    if (started.code === 'rate_limited' || started.code === 'quota_exhausted') {
      remember({ ...session, fallbackUsed: true });
      await flushImageAnalyzeSessionStore();
      dropHeldImages();
      return { type: 'stop' };
    }
    if (AMBIGUOUS_START.has(started.code)) {
      return { type: 'ambiguous', code: started.code };
    }
    if (started.code === 'fallback_used' || started.code === 'invalid_handle') {
      if (!primaryFailed && started.code === 'fallback_used') {
        remember({ ...session, fallbackUsed: true });
        await flushImageAnalyzeSessionStore();
        return { type: 'noop' };
      }
      return { type: 'lost' };
    }
    if (!primaryFailed) {
      remember({ ...session, fallbackUsed: true });
      await flushImageAnalyzeSessionStore();
      return { type: 'noop' };
    }
    return { type: 'failed' };
  }
  const switched: ImageAnalyzeSession = {
    ...session,
    handle: started.handle,
    issuedAtIso: new Date(input.nowMs()).toISOString(),
    role: 'fallback',
    fallbackUsed: true,
    status: 'in_progress',
  };
  remember(switched);
  await flushImageAnalyzeSessionStore();
  dropHeldImages();
  return { type: 'switched' };
}

function switchedResult(input: LoopInput, session: ImageAnalyzeSession): ImageAnalysisResult {
  const resumable = isImageSessionResumable(session, input.nowMs());
  return { type: 'error', message: imageErrorMessage('rate_limited'), canResume: resumable };
}

function finishCompleted(recipes: ImageRecipeDraft[], modelId: string): ImageAnalysisResult {
  if (recipes.length === 0) {
    clearImageAnalyzeSession();
    return { type: 'empty', message: IMAGE_NO_RECIPE_MESSAGE };
  }
  const reviewId = putImageReviewSession({ recipes, modelId, selectedIndex: 0 });
  return { type: 'review', reviewId, recipeCount: recipes.length };
}

/** Test-only. Drops the in-flight lock, held JPEGs, and a result nobody collected. */
export function resetImageAnalysisForTests(): void {
  dropHeldImages();
  interactionGate = 0;
  active = null;
  pendingResult = null;
  listeners.clear();
}

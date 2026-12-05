import { POLL_INTERVAL_MS } from '@/src/shared/gemini/constants';

import type { ImageStartResult, ImageStatusResult } from './imageAnalyzeClient';
import {
  clearImageAnalyzeSession,
  flushImageAnalyzeSessionStore,
  isImageSessionKept,
  isImageSessionResumable,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  type ImageAnalyzeSession,
} from './imageAnalyzeSession';
import {
  IMAGE_NO_RECIPE_MESSAGE,
  IMAGE_PHOTOS_AGAIN_MESSAGE,
  imageErrorMessage,
} from './imageImport/messages';
import type { ImageJpegPayload, ImageRecipeDraft } from './imageImport/types';
import { putImageReviewSession } from './imageReviewStore';
import { waitForClipPoll } from './videoAnalyzePollWait';

export type ImageAnalyzeCaller = {
  start: (input: { images: ImageJpegPayload[]; fallbackOf?: string }) => Promise<ImageStartResult>;
  status: (input: { handle: string }) => Promise<ImageStatusResult>;
};

export type ImageAnalysisResult =
  | { type: 'review'; reviewId: string; recipeCount: number }
  | { type: 'empty'; message: string }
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
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
};

type ActiveRun = {
  session: ImageAnalyzeSession | null;
  promise: Promise<ImageAnalysisResult>;
};

const listeners = new Set<ImageAnalysisListener>();
let active: ActiveRun | null = null;
let pendingResult: ImageAnalysisResult | null = null;

export function imageAnalysisInFlight(): boolean {
  return active != null;
}

export function registerImageAnalysisListener(listener: ImageAnalysisListener): () => void {
  listeners.add(listener);
  if (active?.session) listener.onSession(active.session);
  else if (pendingResult) {
    const waiting = pendingResult;
    pendingResult = null;
    listener.onComplete(waiting);
  }
  return () => {
    listeners.delete(listener);
  };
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

function remember(session: ImageAnalyzeSession): void {
  putImageAnalyzeSession(session);
  emitSession(session);
}

export function startImageAnalysis(input: StartImageAnalysisInput): Promise<ImageAnalysisResult> {
  if (active) return active.promise;
  pendingResult = null;
  let promise!: Promise<ImageAnalysisResult>;
  promise = runAnalysis(input).finally(() => {
    if (active?.promise === promise) active = null;
  });
  active = { session: readImageAnalyzeSession(), promise };
  return promise;
}

async function runAnalysis(input: StartImageAnalysisInput): Promise<ImageAnalysisResult> {
  const nowMs = input.nowMs ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms: number) => waitForClipPoll(ms));
  const interval = input.pollIntervalMs ?? POLL_INTERVAL_MS;
  let images = input.images;
  let result: ImageAnalysisResult;
  try {
    result = await pollLoop({ ...input, nowMs, sleep, interval, images: () => images, setImages: (next) => { images = next; } });
  } catch {
    result = { type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false };
  } finally {
    releaseImages(images);
    images = null;
  }
  emitComplete(result);
  return result;
}

type LoopInput = Omit<StartImageAnalysisInput, 'images' | 'nowMs' | 'sleep' | 'pollIntervalMs'> & {
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  interval: number;
  images: () => ImageJpegPayload[] | null;
  setImages: (next: ImageJpegPayload[] | null) => void;
};

async function pollLoop(input: LoopInput): Promise<ImageAnalysisResult> {
  let session = readImageAnalyzeSession();
  if (input.mode === 'fresh') {
    const pages = input.images();
    if (!pages || pages.length === 0) {
      return { type: 'error', message: imageErrorMessage('invalid_images'), canResume: false };
    }
    const started = await input.client.start({ images: pages });
    if (!started.ok) {
      return { type: 'error', message: started.message, canResume: false };
    }
    session = {
      handle: started.handle,
      issuedAtIso: new Date(input.nowMs()).toISOString(),
      role: started.model,
      modelId: '',
      pageCount: pages.length,
      fallbackUsed: started.model === 'fallback',
      status: 'in_progress',
    };
    remember(session);
    await flushImageAnalyzeSessionStore();
  } else {
    if (session?.status === 'completed' && session.recipes && isImageSessionKept(session, input.nowMs())) {
      return finishCompleted(session.recipes, session.modelId);
    }
    if (!session || !isImageSessionResumable(session, input.nowMs())) {
      clearImageAnalyzeSession();
      return { type: 'error', message: imageErrorMessage('expired_handle'), canResume: false };
    }
    remember(session);
  }
  if (!session) {
    return { type: 'error', message: imageErrorMessage('gemini_failed'), canResume: false };
  }

  for (;;) {
    const status = await input.client.status({ handle: session.handle });
    if (!status.ok) {
      if (status.code === 'result_gone') {
        clearImageAnalyzeSession();
        input.setImages(null);
        return { type: 'error', message: imageErrorMessage('result_gone'), canResume: false };
      }
      if (status.code === 'expired_handle') {
        clearImageAnalyzeSession();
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
      dropImages(input);
      return finishCompleted(status.recipes, modelId);
    }
    if (status.status === 'failed') {
      const hadImages = hasImages(input);
      const outcome = await maybeFallback(input, session, status.fallbackAvailable);
      session = readImageAnalyzeSession() ?? session;
      if (outcome === 'stop') return switchedResult(input, session);
      if (outcome === 'switched') {
        await input.sleep(input.interval);
        continue;
      }
      clearImageAnalyzeSession();
      dropImages(input);
      if (!hadImages) {
        return { type: 'failed', message: IMAGE_PHOTOS_AGAIN_MESSAGE, canResume: false };
      }
      const code = status.errorCode === 'quota_exhausted' ? 'quota_exhausted' : 'gemini_failed';
      return { type: 'failed', message: imageErrorMessage(code), canResume: false };
    }
    const outcome = await maybeFallback(input, session, status.fallbackAvailable);
    session = readImageAnalyzeSession() ?? session;
    if (outcome === 'stop') return switchedResult(input, session);
    await input.sleep(input.interval);
  }
}

function hasImages(input: LoopInput): boolean {
  const pages = input.images();
  return Boolean(pages && pages.some((image) => image.data.length > 0));
}

function dropImages(input: LoopInput): void {
  releaseImages(input.images());
  input.setImages(null);
}

type FallbackOutcome = 'switched' | 'noop' | 'stop';

async function maybeFallback(
  input: LoopInput,
  session: ImageAnalyzeSession,
  fallbackAvailable: boolean,
): Promise<FallbackOutcome> {
  if (!fallbackAvailable || session.fallbackUsed) return 'noop';
  const pages = input.images();
  if (!pages || pages.some((image) => image.data.length === 0)) return 'noop';
  const started = await input.client.start({ images: pages, fallbackOf: session.handle });
  const next: ImageAnalyzeSession = { ...session, fallbackUsed: true };
  if (!started.ok) {
    if (started.code === 'rate_limited' || started.code === 'quota_exhausted') {
      remember(next);
      return 'stop';
    }
    remember(next);
    await flushImageAnalyzeSessionStore();
    return 'noop';
  }
  const switched: ImageAnalyzeSession = {
    ...next,
    handle: started.handle,
    issuedAtIso: new Date(input.nowMs()).toISOString(),
    role: 'fallback',
    fallbackUsed: true,
    status: 'in_progress',
  };
  remember(switched);
  await flushImageAnalyzeSessionStore();
  return 'switched';
}

function switchedResult(input: LoopInput, session: ImageAnalyzeSession): ImageAnalysisResult {
  const resumable = isImageSessionResumable(session, input.nowMs());
  return { type: 'error', message: imageErrorMessage('rate_limited'), canResume: resumable };
}

function finishCompleted(recipes: ImageRecipeDraft[], modelId: string): ImageAnalysisResult {
  if (recipes.length === 0) {
    return { type: 'empty', message: IMAGE_NO_RECIPE_MESSAGE };
  }
  const reviewId = putImageReviewSession({ recipes, modelId, selectedIndex: 0 });
  return { type: 'review', reviewId, recipeCount: recipes.length };
}

/** Test-only. Drops the in-flight lock and a result nobody collected. */
export function resetImageAnalysisForTests(): void {
  active = null;
  pendingResult = null;
  listeners.clear();
}

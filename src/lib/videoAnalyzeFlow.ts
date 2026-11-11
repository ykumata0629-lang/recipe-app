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

/**
 * Start and poll each planned clip one at a time.
 * The handle is written into the session before polling so a later resume can skip start.
 * Observations come only from status and are not stored on the session.
 */
export async function runClipsSequentially(input: {
  session: VideoAnalyzeSession;
  token: string;
  youtubeConsent: boolean;
  geminiConsent: boolean;
  client: VideoAnalyzeCaller;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Awaited so a new handle is stored before the first poll. */
  onSession: (session: VideoAnalyzeSession) => void | Promise<void>;
  /**
   * Only a fresh run passes true. Otherwise (resume, or omitted) clips without a
   * handle are reported as not_started and requestVideoStart is never called.
   */
  allowStart?: boolean;
  pollIntervalMs?: number;
  giveUpMs?: number;
}): Promise<{ session: VideoAnalyzeSession; clips: ClipRunResult[] }> {
  let session = input.session;
  const results: ClipRunResult[] = [];
  const interval = input.pollIntervalMs ?? POLL_INTERVAL_MS;
  const giveUpMs = input.giveUpMs ?? GIVE_UP_MS;
  const planned = session.clips.map((clip) => ({ start: clip.start, end: clip.end }));

  for (const window of planned) {
    let clip = findClip(session, window.start, window.end) ?? {
      start: window.start,
      end: window.end,
      handle: null,
      status: 'unpolled' as const,
    };

    // failed and cancelled are terminal. Resume keeps them and does not start or poll again.
    if (clip.status === 'failed' || clip.status === 'cancelled') {
      results.push({
        start: window.start,
        end: window.end,
        handle: clip.handle,
        status: clip.status,
        observations: [],
      });
      continue;
    }

    if (!clip.handle && input.allowStart !== true) {
      results.push({
        start: window.start,
        end: window.end,
        handle: null,
        status: 'not_started',
        observations: [],
      });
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
        clip = { ...clip, handle: null, status: 'failed' };
        session = withClip(session, clip);
        await input.onSession(session);
        results.push({
          start: window.start,
          end: window.end,
          handle: null,
          status: 'start_failed',
          observations: [],
          errorCode: started.code,
        });
        continue;
      }
      clip = { start: window.start, end: window.end, handle: started.handle, status: 'unpolled' };
      session = withClip(session, clip);
      await input.onSession(session);
    }

    const handle = clip.handle;
    if (!handle) continue;

    const deadline = input.nowMs() + giveUpMs;
    let terminal: ClipRunResult | null = null;
    while (!terminal) {
      const polled = await input.client.requestVideoStatus({
        handle,
        start: window.start,
        end: window.end,
        token: input.token,
      });
      if (polled.ok && polled.status === 'completed') {
        clip = { ...clip, handle, status: 'completed' };
        session = withClip(session, clip);
        await input.onSession(session);
        terminal = {
          start: window.start,
          end: window.end,
          handle,
          status: 'completed',
          observations: polled.observations,
        };
        break;
      }
      if (polled.ok && (polled.status === 'failed' || polled.status === 'cancelled')) {
        const status = polled.status;
        clip = { ...clip, handle, status: sessionStatusFor(status) };
        session = withClip(session, clip);
        await input.onSession(session);
        terminal = {
          start: window.start,
          end: window.end,
          handle,
          status,
          observations: [],
          ...(polled.status === 'failed' ? { errorCode: polled.errorCode } : {}),
        };
        break;
      }
      if (!polled.ok && STOP_POLLING_CODES.has(polled.code)) {
        throw new VideoPollStoppedError(polled.code, polled.message);
      }
      if (!polled.ok && DEAD_HANDLE_CODES.has(polled.code)) {
        clip = { ...clip, handle, status: 'failed' };
        session = withClip(session, clip);
        await input.onSession(session);
        terminal = {
          start: window.start,
          end: window.end,
          handle,
          status: 'failed',
          observations: [],
          errorCode: polled.code,
        };
        break;
      }
      if (polled.ok && polled.status === 'in_progress') {
        clip = { ...clip, handle, status: 'in_progress' };
        session = withClip(session, clip);
        await input.onSession(session);
      }
      if (input.nowMs() >= deadline) {
        clip = { ...clip, handle, status: 'failed' };
        session = withClip(session, clip);
        await input.onSession(session);
        terminal = {
          start: window.start,
          end: window.end,
          handle,
          status: 'timeout',
          observations: [],
          errorCode: polled.ok ? 'timeout' : polled.code,
        };
        break;
      }
      await input.sleep(interval);
    }
    results.push(terminal);
  }

  return { session, clips: results };
}

import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { isKnownClipFailureReasonJa } from './videoAnalyzeFlow';

/** One failed coverage range and its fixed Japanese phrase. Memory only. */
export type VideoReviewClipFailure = {
  start: number;
  end: number;
  reasonJa: string;
};

/** In-memory handoff from clip analysis to the review screen. Not a route param body. */
export type VideoReviewSession = {
  id: string;
  sourceUrl: string;
  videoId: string;
  modelId: typeof GEMINI_MODEL_ID;
  draft: ReconcileDraft;
  title?: string | null;
  /** Partial start failure, shown on the review screen. */
  notice?: string;
  /** Failed coverage ranges. reasonJa is one of the fixed phrases, never a model message. */
  failedClips?: VideoReviewClipFailure[];
};

const sessions = new Map<string, VideoReviewSession>();

let seq = 0;
let currentId: string | null = null;

function nextId(): string {
  seq += 1;
  return `r${seq.toString(36)}`;
}

function sanitizeFailedClips(value: VideoReviewClipFailure[] | undefined): VideoReviewClipFailure[] | undefined {
  if (!value) return undefined;
  const rows: VideoReviewClipFailure[] = [];
  for (const item of value) {
    if (!item) continue;
    if (typeof item.start !== 'number' || !Number.isFinite(item.start)) continue;
    if (typeof item.end !== 'number' || !Number.isFinite(item.end)) continue;
    if (typeof item.reasonJa !== 'string' || !isKnownClipFailureReasonJa(item.reasonJa)) continue;
    rows.push({ start: item.start, end: item.end, reasonJa: item.reasonJa });
  }
  return rows.length > 0 ? rows : undefined;
}

/** A new review replaces any session still sitting in memory. */
export function putVideoReviewSession(input: Omit<VideoReviewSession, 'id'>): string {
  sessions.clear();
  const id = nextId();
  const failedClips = sanitizeFailedClips(input.failedClips);
  const session: VideoReviewSession = {
    id,
    sourceUrl: input.sourceUrl,
    videoId: input.videoId,
    modelId: GEMINI_MODEL_ID,
    draft: input.draft,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.notice ? { notice: input.notice } : {}),
    ...(failedClips ? { failedClips } : {}),
  };
  sessions.set(id, session);
  currentId = id;
  return id;
}

export function readVideoReviewSession(id: string): VideoReviewSession | null {
  return sessions.get(id) ?? null;
}

/** The single current handoff, when the route has no id. */
export function readCurrentVideoReviewSession(): VideoReviewSession | null {
  if (!currentId) return null;
  return sessions.get(currentId) ?? null;
}

export function clearVideoReviewSession(id?: string): void {
  if (id == null) {
    sessions.clear();
    currentId = null;
    return;
  }
  sessions.delete(id);
  if (currentId === id) currentId = null;
}

import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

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
};

const sessions = new Map<string, VideoReviewSession>();

let seq = 0;
let currentId: string | null = null;

function nextId(): string {
  seq += 1;
  return `r${seq.toString(36)}`;
}

/** A new review replaces any session still sitting in memory. */
export function putVideoReviewSession(input: Omit<VideoReviewSession, 'id'>): string {
  sessions.clear();
  const id = nextId();
  const session: VideoReviewSession = { ...input, id, modelId: GEMINI_MODEL_ID };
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

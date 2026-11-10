import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';
import type { DescriptionLine, SourceMeta } from '@/src/shared/reconcile/types';

/** Status of one clip inside the in-memory session. Observations are not stored here. */
export type VideoClipSessionStatus = 'unpolled' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export type VideoAnalyzeClipSession = {
  start: number;
  end: number;
  interactionId: string | null;
  status: VideoClipSessionStatus;
};

/**
 * One in-memory video analysis. A new put replaces the previous session.
 * No raw Gemini payload, token, or API key.
 */
export type VideoAnalyzeSession = {
  videoId: string;
  sourceUrl: string;
  clips: VideoAnalyzeClipSession[];
  createdAtIso: string;
  /** Known length, or null when the plan could not read it. Omitted on older sessions. */
  durationSec?: number | null;
  /** Description lines used at reconcile time. No raw Gemini payload. */
  description?: { lines: DescriptionLine[]; meta: SourceMeta };
  warning?: 'duration_unknown';
};

let current: VideoAnalyzeSession | null = null;

function copyClip(clip: VideoAnalyzeClipSession): VideoAnalyzeClipSession {
  return {
    start: clip.start,
    end: clip.end,
    interactionId: clip.interactionId,
    status: clip.status,
  };
}

function copySession(session: VideoAnalyzeSession): VideoAnalyzeSession {
  return {
    videoId: session.videoId,
    sourceUrl: session.sourceUrl,
    createdAtIso: session.createdAtIso,
    clips: session.clips.map(copyClip),
    ...(session.durationSec !== undefined ? { durationSec: session.durationSec } : {}),
    ...(session.description
      ? {
          description: {
            lines: session.description.lines.map((line) => ({
              name: line.name,
              amountText: line.amountText,
              group: line.group,
            })),
            meta: {
              retrievedAt: session.description.meta.retrievedAt,
              expiresAt: session.description.meta.expiresAt,
            },
          },
        }
      : {}),
    ...(session.warning ? { warning: session.warning } : {}),
  };
}

/** Replace whatever session is in memory. */
export function putVideoAnalyzeSession(session: VideoAnalyzeSession): void {
  current = copySession(session);
}

export function readVideoAnalyzeSession(): VideoAnalyzeSession | null {
  return current ? copySession(current) : null;
}

export function clearVideoAnalyzeSession(): void {
  current = null;
}

/**
 * A clip can be polled again when it already has an interaction id and the
 * last known status is unpolled, in_progress, or completed.
 * failed and cancelled are terminal and are not re-fetched.
 * A clip with no interaction id has nothing to resume.
 */
export function clipCanRefetch(clip: VideoAnalyzeClipSession): boolean {
  if (!clip.interactionId) return false;
  return clip.status === 'unpolled' || clip.status === 'in_progress' || clip.status === 'completed';
}

/**
 * A clip that has not been started yet. Resume should start it, not plan again.
 * Failed or cancelled clips with no id are finished and are not "still to start".
 */
export function clipStillToStart(clip: VideoAnalyzeClipSession): boolean {
  return clip.interactionId == null && clip.status === 'unpolled';
}

/**
 * Resumable when createdAt is a real timestamp, age is within 24h (not in the future),
 * and at least one clip can be re-fetched or is still unstarted.
 * Earlier clips may already be failed.
 */
export function isSessionResumable(session: VideoAnalyzeSession, nowMs: number): boolean {
  const created = Date.parse(session.createdAtIso);
  if (!Number.isFinite(created) || created > nowMs) return false;
  if (nowMs - created > SESSION_TTL_MS) return false;
  return session.clips.some((clip) => clipCanRefetch(clip) || clipStillToStart(clip));
}

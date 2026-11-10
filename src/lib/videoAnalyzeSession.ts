import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';
import type { DescriptionLine, SourceMeta } from '@/src/shared/reconcile/types';

/** SecureStore key. Alphanumeric, ".", "-", and "_" only. Not a secret. */
const STORAGE_KEY = 'video_analyze_session';

/** Status of one clip inside the in-memory session. Observations are not stored here. */
export type VideoClipSessionStatus = 'unpolled' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export type VideoAnalyzeClipSession = {
  start: number;
  end: number;
  handle: string | null;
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
let revision = 0;
let tail: Promise<void> = Promise.resolve();
/** True until a requested delete is known to have removed storage. Blocks a stale hydrate. */
let suppressHydrate = false;

function copyClip(clip: VideoAnalyzeClipSession): VideoAnalyzeClipSession {
  return {
    start: clip.start,
    end: clip.end,
    handle: clip.handle,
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

function enqueue(task: () => Promise<void>): void {
  tail = tail.then(task, task).then(
    () => undefined,
    () => undefined,
  );
}

/** Wait until queued SecureStore reads and writes have settled. Does not read the record. */
export function flushVideoAnalyzeSessionStore(): Promise<void> {
  return tail;
}

async function deleteStored(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await secureDelete(STORAGE_KEY);
      const still = await secureGet(STORAGE_KEY);
      if (still == null || still === '') return true;
    } catch {
      // The stored record can contain a resume handle. Do not log it.
    }
  }
  return false;
}

function persistSnapshot(rev: number, snapshot: VideoAnalyzeSession): void {
  enqueue(async () => {
    if (revision !== rev) return;
    if (!isSessionResumable(snapshot, Date.now())) {
      const removed = await deleteStored();
      if (!removed && revision === rev) suppressHydrate = true;
      return;
    }
    try {
      if (revision !== rev) return;
      await secureSet(STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Keep the in-memory session when the device store is unavailable.
    }
  });
}

/** Replace whatever session is in memory. A still-resumable session is written through. */
export function putVideoAnalyzeSession(session: VideoAnalyzeSession): void {
  current = copySession(session);
  suppressHydrate = false;
  const rev = ++revision;
  persistSnapshot(rev, copySession(current));
}

export function readVideoAnalyzeSession(): VideoAnalyzeSession | null {
  return current ? copySession(current) : null;
}

/** Drop memory and delete the stored record. A failed delete must not be hydrated again. */
export function clearVideoAnalyzeSession(): void {
  current = null;
  suppressHydrate = true;
  const rev = ++revision;
  enqueue(async () => {
    if (revision !== rev) return;
    const removed = await deleteStored();
    if (revision !== rev) return;
    if (removed) suppressHydrate = false;
  });
}

const CLIP_STATUSES = new Set<VideoClipSessionStatus>([
  'unpolled',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
]);

function parseDescription(value: unknown): VideoAnalyzeSession['description'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.lines)) return undefined;
  const meta = record.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const metaRecord = meta as Record<string, unknown>;
  if (typeof metaRecord.retrievedAt !== 'string') return undefined;
  if (metaRecord.expiresAt != null && typeof metaRecord.expiresAt !== 'string') return undefined;
  const lines: DescriptionLine[] = [];
  for (const line of record.lines) {
    if (!line || typeof line !== 'object' || Array.isArray(line)) return undefined;
    const row = line as Record<string, unknown>;
    if (typeof row.name !== 'string') return undefined;
    if (row.amountText != null && typeof row.amountText !== 'string') return undefined;
    if (row.group != null && typeof row.group !== 'string') return undefined;
    lines.push({
      name: row.name,
      amountText: row.amountText == null ? null : row.amountText,
      group: row.group == null ? null : row.group,
    });
  }
  return {
    lines,
    meta: {
      retrievedAt: metaRecord.retrievedAt,
      expiresAt: metaRecord.expiresAt == null ? null : metaRecord.expiresAt,
    },
  };
}

/** Accept only the session fields we persist. Extra keys (token, observations) are dropped. */
function parseStoredSession(raw: string): VideoAnalyzeSession | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.videoId !== 'string' || record.videoId.length === 0) return null;
  if (typeof record.sourceUrl !== 'string') return null;
  if (typeof record.createdAtIso !== 'string') return null;
  if (!Array.isArray(record.clips)) return null;
  const clips: VideoAnalyzeClipSession[] = [];
  for (const item of record.clips) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const clip = item as Record<string, unknown>;
    if (typeof clip.start !== 'number' || !Number.isFinite(clip.start)) return null;
    if (typeof clip.end !== 'number' || !Number.isFinite(clip.end)) return null;
    if (clip.handle != null && typeof clip.handle !== 'string') return null;
    if (typeof clip.status !== 'string' || !CLIP_STATUSES.has(clip.status as VideoClipSessionStatus)) return null;
    clips.push({
      start: clip.start,
      end: clip.end,
      handle: clip.handle == null ? null : clip.handle,
      status: clip.status as VideoClipSessionStatus,
    });
  }
  const session: VideoAnalyzeSession = {
    videoId: record.videoId,
    sourceUrl: record.sourceUrl,
    createdAtIso: record.createdAtIso,
    clips,
  };
  if (record.durationSec === null) session.durationSec = null;
  else if (typeof record.durationSec === 'number' && Number.isFinite(record.durationSec)) {
    session.durationSec = record.durationSec;
  }
  if (record.warning === 'duration_unknown') session.warning = 'duration_unknown';
  const description = parseDescription(record.description);
  if (description) session.description = description;
  return session;
}

/**
 * Load a resumable session after a cold start.
 * Memory wins when this process already has one. Expired or invalid records are deleted.
 * Store failures leave the in-memory session as it is.
 */
export async function hydrateVideoAnalyzeSession(nowMs = Date.now()): Promise<VideoAnalyzeSession | null> {
  if (suppressHydrate) return null;
  if (current) {
    if (!isSessionResumable(current, nowMs)) {
      clearVideoAnalyzeSession();
      return null;
    }
    return copySession(current);
  }
  const revAtStart = revision;
  let raw: string | null = null;
  try {
    raw = await secureGet(STORAGE_KEY);
  } catch {
    return current && !suppressHydrate ? copySession(current) : null;
  }
  if (suppressHydrate || revision !== revAtStart) {
    return current && isSessionResumable(current, nowMs) ? copySession(current) : null;
  }
  if (current) return copySession(current);
  if (raw == null || raw === '') return null;
  const parsed = parseStoredSession(raw);
  if (!parsed || !isSessionResumable(parsed, nowMs)) {
    if (revision === revAtStart && !current) clearVideoAnalyzeSession();
    return null;
  }
  if (suppressHydrate || revision !== revAtStart || current) {
    return current && isSessionResumable(current, nowMs) ? copySession(current) : null;
  }
  current = copySession(parsed);
  return copySession(current);
}

/** Test-only. Simulates process death without deleting the stored record. */
export function forgetVideoAnalyzeSessionMemoryForTests(): void {
  current = null;
}

/**
 * A clip can be polled again when it already has a handle and the
 * last known status is unpolled, in_progress, or completed.
 * failed and cancelled are terminal and are not re-fetched.
 * A clip with no handle has nothing to resume.
 */
export function clipCanRefetch(clip: VideoAnalyzeClipSession): boolean {
  if (!clip.handle) return false;
  return clip.status === 'unpolled' || clip.status === 'in_progress' || clip.status === 'completed';
}

/**
 * A clip that has not been started yet. Resume should start it, not plan again.
 * Failed or cancelled clips with no handle are finished and are not "still to start".
 */
export function clipStillToStart(clip: VideoAnalyzeClipSession): boolean {
  return clip.handle == null && clip.status === 'unpolled';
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

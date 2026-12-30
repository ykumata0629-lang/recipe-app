import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';
import type { DescriptionLine, SourceMeta } from '@/src/shared/reconcile/types';

import { decodeStartFailureNotice, encodeStartFailureNotice, type StoredStartNotice } from './videoAnalyzeNotice';

/** SecureStore key. Alphanumeric, ".", "-", and "_" only. Not a secret. */
const STORAGE_KEY = 'video_analyze_session';

/**
 * Historical iOS SecureStore value cap. Each stored string stays at or under this size.
 * Description lines stay in memory so the record can hold clip handles.
 */
const SECURE_VALUE_LIMIT = 2048;

/** Matches the clip plan cap. Split handles use one key each, `video_analyze_session_h_<n>`. */
const MAX_SPLIT_SLOTS = 8;

/** Shown when this run cannot be written and will not survive leaving the app. */
export const VIDEO_ANALYZE_PERSIST_NOTICE =
  'この解析はアプリを離れると続きません。';

/** Status of one clip inside the in-memory session. Observations are not stored here. */
export type VideoClipSessionStatus = 'unpolled' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export type VideoAnalyzeClipSession = {
  start: number;
  end: number;
  handle: string | null;
  status: VideoClipSessionStatus;
  /**
   * Short allowlisted failure code. Present only for failed or cancelled clips.
   * Not a message, handle, or model text.
   */
  reason?: string;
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
  /**
   * YouTube video title for the editor. Not a recipe invented from speech or
   * the description. Omitted on sessions stored before this field existed.
   */
  title?: string;
  /**
   * In-memory note for the open run (a partial start failure).
   * A known start-failure sentence is stored as a short code and rebuilt on read.
   * Free text is kept in memory only. The code is dropped if the record would
   * pass the SecureStore cap.
   */
  notice?: string;
};

let current: VideoAnalyzeSession | null = null;
let revision = 0;
let tail: Promise<void> = Promise.resolve();
/** True until a requested delete is known to have removed storage. Blocks a stale hydrate. */
let suppressHydrate = false;
let persistNotice: string | null = null;
const persistNoticeListeners = new Set<(notice: string | null) => void>();

function setPersistNotice(notice: string | null): void {
  if (persistNotice === notice) return;
  persistNotice = notice;
  for (const listener of [...persistNoticeListeners]) listener(notice);
}

/**
 * The session flush did not finish in time. Further starts must stop.
 * A later successful write clears this. A write that never finishes leaves it up.
 */
export function noteVideoAnalyzePersistDeferred(): void {
  setPersistNotice(VIDEO_ANALYZE_PERSIST_NOTICE);
}

export function readVideoAnalyzePersistNotice(): string | null {
  return persistNotice;
}

/** The import screen subscribes. The callback runs immediately with the current notice. */
export function subscribeVideoAnalyzePersistNotice(listener: (notice: string | null) => void): () => void {
  persistNoticeListeners.add(listener);
  listener(persistNotice);
  return () => {
    persistNoticeListeners.delete(listener);
  };
}

function handleKey(index: number): string {
  return `${STORAGE_KEY}_h_${index}`;
}

/**
 * Codes a failed clip may keep. Anything else is dropped so a response
 * body cannot land in SecureStore. `unknown` is the fallback the runner stores.
 */
const CLIP_REASON_CODES = new Set<string>([
  'gemini_failed',
  'quota_exhausted',
  'cancelled',
  'timeout',
  'invalid_handle',
  'expired_handle',
  'invalid_clip',
  'invalid_interaction',
  'rate_limited',
  'gemini_error',
  'extractor_unreachable',
  'extractor_bad_response',
  'extractor_not_configured',
  'unauthorized',
  'not_configured',
  'gemini_not_configured',
  'consent_required',
  'invalid_duration',
  'invalid_json',
  'invalid_url',
  'youtube_not_configured',
  'youtube_not_found',
  'youtube_api_error',
  'youtube_unsupported',
  'youtube_consent_required',
  'internal_error',
  'unknown',
]);

/** Allowlisted code, or `unknown` when the input is missing or not on the list. */
export function clipReasonCode(code: string | undefined): string {
  if (code && CLIP_REASON_CODES.has(code)) return code;
  return 'unknown';
}

function storedReason(clip: VideoAnalyzeClipSession): string | undefined {
  if (clip.status !== 'failed' && clip.status !== 'cancelled') return undefined;
  if (clip.reason && CLIP_REASON_CODES.has(clip.reason)) return clip.reason;
  return undefined;
}

function copyClip(clip: VideoAnalyzeClipSession): VideoAnalyzeClipSession {
  const reason = storedReason(clip);
  return {
    start: clip.start,
    end: clip.end,
    handle: clip.handle,
    status: clip.status,
    ...(reason ? { reason } : {}),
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
    ...(session.title ? { title: session.title } : {}),
    ...(session.notice ? { notice: session.notice } : {}),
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

async function deleteSplitHandles(): Promise<boolean> {
  let ok = true;
  for (let index = 0; index < MAX_SPLIT_SLOTS; index += 1) {
    try {
      await secureDelete(handleKey(index));
    } catch {
      ok = false;
    }
  }
  return ok;
}

async function deleteStored(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await secureDelete(STORAGE_KEY);
      const handlesRemoved = await deleteSplitHandles();
      const still = await secureGet(STORAGE_KEY);
      if ((still == null || still === '') && handlesRemoved) return true;
    } catch {
      // The stored record can contain a resume handle. Do not log it.
    }
  }
  return false;
}

function compactRecord(
  session: VideoAnalyzeSession,
  handlesInline: boolean,
  notice: StoredStartNotice | null,
): Record<string, unknown> {
  return {
    videoId: session.videoId,
    sourceUrl: session.sourceUrl,
    createdAtIso: session.createdAtIso,
    ...(session.durationSec !== undefined ? { durationSec: session.durationSec } : {}),
    ...(session.warning ? { warning: session.warning } : {}),
    ...(session.title ? { title: session.title } : {}),
    ...(notice ? { n: notice } : {}),
    clips: session.clips.map((clip, index) => {
      const reason = storedReason(clip);
      if (handlesInline) {
        return {
          start: clip.start,
          end: clip.end,
          handle: clip.handle,
          status: clip.status,
          ...(reason ? { reason } : {}),
        };
      }
      if (clip.handle) {
        return {
          start: clip.start,
          end: clip.end,
          status: clip.status,
          slot: index,
          ...(reason ? { reason } : {}),
        };
      }
      return {
        start: clip.start,
        end: clip.end,
        handle: null,
        status: clip.status,
        ...(reason ? { reason } : {}),
      };
    }),
  };
}

/** Write one shape. False when it cannot fit, with nothing written for that attempt. */
async function writeFitting(
  rev: number,
  snapshot: VideoAnalyzeSession,
  notice: StoredStartNotice | null,
): Promise<boolean> {
  const inline = JSON.stringify(compactRecord(snapshot, true, notice));
  if (inline.length <= SECURE_VALUE_LIMIT) {
    await secureSet(STORAGE_KEY, inline);
    if (revision !== rev) return true;
    await deleteSplitHandles();
    if (revision === rev) setPersistNotice(null);
    return true;
  }
  const shell = JSON.stringify(compactRecord(snapshot, false, notice));
  const handlesFit =
    snapshot.clips.length <= MAX_SPLIT_SLOTS &&
    shell.length <= SECURE_VALUE_LIMIT &&
    snapshot.clips.every((clip) => (clip.handle?.length ?? 0) <= SECURE_VALUE_LIMIT);
  if (!handlesFit) return false;
  await secureSet(STORAGE_KEY, shell);
  if (revision !== rev) return true;
  for (let index = 0; index < snapshot.clips.length; index += 1) {
    const handle = snapshot.clips[index]?.handle;
    if (!handle) continue;
    await secureSet(handleKey(index), handle);
    if (revision !== rev) return true;
  }
  for (let index = 0; index < MAX_SPLIT_SLOTS; index += 1) {
    if (snapshot.clips[index]?.handle) continue;
    try {
      await secureDelete(handleKey(index));
    } catch {
      if (revision === rev) setPersistNotice(VIDEO_ANALYZE_PERSIST_NOTICE);
      return true;
    }
    if (revision !== rev) return true;
  }
  if (revision === rev) setPersistNotice(null);
  return true;
}

async function writeCompact(rev: number, snapshot: VideoAnalyzeSession): Promise<void> {
  const notice = snapshot.notice ? encodeStartFailureNotice(snapshot.notice) : null;
  if (await writeFitting(rev, snapshot, notice)) return;
  // The notice is the first thing dropped when the record would pass the cap.
  if (notice && (await writeFitting(rev, snapshot, null))) return;
  // A long title must not push the handles out of storage. Memory still has it.
  if (snapshot.title) {
    const stripped: VideoAnalyzeSession = { ...snapshot, title: undefined };
    if (await writeFitting(rev, stripped, notice)) return;
    if (notice && (await writeFitting(rev, stripped, null))) return;
  }
  if (revision === rev) setPersistNotice(VIDEO_ANALYZE_PERSIST_NOTICE);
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
      await writeCompact(rev, snapshot);
    } catch {
      // Keep the in-memory session. Do not log the value; it can contain a handle.
      if (revision === rev) setPersistNotice(VIDEO_ANALYZE_PERSIST_NOTICE);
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
  setPersistNotice(null);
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

async function readSplitHandles(raw: string): Promise<Map<number, string> | null> {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return new Map();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
  const clips = (value as { clips?: unknown }).clips;
  if (!Array.isArray(clips)) return new Map();
  const handles = new Map<number, string>();
  for (const item of clips) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const slot = (item as { slot?: unknown }).slot;
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot >= MAX_SPLIT_SLOTS) continue;
    if (handles.has(slot)) continue;
    try {
      const stored = await secureGet(handleKey(slot));
      if (stored) handles.set(slot, stored);
    } catch {
      return null;
    }
  }
  return handles;
}

/** Accept only the session fields we persist. Extra keys (token, observations) are dropped. */
function parseStoredSession(raw: string, handles: ReadonlyMap<number, string> = new Map()): VideoAnalyzeSession | null {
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
    if (typeof clip.status !== 'string' || !CLIP_STATUSES.has(clip.status as VideoClipSessionStatus)) return null;
    let handle: string | null;
    if (typeof clip.slot === 'number') {
      if (!Number.isInteger(clip.slot) || clip.slot < 0 || clip.slot >= MAX_SPLIT_SLOTS) return null;
      const stored = handles.get(clip.slot);
      if (!stored) return null;
      handle = stored;
    } else if (clip.handle == null) {
      handle = null;
    } else if (typeof clip.handle === 'string') {
      handle = clip.handle;
    } else {
      return null;
    }
    const status = clip.status as VideoClipSessionStatus;
    const reason =
      (status === 'failed' || status === 'cancelled') &&
      typeof clip.reason === 'string' &&
      CLIP_REASON_CODES.has(clip.reason)
        ? clip.reason
        : undefined;
    clips.push({
      start: clip.start,
      end: clip.end,
      handle,
      status,
      ...(reason ? { reason } : {}),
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
  if (typeof record.title === 'string' && record.title.trim()) session.title = record.title.trim();
  const description = parseDescription(record.description);
  if (description) session.description = description;
  const notice = noticeFromStored(record.n);
  if (notice) session.notice = notice;
  return session;
}

/** Rebuild a start-failure sentence. Anything else, including free text, is ignored. */
function noticeFromStored(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.k !== 'rl' && row.k !== 'qe' && row.k !== 'gen') return undefined;
  if (typeof row.f !== 'number' || typeof row.t !== 'number') return undefined;
  if (row.s !== 0 && row.s !== 1) return undefined;
  return decodeStartFailureNotice({ k: row.k, f: row.f, t: row.t, s: row.s }) ?? undefined;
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
  const handles = await readSplitHandles(raw);
  if (handles == null) {
    return current && !suppressHydrate && isSessionResumable(current, nowMs) ? copySession(current) : null;
  }
  if (suppressHydrate || revision !== revAtStart) {
    return current && isSessionResumable(current, nowMs) ? copySession(current) : null;
  }
  const parsed = parseStoredSession(raw, handles);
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
 * A clip that has not been started yet. Only a fresh run starts it.
 * Resume never calls start, so this alone does not make a session resumable.
 */
export function clipStillToStart(clip: VideoAnalyzeClipSession): boolean {
  return clip.handle == null && clip.status === 'unpolled';
}

/**
 * Resumable when createdAt is a real timestamp, age is within 24h (not in the future),
 * and at least one clip already has a handle that can be polled again.
 * A session with only unstarted clips is not resumable: resume never starts a Gemini analysis.
 * Earlier clips may already be failed.
 */
export function isSessionResumable(session: VideoAnalyzeSession, nowMs: number): boolean {
  const created = Date.parse(session.createdAtIso);
  if (!Number.isFinite(created) || created > nowMs) return false;
  if (nowMs - created > SESSION_TTL_MS) return false;
  return session.clips.some((clip) => clipCanRefetch(clip));
}

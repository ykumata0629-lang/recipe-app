import type { ConfirmedVideoDraftSession } from './confirmedDraftStore';
import { sourceFreshness } from './reviewState';

/** Slice the editor keeps so save can fail closed without a database write. */
export type VideoDraftSaveSession = {
  provenance: ConfirmedVideoDraftSession['provenance'];
};

export type VideoDraftSaveDecision =
  | { ok: true; persist?: 'gemini_video' }
  | { ok: false; reason: 'missing_session' | 'source_expired_or_unknown' };

export type VideoDraftSaveInput = {
  /** True only on the video-draft edit path. Other routes pass false and are allowed. */
  requested: boolean;
  session: VideoDraftSaveSession | null;
};

/**
 * Fail closed when a video-draft save was requested without a session.
 * A session that carries video provenance may be stored as gemini_video when
 * every present source is fresh at `nowMs`. Expired or unknown sources are
 * refused. Description-only sessions stay allowed when their source is fresh.
 * Expiry fields are read, never rewritten. `requested: false` is always allowed.
 */
export function assertVideoDraftSaveAllowed(
  input: VideoDraftSaveInput,
  nowMs: number,
): VideoDraftSaveDecision {
  if (!input.requested) return { ok: true };
  const session = input.session;
  if (session == null) return { ok: false, reason: 'missing_session' };

  const video = session.provenance.video;
  const description = session.provenance.description;
  const report = sourceFreshness(
    {
      ...(video ? { video: { retrievedAt: video.retrievedAt, expiresAt: video.expiresAt } } : {}),
      ...(description
        ? { description: { retrievedAt: description.retrievedAt, expiresAt: description.expiresAt } }
        : {}),
    },
    nowMs,
  );
  if (video && report.video !== 'fresh') {
    return { ok: false, reason: 'source_expired_or_unknown' };
  }
  if (description && (description.expiresAt == null || report.description !== 'fresh')) {
    return { ok: false, reason: 'source_expired_or_unknown' };
  }
  if (video) return { ok: true, persist: 'gemini_video' };
  return { ok: true };
}

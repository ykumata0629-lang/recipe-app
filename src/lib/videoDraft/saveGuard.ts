import type { ConfirmedVideoDraftSession } from './confirmedDraftStore';
import { sourceFreshness } from './reviewState';

/** Slice the editor keeps so save can fail closed without a database write. */
export type VideoDraftSaveSession = {
  provenance: ConfirmedVideoDraftSession['provenance'];
};

export type VideoDraftSaveDecision =
  | { ok: true }
  | { ok: false; reason: 'persistence_unsupported' | 'missing_session' | 'source_expired_or_unknown' };

export type VideoDraftSaveInput = {
  /** True only on the video-draft edit path. Other routes pass false and are allowed. */
  requested: boolean;
  session: VideoDraftSaveSession | null;
};

/**
 * Fail closed when a video-draft save was requested without a session (S1).
 * Gemini video provenance still cannot be stored. Description-only (or empty)
 * sessions must have every present source fresh at `nowMs`. Expiry fields are
 * read, never rewritten.
 */
export function assertVideoDraftSaveAllowed(
  input: VideoDraftSaveInput,
  nowMs: number,
): VideoDraftSaveDecision {
  if (!input.requested) return { ok: true };
  const session = input.session;
  if (session == null) return { ok: false, reason: 'missing_session' };
  if (session.provenance.video) return { ok: false, reason: 'persistence_unsupported' };

  const description = session.provenance.description;
  const report = sourceFreshness(
    {
      ...(description ? { description: { retrievedAt: description.retrievedAt, expiresAt: description.expiresAt } } : {}),
    },
    nowMs,
  );
  if (description && report.description !== 'fresh') {
    return { ok: false, reason: 'source_expired_or_unknown' };
  }
  return { ok: true };
}

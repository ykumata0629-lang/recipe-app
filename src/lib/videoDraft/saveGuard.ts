import type { ConfirmedVideoDraftSession } from './confirmedDraftStore';

/** Slice the editor keeps so save can fail closed without a database write. */
export type VideoDraftSaveSession = {
  provenance: ConfirmedVideoDraftSession['provenance'];
};

export type VideoDraftSaveDecision =
  | { ok: true }
  | { ok: false; reason: 'persistence_unsupported' };

/**
 * Gemini video provenance cannot be stored yet: `api_source` only accepts
 * youtube, and `api: null` would skip expiry purge. Description-only sessions
 * (no `provenance.video`) are the future path and are allowed.
 * `nowMs` is reserved for a later expiry check.
 */
export function assertVideoDraftSaveAllowed(
  session: VideoDraftSaveSession | null,
  _nowMs: number,
): VideoDraftSaveDecision {
  if (session?.provenance.video) {
    return { ok: false, reason: 'persistence_unsupported' };
  }
  return { ok: true };
}

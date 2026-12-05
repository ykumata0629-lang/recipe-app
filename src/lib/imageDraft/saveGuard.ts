export type ImageDraftSaveSession = {
  batchId: string;
  modelId: string | null;
};

export type ImageDraftSaveDecision =
  | { ok: true; persist?: 'gemini_image' }
  | { ok: false; reason: 'missing_session' };

/**
 * Fail closed when a photo-draft save was requested without a session.
 * A present session is stored as gemini_image. There is no 30-day expiry.
 * `requested: false` is always allowed.
 */
export function assertImageDraftSaveAllowed(input: {
  requested: boolean;
  session: ImageDraftSaveSession | null;
}): ImageDraftSaveDecision {
  if (!input.requested) return { ok: true };
  if (input.session == null || input.session.batchId.trim() === '') {
    return { ok: false, reason: 'missing_session' };
  }
  return { ok: true, persist: 'gemini_image' };
}

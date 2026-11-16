/**
 * Hands a confirmed review draft to the editor. A fresh video source is saved
 * later as gemini_video (user-owned). It must not be stored as youtube, and it
 * must not be stored with api null, which would skip provenance entirely.
 * Model id is null until a caller supplies one. fetchedAt is the video
 * provenance retrievedAt, not "now".
 */
import {
  canConfirm,
  formatConfirmReason,
  provenanceForSave,
  sourceFreshness,
  toRecipeDraftInput,
  type ReviewState,
} from './reviewState';
import type { ConfirmedVideoDraftInput, ConfirmedVideoDraftLabel } from './confirmedDraftStore';
import { extractYouTubeVideoId } from '@/src/shared/youtube/videoId';

export type BuildConfirmedSessionOptions = {
  sourceUrl: string | null;
  label: ConfirmedVideoDraftLabel;
  createdAtIso: string;
  /** Overrides the id parsed from sourceUrl. Null is stored when neither is a video id. */
  videoId?: string | null;
  /** Null when the review path does not know the model. */
  modelId?: string | null;
};

export type BuildConfirmedSessionResult =
  | { ok: true; session: ConfirmedVideoDraftInput }
  | { ok: false; reasons: string[] };

/**
 * Prefix `【group】` onto note/raw text once. A value that already starts with
 * that exact prefix is returned unchanged.
 */
export function ensureGroupPrefix(text: string, group: string | null): string;
export function ensureGroupPrefix(text: string | null, group: string | null): string | null;
export function ensureGroupPrefix(text: string | null, group: string | null): string | null {
  if (group == null || group === '') return text;
  const prefix = `【${group}】`;
  if (text == null || text === '') return prefix;
  if (text.startsWith(prefix)) return text;
  return `${prefix}${text}`;
}

function videoProvenanceRefused(state: ReviewState, nowMs: number): boolean {
  return sourceFreshness(state.provenance, nowMs).video !== 'fresh';
}

/**
 * Build an editor handoff from review state. Caller supplies `nowMs` and
 * `createdAtIso`. Provenance is the save snapshot copied as-is: timestamps are
 * not rewritten to now.
 */
export function buildConfirmedSession(
  state: ReviewState,
  nowMs: number,
  opts: BuildConfirmedSessionOptions,
): BuildConfirmedSessionResult {
  const gate = canConfirm(state, nowMs);
  const reasons = gate.reasons.map(formatConfirmReason);
  if (videoProvenanceRefused(state, nowMs) && !reasons.includes('video_source_expired_or_unknown')) {
    reasons.push('video_source_expired_or_unknown');
  }
  if (reasons.length > 0) return { ok: false, reasons };

  const recipeDraft = toRecipeDraftInput(state, nowMs);
  let ingredientIndex = 0;
  const ingredients = recipeDraft.ingredients.map((ingredient) => {
    while (ingredientIndex < state.materials.length) {
      const row = state.materials[ingredientIndex]!;
      ingredientIndex += 1;
      if (row.removed || row.name.trim() === '') continue;
      return {
        ...ingredient,
        note: ensureGroupPrefix(ingredient.note, row.group),
        raw: ensureGroupPrefix(ingredient.raw, row.group),
      };
    }
    return ingredient;
  });

  const provenance = provenanceForSave(state);
  const videoId =
    opts.videoId !== undefined ? opts.videoId : extractYouTubeVideoId(opts.sourceUrl ?? '') ?? null;
  const session: ConfirmedVideoDraftInput = {
    draftFingerprint: state.draftFingerprint,
    recipeDraft: { ingredients, steps: recipeDraft.steps.map((step) => ({ text: step.text })) },
    provenance: {
      ...(provenance.video ? { video: { retrievedAt: provenance.video.retrievedAt, expiresAt: provenance.video.expiresAt } } : {}),
      ...(provenance.description
        ? {
            description: {
              retrievedAt: provenance.description.retrievedAt,
              expiresAt: provenance.description.expiresAt,
            },
          }
        : {}),
      earliestExpiresAt: provenance.earliestExpiresAt,
    },
    sourceUrl: opts.sourceUrl,
    videoId: provenance.video ? videoId : null,
    modelId: opts.modelId ?? null,
    fetchedAt: provenance.video ? provenance.video.retrievedAt : null,
    createdAtIso: opts.createdAtIso,
    label: opts.label,
  };
  return { ok: true, session };
}

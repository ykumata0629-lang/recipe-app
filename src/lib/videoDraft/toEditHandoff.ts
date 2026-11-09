/**
 * PERSISTENCE BLOCK — DB api_source only validates 'youtube' (isValidYoutubeApiColumns).
 * Saving gemini_video as youtube is forbidden; saving as api:null would bypass expiry purge.
 * createRecipe MUST NOT be called with video provenance until a schema migration adds a
 * supported non-youtube api_source with purge+backup. This module only hands off to the editor.
 */
import {
  canConfirm,
  provenanceForSave,
  sourceFreshness,
  toRecipeDraftInput,
  type ReviewState,
} from './reviewState';
import type { ConfirmedVideoDraftInput, ConfirmedVideoDraftLabel } from './confirmedDraftStore';

export type BuildConfirmedSessionOptions = {
  sourceUrl: string | null;
  label: ConfirmedVideoDraftLabel;
  createdAtIso: string;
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
  const reasons = [...gate.reasons];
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
    createdAtIso: opts.createdAtIso,
    label: opts.label,
  };
  return { ok: true, session };
}

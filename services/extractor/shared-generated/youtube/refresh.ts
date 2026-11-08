import type { ExtractedDraft } from '../extract/types';
import type { FieldOrigin } from './derivedFields';

export type RefreshBase = {
  servings: number;
  servingsUnknown: boolean;
  servingsOrigin: FieldOrigin;
  totalMinutes: number | null;
  minutesOrigin: FieldOrigin;
  imageUri: string | null;
  imageOrigin: FieldOrigin;
  notes: string | null;
  /** True when the saved recipe still carries YouTube data (api_source set). */
  apiSourced?: boolean;
};

export type RefreshMerged = {
  title: string;
  description: string | null;
  servings: number | null;
  servingsUnknown: boolean;
  servingsOrigin: FieldOrigin;
  totalMinutes: number | null;
  minutesOrigin: FieldOrigin;
  imageUri: string | null;
  imageOrigin: FieldOrigin;
  notes: string | null;
  sourceUrl: string;
  ingredients: ExtractedDraft['ingredients'];
  steps: ExtractedDraft['steps'];
  provenance: ExtractedDraft['provenance'];
};

/**
 * Apply a fresh draft on top of a saved recipe.
 * An unknown API serving count does not replace a user-entered number.
 * The same rule applies to minutes and to a photo the API did not provide.
 * Notes from the user are kept. Title, description, ingredients, steps, and
 * provenance follow the new draft.
 */
/**
 * A saved value counts as independently entered only when its origin is
 * explicitly 'user', or the recipe has no YouTube data and the origin is unset
 * (a manual recipe imported for the first time). Unknown origin on an
 * API-sourced recipe is treated as API data (fail closed).
 */
function isIndependent(origin: FieldOrigin, apiSourced: boolean): boolean {
  if (origin === 'user') return true;
  return !apiSourced && origin == null;
}

export function mergeRefreshedDraft(base: RefreshBase | null, draft: ExtractedDraft): RefreshMerged {
  const apiSourced = base?.apiSourced === true;
  let servings: number | null;
  let servingsUnknown: boolean;
  let servingsOrigin: FieldOrigin;
  if (draft.servings != null && Number.isFinite(draft.servings) && draft.servings > 0) {
    servings = draft.servings;
    servingsUnknown = false;
    servingsOrigin = 'api';
  } else if (
    base &&
    isIndependent(base.servingsOrigin, apiSourced) &&
    !base.servingsUnknown &&
    base.servings > 0
  ) {
    servings = base.servings;
    servingsUnknown = false;
    servingsOrigin = 'user';
  } else {
    servings = null;
    servingsUnknown = true;
    servingsOrigin = null;
  }

  let totalMinutes: number | null;
  let minutesOrigin: FieldOrigin;
  if (draft.totalMinutes != null && draft.totalMinutes > 0) {
    totalMinutes = draft.totalMinutes;
    minutesOrigin = 'api';
  } else if (base && isIndependent(base.minutesOrigin, apiSourced) && base.totalMinutes != null && base.totalMinutes > 0) {
    totalMinutes = base.totalMinutes;
    minutesOrigin = 'user';
  } else {
    totalMinutes = null;
    minutesOrigin = null;
  }

  let imageUri: string | null;
  let imageOrigin: FieldOrigin;
  if (base && isIndependent(base.imageOrigin, apiSourced) && base.imageUri) {
    imageUri = base.imageUri;
    imageOrigin = 'user';
  } else {
    imageUri = null;
    imageOrigin = null;
  }

  return {
    title: draft.title,
    description: draft.description,
    servings,
    servingsUnknown,
    servingsOrigin,
    totalMinutes,
    minutesOrigin,
    imageUri,
    imageOrigin,
    notes: base?.notes ?? null,
    sourceUrl: draft.sourceUrl,
    ingredients: draft.ingredients,
    steps: draft.steps,
    provenance: draft.provenance,
  };
}

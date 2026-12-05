import type { ImageRecipeDraft } from '@/src/lib/imageImport/types';

export const UNKNOWN_AMOUNT_LABEL = '分量不明（写真に書かれていません）';
export const UNCERTAIN_TITLE = '読み取りに自信がない箇所';

export type ImageReviewIngredient = {
  id: string;
  name: string;
  amountText: string | null;
  group: string | null;
  note: string | null;
  imageIndex: number | null;
  acknowledged: boolean;
};

export type ImageReviewStep = {
  id: string;
  heading: string | null;
  text: string;
  imageIndex: number | null;
};

export type ImageReviewState = {
  title: string;
  servings: number | null;
  servingsText: string | null;
  ingredients: ImageReviewIngredient[];
  steps: ImageReviewStep[];
  uncertain: string[];
  uncertainAcknowledged: boolean;
};

export type ConfirmBlocker = { kind: 'amount'; id: string } | { kind: 'uncertain' };

export function initImageReviewState(recipe: ImageRecipeDraft): ImageReviewState {
  return {
    title: recipe.title,
    servings: recipe.servings,
    servingsText: recipe.servingsText,
    ingredients: recipe.ingredients.map((item, index) => ({
      id: `m${index}`,
      name: item.name,
      amountText: item.amountText,
      group: item.group,
      note: item.note,
      imageIndex: item.imageIndex,
      acknowledged: item.amountText != null,
    })),
    steps: recipe.steps.map((step, index) => ({
      id: `s${index}`,
      heading: step.heading,
      text: step.text,
      imageIndex: step.imageIndex,
    })),
    uncertain: recipe.uncertain.slice(),
    uncertainAcknowledged: recipe.uncertain.length === 0,
  };
}

/** Rows the user still has to acknowledge. Known amounts are not blockers. */
export function confirmBlockers(state: ImageReviewState): ConfirmBlocker[] {
  const blockers: ConfirmBlocker[] = [];
  for (const row of state.ingredients) {
    if (row.amountText == null && !row.acknowledged) blockers.push({ kind: 'amount', id: row.id });
  }
  if (state.uncertain.length > 0 && !state.uncertainAcknowledged) blockers.push({ kind: 'uncertain' });
  return blockers;
}

export function pageLabel(imageIndex: number | null): string | null {
  if (imageIndex == null || !Number.isInteger(imageIndex) || imageIndex < 0) return null;
  return `ページ ${imageIndex + 1}`;
}

/** True when a row's own text shows up inside an uncertain note. */
export function textAppearsInUncertain(parts: readonly (string | null)[], uncertain: readonly string[]): boolean {
  const lines = uncertain.map((line) => line.trim()).filter((line) => line.length >= 2);
  for (const part of parts) {
    const value = part?.trim() ?? '';
    if (value.length < 2) continue;
    if (lines.some((line) => line.includes(value) || value.includes(line))) return true;
  }
  return false;
}

export function acknowledgeAmount(state: ImageReviewState, id: string): ImageReviewState {
  return {
    ...state,
    ingredients: state.ingredients.map((row) => (row.id === id ? { ...row, acknowledged: true } : row)),
  };
}

export function acknowledgeUncertain(state: ImageReviewState): ImageReviewState {
  return { ...state, uncertainAcknowledged: true };
}

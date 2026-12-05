import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';

import { newImageBatchId } from './batchId';
import type { ConfirmedImageDraftInput } from './confirmedDraftStore';
import type { ImageReviewState } from './reviewState';

function printedAmount(row: ImageReviewState['ingredients'][number]): string {
  const parts: string[] = [];
  if (row.group) parts.push(`【${row.group}】`);
  if (row.amountText) parts.push(row.amountText);
  if (row.note) parts.push(row.note);
  return parts.join('');
}

function stepText(step: ImageReviewState['steps'][number]): string {
  const body = step.text.trim();
  const heading = step.heading?.trim() ?? '';
  if (!heading) return body;
  if (!body) return heading;
  return `${heading}\n${body}`;
}

/**
 * Editor handoff. Amounts stay as printed text. A missing amount is not
 * turned into a number. Servings null stays null so the editor saves
 * servings_unknown.
 */
export function buildConfirmedImageSession(
  state: ImageReviewState,
  opts: { modelId: string | null; createdAtIso: string; batchId?: string },
): ConfirmedImageDraftInput {
  const ingredients: ParsedIngredient[] = state.ingredients
    .filter((row) => row.name.trim() !== '')
    .map((row) => {
      const shown = printedAmount(row);
      return {
        name: row.name.trim(),
        quantity: null,
        unit: null,
        note: shown || null,
        raw: shown,
      };
    });
  const steps = state.steps
    .map((step) => ({ text: stepText(step) }))
    .filter((step) => step.text.trim() !== '');
  return {
    title: state.title.trim(),
    servings: state.servings,
    servingsText: state.servingsText,
    ingredients,
    steps,
    uncertain: state.uncertain.slice(),
    batchId: opts.batchId ?? newImageBatchId(),
    modelId: opts.modelId,
    createdAtIso: opts.createdAtIso,
  };
}

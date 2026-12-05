import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';
import { ensureGroupPrefix } from '@/src/lib/videoDraft/toEditHandoff';

import { newImageBatchId } from './batchId';
import type { ConfirmedImageDraftInput } from './confirmedDraftStore';
import type { ImageReviewState } from './reviewState';

function printedAmount(row: ImageReviewState['ingredients'][number]): string {
  const body = [row.amountText, row.note]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join(' ');
  const group = row.group?.trim() || null;
  const prefixed = ensureGroupPrefix(body, group);
  if (!group || !body) return prefixed ?? '';
  const prefix = `【${group}】`;
  if (prefixed === `${prefix}${body}`) return `${prefix} ${body}`;
  return prefixed;
}

/** Printed serving text stays unparsed. A null count keeps servings_unknown on save. */
export function imageEditorNotes(input: {
  uncertain: readonly string[];
  servings: number | null;
  servingsText: string | null;
}): string {
  const lines = input.uncertain.map((line) => line.trim()).filter((line) => line !== '');
  const printed = input.servingsText?.trim() ?? '';
  if (input.servings == null && printed) lines.push(`人数（写真の表記）: ${printed}`);
  return lines.join('\n');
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

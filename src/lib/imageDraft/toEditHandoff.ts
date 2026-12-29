import { parseIngredientLine, type ParsedIngredient } from '@/src/shared/parse/ingredientLine';
import { ensureGroupPrefix } from '@/src/lib/videoDraft/toEditHandoff';

import { newImageBatchId } from './batchId';
import type { ConfirmedImageDraftInput } from './confirmedDraftStore';
import type { ImageReviewState } from './reviewState';

type ImageIngredientRow = ImageReviewState['ingredients'][number];

/** Group, printed amount, and prep note, in the same shape the editor already shows. */
function printedParts(parts: (string | null | undefined)[], group: string | null): string {
  const body = parts
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join(' ');
  const trimmedGroup = group?.trim() || null;
  const prefixed = ensureGroupPrefix(body, trimmedGroup);
  if (!trimmedGroup || !body) return prefixed ?? '';
  const prefix = `【${trimmedGroup}】`;
  if (prefixed === `${prefix}${body}`) return `${prefix} ${body}`;
  return prefixed;
}

/**
 * Split a printed amount only when the shared line parser reads that exact
 * name plus one finite quantity and a unit, with no uncertain note.
 * A bare number, a range, 適量, 少々, or 約 stays text. No quantity is invented.
 */
function splitClearAmount(
  name: string,
  amountText: string | null,
): { quantity: number; unit: string } | null {
  const amount = amountText?.trim() ?? '';
  if (!name || !amount) return null;
  const parsed = parseIngredientLine(`${name} ${amount}`);
  if (!parsed || parsed.name !== name || parsed.note != null) return null;
  if (typeof parsed.quantity !== 'number' || !Number.isFinite(parsed.quantity)) return null;
  const unit = parsed.unit?.trim() ?? '';
  if (!unit) return null;
  return { quantity: parsed.quantity, unit };
}

function ingredientFromRow(row: ImageIngredientRow): ParsedIngredient {
  const name = row.name.trim();
  const split = splitClearAmount(name, row.amountText);
  if (!split) {
    const shown = printedParts([row.amountText, row.note], row.group);
    return {
      name,
      quantity: null,
      unit: null,
      note: shown || null,
      raw: shown,
    };
  }
  // The amount moved to quantity/unit. The editor shows `note` when quantity
  // is set, and `raw` only when it is null, so both keep the group and prep note.
  const memo = printedParts([row.note], row.group);
  return {
    name,
    quantity: split.quantity,
    unit: split.unit,
    note: memo || null,
    raw: memo,
  };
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
 * Editor handoff. A single clear printed amount becomes quantity and unit.
 * Anything ambiguous stays as text, and a missing amount is not turned into
 * a number. Servings null stays null so the editor saves servings_unknown.
 */
export function buildConfirmedImageSession(
  state: ImageReviewState,
  opts: { modelId: string | null; createdAtIso: string; batchId?: string },
): ConfirmedImageDraftInput {
  const ingredients: ParsedIngredient[] = state.ingredients
    .filter((row) => row.name.trim() !== '')
    .map((row) => ingredientFromRow(row));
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

import type { RecipeDetail } from '@/src/db/types';
import { CHAT_LIMITS, type ChatIngredient, type ChatRecipe } from '@/src/shared/chat/recipeChat';

import { formatQuantity } from '../scale';

/** What the assistant sees. Notes, tags, image, and the source URL stay on the device. */
export function toChatRecipe(recipe: RecipeDetail): ChatRecipe {
  return {
    title: recipe.title,
    description: recipe.description?.trim() ? recipe.description : null,
    servings: recipe.servings_unknown ? null : recipe.servings,
    totalMinutes: recipe.total_minutes != null && recipe.total_minutes > 0 ? recipe.total_minutes : null,
    ingredients: recipe.ingredients.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit: item.unit?.trim() ? item.unit : null,
      note: item.note?.trim() ? item.note : null,
    })),
    steps: recipe.steps.map((step) => step.text),
  };
}

/** True when the recipe is within the limits the server accepts. */
export function fitsChatLimits(recipe: ChatRecipe): boolean {
  const L = CHAT_LIMITS;
  if (recipe.title.length > L.titleChars || (recipe.description?.length ?? 0) > L.descriptionChars) return false;
  if (recipe.ingredients.length > L.ingredientCount || recipe.steps.length > L.stepCount) return false;
  if (recipe.servings != null && recipe.servings > L.servingsMax) return false;
  if (recipe.totalMinutes != null && recipe.totalMinutes > L.minutesMax) return false;
  return (
    recipe.ingredients.every(
      (item) =>
        item.name.length <= L.ingredientNameChars &&
        (item.unit?.length ?? 0) <= L.unitChars &&
        (item.note?.length ?? 0) <= L.noteChars &&
        (item.quantity == null || item.quantity <= L.quantityMax),
    ) && recipe.steps.every((step) => step.length <= L.stepChars)
  );
}

export function ingredientLabel(item: ChatIngredient): string {
  const amount = [item.quantity == null ? '' : formatQuantity(item.quantity), item.unit ?? '']
    .join('')
    .trim();
  const parts = [item.name, amount, item.note ? `（${item.note}）` : ''].filter(Boolean);
  return parts.join(' ');
}

export type ChangeKind = 'added' | 'removed' | 'changed';

export type RecipeChange = {
  section: 'タイトル' | '説明' | '人数' | '調理時間' | '材料' | '手順';
  kind: ChangeKind;
  before: string | null;
  after: string | null;
};

function field(
  out: RecipeChange[],
  section: RecipeChange['section'],
  before: string | null,
  after: string | null,
): void {
  if ((before ?? '') === (after ?? '')) return;
  const kind: ChangeKind = before == null || before === '' ? 'added' : after == null || after === '' ? 'removed' : 'changed';
  out.push({ section, kind, before: before || null, after: after || null });
}

/**
 * Line-level comparison of two lists. Rows equal in both keep their place;
 * a row that differs at the same position is "changed"; extras are added or removed.
 * Rows that only moved show as changed, which is fine for a review screen.
 */
function list(out: RecipeChange[], section: '材料' | '手順', before: string[], after: string[]): void {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const removed = before.filter((row) => !afterSet.has(row));
  const added = after.filter((row) => !beforeSet.has(row));
  const pairs = Math.min(removed.length, added.length);
  for (let i = 0; i < pairs; i += 1) {
    out.push({ section, kind: 'changed', before: removed[i] ?? null, after: added[i] ?? null });
  }
  for (const row of removed.slice(pairs)) out.push({ section, kind: 'removed', before: row, after: null });
  for (const row of added.slice(pairs)) out.push({ section, kind: 'added', before: null, after: row });
}

/** Human-readable difference between the current recipe and a proposal. Empty when nothing changed. */
export function diffChatRecipe(before: ChatRecipe, after: ChatRecipe): RecipeChange[] {
  const out: RecipeChange[] = [];
  field(out, 'タイトル', before.title, after.title);
  field(out, '説明', before.description, after.description);
  field(
    out,
    '人数',
    before.servings == null ? '不明' : `${formatQuantity(before.servings)} 人分`,
    after.servings == null ? '不明' : `${formatQuantity(after.servings)} 人分`,
  );
  field(
    out,
    '調理時間',
    before.totalMinutes == null ? null : `${before.totalMinutes} 分`,
    after.totalMinutes == null ? null : `${after.totalMinutes} 分`,
  );
  list(out, '材料', before.ingredients.map(ingredientLabel), after.ingredients.map(ingredientLabel));
  list(out, '手順', before.steps, after.steps);
  return out;
}

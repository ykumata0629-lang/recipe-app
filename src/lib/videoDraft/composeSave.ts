import type { RecipeInput } from '@/src/db/types';
import { originAfterEdit } from '@/src/lib/fieldOrigin';
import { commitDecimalQuantity, parseDecimalQuantity } from '@/src/shared/parse/quantity';

import { assertVideoDraftSaveAllowed } from './saveGuard';
import {
  projectedIngredientNote,
  type ReviewState,
} from './reviewState';
import { buildConfirmedSession } from './toEditHandoff';
import { toRecipeInput } from './toRecipeInput';

export const VIDEO_TITLE_REQUIRED = 'タイトルを入力してください';
export const VIDEO_SAVE_MISSING = '動画下書きの確認情報がないため保存できません。';
export const VIDEO_SAVE_STALE = '出典の期限が切れているか不明なため保存できません。';
export const SERVINGS_INVALID =
  '人数は 1 や 1.5 のような正の数で入力してください。不明なときは空欄にします。';
export const QUANTITY_INVALID =
  '分量は 0.5 や 1.5 のような正の数で入力してください。空欄は不明です。';
export const MINUTES_INVALID = '調理時間は正の整数（分）で入力してください';

export type EditorIngredient = {
  name: string;
  quantityText: string;
  unit: string;
  note: string;
};

export type ComposeVideoSaveInput = {
  state: ReviewState;
  nowMs: number;
  title: string;
  description: string;
  notes: string;
  servingsText: string;
  minutesText: string;
  tagsText: string;
  sourceUrl: string | null;
  videoId: string | null;
  modelId: string | null;
  ingredients: EditorIngredient[];
  steps: { text: string }[];
  createdAtIso: string;
};

export type ComposeVideoSaveResult =
  | { ok: true; recipe: RecipeInput }
  | {
      ok: false;
      reason: 'confirm_blocked' | 'title_required' | 'servings_invalid' | 'quantity_invalid' | 'minutes_invalid' | 'save_blocked';
      message: string;
    };

/** Editor rows for a review that has not been hand-edited. Quantity stays blank. */
export function defaultEditorIngredients(state: ReviewState): EditorIngredient[] {
  const rows: EditorIngredient[] = [];
  for (const row of state.materials) {
    if (row.removed || row.name.trim() === '') continue;
    rows.push({
      name: row.name,
      quantityText: '',
      unit: '',
      note: projectedIngredientNote(row),
    });
  }
  return rows;
}

export function defaultEditorSteps(state: ReviewState): { text: string }[] {
  return state.steps
    .filter((row) => !row.removed && row.text.trim() !== '')
    .map((row) => ({ text: row.text }));
}

/**
 * The save the edit screen would produce after buildConfirmedSession and the
 * same field edits. Amount text stays in the note. An empty quantity stays null.
 */
export function composeVideoRecipeSave(input: ComposeVideoSaveInput): ComposeVideoSaveResult {
  const built = buildConfirmedSession(input.state, input.nowMs, {
    sourceUrl: input.sourceUrl,
    videoId: input.videoId,
    modelId: input.modelId,
    label: 'production',
    createdAtIso: input.createdAtIso,
  });
  if (!built.ok) {
    return { ok: false, reason: 'confirm_blocked', message: built.reasons.join('\n') };
  }
  if (!input.title.trim()) {
    return { ok: false, reason: 'title_required', message: VIDEO_TITLE_REQUIRED };
  }

  const servingsText = input.servingsText.trim();
  const unknown = servingsText === '';
  let servingsNum = 1;
  if (!unknown) {
    const parsedServings = parseDecimalQuantity(servingsText);
    if (parsedServings == null) {
      return { ok: false, reason: 'servings_invalid', message: SERVINGS_INVALID };
    }
    servingsNum = parsedServings;
  }

  const parsedIngredients: RecipeInput['ingredients'] = [];
  for (const item of input.ingredients) {
    if (!item.name.trim()) continue;
    const qty = commitDecimalQuantity(item.quantityText);
    if (!qty.ok) return { ok: false, reason: 'quantity_invalid', message: QUANTITY_INVALID };
    parsedIngredients.push({
      name: item.name,
      quantity: qty.value,
      unit: item.unit || null,
      note: item.note?.trim() ? item.note : null,
    });
  }

  const minutesRaw = input.minutesText.trim();
  let totalMinutesNum: number | null = null;
  if (minutesRaw) {
    const n = Number(minutesRaw);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
      return { ok: false, reason: 'minutes_invalid', message: MINUTES_INVALID };
    }
    totalMinutesNum = n;
  }

  const stepsToSave = input.steps.filter((step) => step.text.trim()).map((step) => ({ text: step.text }));
  const tagsToSave = input.tagsText
    .split(/[,、]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
  const sourceUrl = input.sourceUrl || null;
  const decision = assertVideoDraftSaveAllowed(
    { requested: true, session: { provenance: built.session.provenance } },
    input.nowMs,
  );
  if (!decision.ok) {
    const message = decision.reason === 'missing_session' ? VIDEO_SAVE_MISSING : VIDEO_SAVE_STALE;
    return { ok: false, reason: 'save_blocked', message };
  }
  const gemini = decision.persist === 'gemini_video';
  if (gemini && (built.session.videoId == null || built.session.fetchedAt == null)) {
    return { ok: false, reason: 'save_blocked', message: VIDEO_SAVE_MISSING };
  }

  const servingsOrigin = originAfterEdit(null, !unknown, false);
  const minutesOrigin = originAfterEdit(null, totalMinutesNum != null, false);
  const imageOrigin = originAfterEdit(null, false, false);
  const base = {
    title: input.title,
    description: input.description || null,
    servings: servingsNum,
    servings_unknown: unknown,
    servings_origin: servingsOrigin,
    total_minutes: totalMinutesNum,
    minutes_origin: minutesOrigin,
    source_url: sourceUrl,
    notes: input.notes || null,
    image_uri: null,
    image_origin: imageOrigin,
    ingredients: parsedIngredients,
    steps: stepsToSave,
    tags: tagsToSave,
  };
  if (!gemini || !built.session.videoId || !built.session.fetchedAt) {
    return { ok: true, recipe: { ...base, api: null } };
  }
  return {
    ok: true,
    recipe: toRecipeInput(
      {
        ingredients: parsedIngredients.map((item) => ({
          name: item.name,
          quantity: item.quantity ?? null,
          unit: item.unit ?? null,
          note: item.note ?? null,
          raw: item.note ?? '',
        })),
        steps: stepsToSave,
      },
      {
        videoId: built.session.videoId,
        modelId: built.session.modelId,
        fetchedAt: built.session.fetchedAt,
        sourceUrl: base.source_url,
        title: base.title,
        description: base.description,
        notes: base.notes,
        servings: base.servings,
        servings_unknown: base.servings_unknown,
        servings_origin: base.servings_origin,
        total_minutes: base.total_minutes,
        minutes_origin: base.minutes_origin,
        image_uri: base.image_uri,
        image_origin: base.image_origin,
        tags: base.tags,
      },
    ),
  };
}

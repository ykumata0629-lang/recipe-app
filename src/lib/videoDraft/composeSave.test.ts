import type { IngredientInput, RecipeInput } from '@/src/db/types';
import { originAfterEdit } from '@/src/lib/fieldOrigin';
import { commitDecimalQuantity, parseDecimalQuantity } from '@/src/shared/parse/quantity';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { assertVideoDraftSaveAllowed } from './saveGuard';
import {
  composeVideoRecipeSave,
  defaultEditorIngredients,
  defaultEditorSteps,
  VIDEO_TITLE_REQUIRED,
} from './composeSave';
import { buildConfirmedSession } from './toEditHandoff';
import { initReviewState, type ReviewState } from './reviewState';
import { toRecipeInput } from './toRecipeInput';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const RETRIEVED = '2026-05-01T00:00:00.000Z';
const EXPIRES = '2026-07-01T00:00:00.000Z';
const SOURCE = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const VIDEO_ID = 'dQw4w9WgXcQ';
const MODEL = 'gemini-4-hydrogen';

function readyDraft(): ReconcileDraft {
  return {
    materials: [
      {
        name: '架空醤油',
        group: '調味料',
        candidates: [{ amountText: '大さじ１', source: 'video', provenance: 'in_process', absSec: 12 }],
        selectedAmountText: '大さじ１',
        status: 'matched',
        flags: [],
      },
    ],
    steps: [
      {
        text: '架空の手順で混ぜる',
        absSec: 30,
        timeLabel: '目安',
        clipId: 'clip-kakuu',
        provenance: 'in_process',
        sources: [{ clipId: 'clip-kakuu', absSec: 30, provenance: 'in_process' }],
        flags: [],
      },
    ],
    coverage: { processed: [[0, 60]], failed: [], unprocessed: [], complete: true },
    warnings: [],
    provenance: {
      video: { retrievedAt: RETRIEVED, expiresAt: EXPIRES },
      description: { retrievedAt: RETRIEVED, expiresAt: EXPIRES },
    },
  };
}

type EditFields = {
  title: string;
  description: string;
  notes: string;
  servingsText: string;
  minutesText: string;
  tagsText: string;
  sourceUrl: string;
  quantityText?: string;
  unit?: string;
};

/**
 * The video-draft branch of the edit screen: toIngRows, then the same save
 * math (blank quantity stays null, the amount string stays in the note).
 */
function recipeFromEditScreen(state: ReviewState, fields: EditFields): RecipeInput {
  const createdAtIso = new Date(NOW).toISOString();
  const built = buildConfirmedSession(state, NOW, {
    sourceUrl: fields.sourceUrl,
    videoId: VIDEO_ID,
    modelId: MODEL,
    label: 'production',
    createdAtIso,
  });
  if (!built.ok) throw new Error(built.reasons.join('\n'));
  const video = built.session;
  const rows = video.recipeDraft.ingredients.map((item) => ({
    name: item.name,
    quantityText: fields.quantityText ?? (item.quantity == null ? '' : String(item.quantity)),
    unit: fields.unit ?? item.unit ?? '',
    note: item.quantity == null ? item.raw : (item.note ?? ''),
  }));
  const servingsText = fields.servingsText.trim();
  const unknown = servingsText === '';
  let servingsNum = 1;
  if (!unknown) {
    const parsed = parseDecimalQuantity(servingsText);
    if (parsed == null) throw new Error('servings');
    servingsNum = parsed;
  }
  const parsedIngredients: IngredientInput[] = [];
  for (const item of rows) {
    if (!item.name.trim()) continue;
    const qty = commitDecimalQuantity(item.quantityText);
    if (!qty.ok) throw new Error('quantity');
    parsedIngredients.push({
      name: item.name,
      quantity: qty.value,
      unit: item.unit || null,
      note: item.note?.trim() ? item.note : null,
    });
  }
  const minutesRaw = fields.minutesText.trim();
  let totalMinutesNum: number | null = null;
  if (minutesRaw) {
    const n = Number(minutesRaw);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) throw new Error('minutes');
    totalMinutesNum = n;
  }
  const stepsToSave = video.recipeDraft.steps.filter((step) => step.text.trim()).map((step) => ({ text: step.text }));
  const tagsToSave = fields.tagsText
    .split(/[,、]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
  const sourceUrl = fields.sourceUrl || null;
  const decision = assertVideoDraftSaveAllowed(
    { requested: true, session: { provenance: video.provenance } },
    NOW,
  );
  if (!decision.ok) throw new Error(decision.reason);
  const servingsOrigin = originAfterEdit(null, !unknown, false);
  const minutesOrigin = originAfterEdit(null, totalMinutesNum != null, false);
  const imageOrigin = originAfterEdit(null, false, false);
  return toRecipeInput(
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
      videoId: video.videoId ?? '',
      modelId: video.modelId,
      fetchedAt: video.fetchedAt ?? '',
      sourceUrl,
      title: fields.title,
      description: fields.description || null,
      notes: fields.notes || null,
      servings: servingsNum,
      servings_unknown: unknown,
      servings_origin: servingsOrigin,
      total_minutes: totalMinutesNum,
      minutes_origin: minutesOrigin,
      image_uri: null,
      image_origin: imageOrigin,
      tags: tagsToSave,
    },
  );
}

function composeFrom(state: ReviewState, fields: EditFields) {
  const ingredients = defaultEditorIngredients(state).map((row, index) =>
    index === 0
      ? {
          ...row,
          quantityText: fields.quantityText ?? row.quantityText,
          unit: fields.unit ?? row.unit,
        }
      : row,
  );
  return composeVideoRecipeSave({
    state,
    nowMs: NOW,
    title: fields.title,
    description: fields.description,
    notes: fields.notes,
    servingsText: fields.servingsText,
    minutesText: fields.minutesText,
    tagsText: fields.tagsText,
    sourceUrl: fields.sourceUrl,
    videoId: VIDEO_ID,
    modelId: MODEL,
    ingredients,
    steps: defaultEditorSteps(state),
    createdAtIso: new Date(NOW).toISOString(),
  });
}

describe('composeVideoRecipeSave', () => {
  const fields: EditFields = {
    title: '星空シチュー',
    description: '',
    notes: '自分のメモ',
    servingsText: '',
    minutesText: '',
    tagsText: '冬, 煮込み',
    sourceUrl: `${SOURCE} `,
  };

  it('matches the edit screen payload, including a null quantity and the amount in the note', () => {
    const state = initReviewState(readyDraft());
    const composed = composeFrom(state, fields);
    const edited = recipeFromEditScreen(state, fields);
    expect(composed).toEqual({ ok: true, recipe: edited });
    if (!composed.ok) return;
    expect(composed.recipe).toMatchObject({
      title: '星空シチュー',
      description: null,
      servings: 1,
      servings_unknown: true,
      source_url: `${SOURCE} `,
      notes: '自分のメモ',
      tags: ['冬', '煮込み'],
      ingredients: [{ name: '架空醤油', quantity: null, unit: null, note: '【調味料】大さじ１' }],
      steps: [{ text: '架空の手順で混ぜる' }],
      api: {
        api_source: 'gemini_video',
        api_video_id: VIDEO_ID,
        api_model_id: MODEL,
        api_fetched_at: RETRIEVED,
        api_expires_at: null,
      },
    });
    expect(composed.recipe.api && 'api_fetched_at' in composed.recipe.api && composed.recipe.api.api_fetched_at).not.toBe(
      new Date(NOW).toISOString(),
    );
  });

  it('keeps a typed quantity as a number and still matches the edit screen', () => {
    const state = initReviewState(readyDraft());
    const typed: EditFields = { ...fields, sourceUrl: SOURCE, servingsText: '1.5', minutesText: '15', quantityText: '2', unit: '大さじ' };
    const composed = composeFrom(state, typed);
    expect(composed).toEqual({ ok: true, recipe: recipeFromEditScreen(state, typed) });
    if (!composed.ok) return;
    expect(composed.recipe.ingredients[0]).toMatchObject({
      quantity: 2,
      unit: '大さじ',
      note: '【調味料】大さじ１',
    });
    expect(composed.recipe.servings).toBe(1.5);
    expect(composed.recipe.servings_unknown).toBe(false);
    expect(composed.recipe.total_minutes).toBe(15);
  });

  it('reports the confirm gate before an empty title', () => {
    const blocked = initReviewState(
      readyDraft() satisfies ReconcileDraft,
    );
    blocked.materials[0] = { ...blocked.materials[0]!, amountText: null, acknowledged: false, status: 'quantity_conflict' };
    const result = composeVideoRecipeSave({
      state: blocked,
      nowMs: NOW,
      title: '',
      description: '',
      notes: '',
      servingsText: '',
      minutesText: '',
      tagsText: '',
      sourceUrl: SOURCE,
      videoId: VIDEO_ID,
      modelId: MODEL,
      ingredients: [],
      steps: [],
      createdAtIso: new Date(NOW).toISOString(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('confirm_blocked');
  });

  it('does not save when the title is empty', () => {
    const state = initReviewState(readyDraft());
    const result = composeFrom(state, { ...fields, title: '   ' });
    expect(result).toEqual({ ok: false, reason: 'title_required', message: VIDEO_TITLE_REQUIRED });
  });
});

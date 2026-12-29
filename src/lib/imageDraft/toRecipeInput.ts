import type { IngredientInput, RecipeInput } from '@/src/db/types';
import type { GeminiImageApiColumns } from '@/src/shared/youtube/geminiProvenance';

import type { ConfirmedImageDraftSession } from './confirmedDraftStore';

export type ImageDraftApiFields = {
  batchId: string;
  modelId: string | null;
  fetchedAt: string;
  title: string;
  description?: string | null;
  notes?: string | null;
  servings?: number;
  servings_unknown?: boolean;
  servings_origin?: RecipeInput['servings_origin'];
  total_minutes?: number | null;
  minutes_origin?: RecipeInput['minutes_origin'];
  tags?: string[];
  ingredients: IngredientInput[];
  steps: { text: string }[];
};

/**
 * RecipeInput for createRecipe. Photos are not stored: image_uri and
 * image_origin stay empty. A quantity already split by the handoff is kept.
 * This function does not parse printed text into a number.
 */
export function toImageRecipeInput(fields: ImageDraftApiFields): RecipeInput {
  const servingsUnknown = fields.servings_unknown ?? true;
  const modelId =
    fields.modelId && fields.modelId.length > 0 && fields.modelId.length <= 200 ? fields.modelId : null;
  const api: GeminiImageApiColumns = {
    api_source: 'gemini_image',
    api_video_id: fields.batchId,
    api_model_id: modelId,
    api_fetched_at: fields.fetchedAt,
    api_expires_at: null,
  };
  return {
    title: fields.title,
    description: fields.description ?? null,
    servings: fields.servings ?? 1,
    servings_unknown: servingsUnknown,
    ...(fields.servings_origin !== undefined ? { servings_origin: fields.servings_origin } : {}),
    source_url: null,
    image_uri: null,
    image_origin: null,
    notes: fields.notes ?? null,
    ...(fields.total_minutes !== undefined ? { total_minutes: fields.total_minutes } : {}),
    ...(fields.minutes_origin !== undefined ? { minutes_origin: fields.minutes_origin } : {}),
    ingredients: fields.ingredients.map((item) => {
      const quantity =
        typeof item.quantity === 'number' && Number.isFinite(item.quantity) ? item.quantity : null;
      return {
        name: item.name,
        quantity,
        unit: quantity == null ? null : (item.unit ?? null),
        note: item.note ?? null,
      };
    }),
    steps: fields.steps.map((step) => ({ text: step.text })),
    tags: fields.tags ?? [],
    api,
  };
}

export function imageDraftNotes(session: Pick<ConfirmedImageDraftSession, 'uncertain'>): string | null {
  if (session.uncertain.length === 0) return null;
  return session.uncertain.join('\n');
}

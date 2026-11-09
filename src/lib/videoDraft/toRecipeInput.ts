import type { IngredientInput, RecipeInput } from '@/src/db/types';
import type { GeminiVideoApiColumns } from '@/src/shared/youtube/geminiProvenance';

import type { RecipeDraftInput } from './reviewState';

/**
 * Fields that become GeminiVideoApiColumns. The model id is only the id string,
 * never a raw model response.
 */
export type VideoDraftApiFields = {
  videoId: string;
  modelId: string | null;
  fetchedAt: string;
  sourceUrl: string | null;
  title: string;
  description?: string | null;
  notes?: string | null;
  servings?: number;
  /** Defaults to true. Pass false when the editor has a real serving count. */
  servings_unknown?: boolean;
  servings_origin?: RecipeInput['servings_origin'];
  total_minutes?: number | null;
  minutes_origin?: RecipeInput['minutes_origin'];
  image_uri?: string | null;
  image_origin?: RecipeInput['image_origin'];
  tags?: string[];
};

function ingredientFromDraft(item: RecipeDraftInput['ingredients'][number]): IngredientInput {
  const quantity = typeof item.quantity === 'number' && Number.isFinite(item.quantity) ? item.quantity : null;
  return {
    name: item.name,
    quantity,
    unit: item.unit ?? null,
    note: item.note ?? null,
  };
}

/**
 * RecipeInput for createRecipe. Ingredients keep the draft note, which already
 * includes a 【group】 prefix when the review handoff added one. Quantity stays
 * null when the draft did not parse a number.
 */
export function toRecipeInput(draft: RecipeDraftInput, fields: VideoDraftApiFields): RecipeInput {
  const servingsUnknown = fields.servings_unknown ?? true;
  const api: GeminiVideoApiColumns = {
    api_source: 'gemini_video',
    api_video_id: fields.videoId,
    api_model_id: fields.modelId,
    api_fetched_at: fields.fetchedAt,
    api_expires_at: null,
  };
  return {
    title: fields.title,
    description: fields.description ?? null,
    servings: fields.servings ?? 1,
    servings_unknown: servingsUnknown,
    ...(fields.servings_origin !== undefined ? { servings_origin: fields.servings_origin } : {}),
    source_url: fields.sourceUrl,
    ...(fields.image_uri !== undefined ? { image_uri: fields.image_uri } : {}),
    ...(fields.image_origin !== undefined ? { image_origin: fields.image_origin } : {}),
    notes: fields.notes ?? null,
    ...(fields.total_minutes !== undefined ? { total_minutes: fields.total_minutes } : {}),
    ...(fields.minutes_origin !== undefined ? { minutes_origin: fields.minutes_origin } : {}),
    ingredients: draft.ingredients.map(ingredientFromDraft),
    steps: draft.steps.map((step) => ({ text: step.text })),
    tags: fields.tags ?? [],
    api,
  };
}

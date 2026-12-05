import type { FieldOrigin } from '@/src/shared/youtube/derivedFields';
import type { GeminiImageApiColumns, GeminiVideoApiColumns } from '@/src/shared/youtube/geminiProvenance';
import type { YoutubeApiColumns } from '@/src/shared/youtube/provenance';

export type { FieldOrigin, GeminiImageApiColumns, GeminiVideoApiColumns, YoutubeApiColumns };

export type Recipe = {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  /** True when the source did not state a serving count. The stored number is not a fact. */
  servings_unknown: boolean;
  /** Who supplied the serving count. Only 'api' is cleared on purge. */
  servings_origin: FieldOrigin;
  source_url: string | null;
  image_uri: string | null;
  /** Who supplied image_uri. Only 'api' is cleared on purge. */
  image_origin: FieldOrigin;
  notes: string | null;
  /** Total cooking time in minutes; null/undefined when unset. */
  total_minutes: number | null;
  /** Who supplied total_minutes. Only 'api' is cleared on purge. */
  minutes_origin: FieldOrigin;
  /** 'youtube' when title, description, ingredients, and steps came from the Data API. */
  api_source: string | null;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type Ingredient = {
  id: string;
  recipe_id: string;
  position: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
};

export type Step = {
  id: string;
  recipe_id: string;
  position: number;
  text: string;
};

export type Tag = {
  id: string;
  name: string;
};

export type RecipeListItem = Recipe & {
  tags: Tag[];
};

export type RecipeDetail = Recipe & {
  ingredients: Ingredient[];
  steps: Step[];
  tags: Tag[];
};

export type IngredientInput = {
  name: string;
  quantity?: number | null;
  unit?: string | null;
  note?: string | null;
};

export type StepInput = {
  text: string;
};

export type RecipeInput = {
  title: string;
  description?: string | null;
  servings: number;
  /** When true, servings is unknown and must not be shown as a known count. */
  servings_unknown?: boolean;
  servings_origin?: FieldOrigin;
  source_url?: string | null;
  image_uri?: string | null;
  image_origin?: FieldOrigin;
  notes?: string | null;
  total_minutes?: number | null;
  minutes_origin?: FieldOrigin;
  ingredients: IngredientInput[];
  steps: StepInput[];
  /** Tag names (created if missing). */
  tags: string[];
  /**
   * undefined: on update, keep stored API columns; on create, store null.
   * null: clear API columns.
   * YouTube object: store Data API provenance. Edited title, description,
   * ingredients, and steps stay API-derived until expiry or explicit deletion.
   * Gemini object (policy B): user-owned after save. `api_expires_at` is null,
   * so the row is not on the 30-day retention clock. The model id is stored in
   * `api_channel_title`. `gemini_image` uses the same shape with a batch id.
   */
  api?: YoutubeApiColumns | GeminiVideoApiColumns | GeminiImageApiColumns | null;
};

export type ListRecipesOptions = {
  search?: string;
  tagIds?: string[];
};

export type ListViewMode = 'card' | 'list';

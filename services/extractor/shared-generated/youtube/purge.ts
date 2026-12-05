import { EXPIRED_YOUTUBE_TITLE } from './constants';
import type { FieldOrigin } from './derivedFields';
import { isUserOwnedGeminiSource } from './geminiProvenance';
import { isValidYoutubeApiColumns } from './provenance';

export type YoutubeStoredSnapshot = {
  title: string;
  description: string | null;
  notes: string | null;
  source_url: string | null;
  ingredients: readonly unknown[];
  steps: readonly unknown[];
  servings: number;
  servings_unknown: boolean;
  servings_origin: FieldOrigin;
  total_minutes: number | null;
  minutes_origin: FieldOrigin;
  image_uri: string | null;
  image_origin: FieldOrigin;
  api_source: string | null;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
};

export type YoutubeClearedSnapshot = {
  title: string;
  description: null;
  notes: string | null;
  source_url: string | null;
  ingredients: [];
  steps: [];
  servings: number;
  servings_unknown: boolean;
  servings_origin: FieldOrigin;
  total_minutes: number | null;
  minutes_origin: FieldOrigin;
  image_uri: string | null;
  image_origin: FieldOrigin;
  api_source: null;
  api_video_id: null;
  api_channel_title: null;
  api_fetched_at: null;
  api_expires_at: null;
};

export type YoutubePurgePlan =
  | { action: 'keep' }
  | ({ action: 'clear' } & YoutubeClearedSnapshot);

/**
 * Local, offline decision. Compares stored expiry to the provided clock.
 * Does not fetch anything. User notes and source URL are kept.
 * `gemini_video` and `gemini_image` rows are user-owned after save and are never auto-purged.
 * Any other non-empty api_source without valid YouTube metadata is cleared
 * so derived content cannot live without an expiry. A missing expiry is not a keep.
 */
export function shouldPurgeYoutubeData(
  recipe: {
    api_source: string | null;
    api_video_id?: string | null;
    api_channel_title?: string | null;
    api_fetched_at?: string | null;
    api_expires_at: string | null;
  },
  now: Date,
): boolean {
  if (recipe.api_source == null || recipe.api_source === '') return false;
  if (isUserOwnedGeminiSource(recipe.api_source)) return false;
  const candidate = {
    api_source: recipe.api_source,
    api_video_id: recipe.api_video_id ?? '',
    api_channel_title: recipe.api_channel_title ?? '',
    api_fetched_at: recipe.api_fetched_at ?? '',
    api_expires_at: recipe.api_expires_at ?? '',
  };
  if (!isValidYoutubeApiColumns(candidate, now)) return true;
  const exp = Date.parse(candidate.api_expires_at);
  if (Number.isNaN(exp)) return true;
  return exp <= now.getTime();
}

export function clearedYoutubeSnapshot(
  recipe: YoutubeStoredSnapshot,
  title: string,
): YoutubeClearedSnapshot {
  const servingsFromApi = recipe.servings_origin === 'api';
  const minutesFromApi = recipe.minutes_origin === 'api';
  const imageFromApi = recipe.image_origin === 'api';
  return {
    title,
    description: null,
    notes: recipe.notes,
    source_url: recipe.source_url,
    ingredients: [],
    steps: [],
    servings: servingsFromApi ? 1 : recipe.servings,
    servings_unknown: servingsFromApi ? true : recipe.servings_unknown,
    servings_origin: servingsFromApi ? null : recipe.servings_origin,
    total_minutes: minutesFromApi ? null : recipe.total_minutes,
    minutes_origin: minutesFromApi ? null : recipe.minutes_origin,
    image_uri: imageFromApi ? null : recipe.image_uri,
    image_origin: imageFromApi ? null : recipe.image_origin,
    api_source: null,
    api_video_id: null,
    api_channel_title: null,
    api_fetched_at: null,
    api_expires_at: null,
  };
}

export function planYoutubePurge(recipe: YoutubeStoredSnapshot, now: Date): YoutubePurgePlan {
  if (!shouldPurgeYoutubeData(recipe, now)) return { action: 'keep' };
  return {
    action: 'clear',
    ...clearedYoutubeSnapshot(recipe, EXPIRED_YOUTUBE_TITLE),
  };
}

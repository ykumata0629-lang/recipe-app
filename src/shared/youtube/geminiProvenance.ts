import { VIDEO_ID_PATTERN } from './constants';
import { assertUtcIso } from './expiry';
import { FETCHED_AT_FUTURE_SKEW_MS } from './provenance';

/**
 * Logical columns for a saved Gemini video recipe.
 * `api_expires_at` is always null: after save the row is user-owned (policy B)
 * and is not on the YouTube 30-day retention clock.
 *
 * The model id is not a separate database column. `toColumns` / `fromColumns`
 * store it in `api_channel_title`. That reuse is only for `gemini_video`.
 * YouTube rows still store the real channel title in `api_channel_title`.
 */
export type GeminiVideoApiColumns = {
  api_source: 'gemini_video';
  api_video_id: string;
  api_model_id: string | null;
  api_fetched_at: string;
  api_expires_at: null;
};

/** Row shape written to `recipes`. Model id lives in `api_channel_title`. */
export type GeminiVideoStoredColumns = {
  api_source: 'gemini_video';
  api_video_id: string;
  api_channel_title: string | null;
  api_fetched_at: string;
  api_expires_at: null;
};

const MODEL_ID_MAX = 200;

export function toColumns(row: GeminiVideoApiColumns): GeminiVideoStoredColumns {
  return {
    api_source: 'gemini_video',
    api_video_id: row.api_video_id,
    api_channel_title: row.api_model_id,
    api_fetched_at: row.api_fetched_at,
    api_expires_at: null,
  };
}

export function fromColumns(row: GeminiVideoStoredColumns): GeminiVideoApiColumns {
  return {
    api_source: 'gemini_video',
    api_video_id: row.api_video_id,
    api_model_id: row.api_channel_title,
    api_fetched_at: row.api_fetched_at,
    api_expires_at: null,
  };
}

/**
 * Stored Gemini video provenance. Does not require a 30-day `expiresAt`.
 * `fetchedAt` is strict UTC ISO-8601 with milliseconds and a Z suffix.
 * A timestamp ahead of `now` by more than the YouTube clock skew is rejected.
 */
export function isValidGeminiVideoApiColumns(
  value: unknown,
  now: Date = new Date(),
): value is GeminiVideoApiColumns {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (row.api_source !== 'gemini_video') return false;
  if (typeof row.api_video_id !== 'string' || !VIDEO_ID_PATTERN.test(row.api_video_id)) return false;
  if (row.api_model_id !== null) {
    if (typeof row.api_model_id !== 'string') return false;
    if (row.api_model_id.length === 0 || row.api_model_id.length > MODEL_ID_MAX) return false;
  }
  if (typeof row.api_fetched_at !== 'string') return false;
  try {
    assertUtcIso(row.api_fetched_at);
  } catch {
    return false;
  }
  if (row.api_expires_at !== null) return false;
  const fetched = Date.parse(row.api_fetched_at);
  if (Number.isNaN(fetched) || fetched > now.getTime() + FETCHED_AT_FUTURE_SKEW_MS) return false;
  return true;
}

/**
 * Saved Gemini output the user owns after import.
 * `gemini_video` and `gemini_image` are kept by auto-purge and by backup export.
 * This does not accept a row for create or update. Saving `gemini_image` is a later change.
 */
export function isUserOwnedGeminiSource(source: string | null | undefined): boolean {
  return source === 'gemini_video' || source === 'gemini_image';
}

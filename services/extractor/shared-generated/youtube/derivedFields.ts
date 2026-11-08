/** 'api' values are removed when YouTube data is purged. 'user' values are kept. */
export type FieldOrigin = 'api' | 'user' | null;

/**
 * Every API-derived field. Purge and storage both use this list.
 * `servings_text` is not a column: it is the display of `servings` plus
 * `servings_unknown` (人数不明 when the count is unknown).
 * `notes` and `source_url` are intentionally absent.
 */
export const API_DERIVED_FIELDS = [
  'title',
  'description',
  'ingredients',
  'steps',
  'servings',
  'servings_text',
  'total_minutes',
  'image_uri',
  'api_source',
  'api_video_id',
  'api_channel_title',
  'api_fetched_at',
  'api_expires_at',
] as const;

export type ApiDerivedField = (typeof API_DERIVED_FIELDS)[number];

/** Columns cleared only when the matching origin is 'api'. */
export const ORIGIN_GATED_API_COLUMNS = [
  { column: 'servings', origin: 'servings_origin' },
  { column: 'servings_unknown', origin: 'servings_origin' },
  { column: 'total_minutes', origin: 'minutes_origin' },
  { column: 'image_uri', origin: 'image_origin' },
] as const;

export const API_ORIGIN_COLUMNS = ['servings_origin', 'minutes_origin', 'image_origin'] as const;

/** Child rows that always go away with API-derived content. */
export const API_DERIVED_CHILD_DELETES = [
  'DELETE FROM ingredients WHERE recipe_id = ?',
  'DELETE FROM steps WHERE recipe_id = ?',
] as const;

/**
 * One UPDATE used by expiry purge and explicit deletion.
 * Servings, minutes, and image change only when their origin is 'api'.
 */
export function clearApiDerivedUpdateSql(): string {
  return `UPDATE recipes SET
    title = ?,
    description = NULL,
    servings = CASE WHEN servings_origin = 'api' THEN 1 ELSE servings END,
    servings_unknown = CASE WHEN servings_origin = 'api' THEN 1 ELSE servings_unknown END,
    servings_origin = CASE WHEN servings_origin = 'api' THEN NULL ELSE servings_origin END,
    total_minutes = CASE WHEN minutes_origin = 'api' THEN NULL ELSE total_minutes END,
    minutes_origin = CASE WHEN minutes_origin = 'api' THEN NULL ELSE minutes_origin END,
    image_uri = CASE WHEN image_origin = 'api' THEN NULL ELSE image_uri END,
    image_origin = CASE WHEN image_origin = 'api' THEN NULL ELSE image_origin END,
    api_source = NULL,
    api_video_id = NULL,
    api_channel_title = NULL,
    api_fetched_at = NULL,
    api_expires_at = NULL,
    updated_at = ?
  WHERE id = ?`;
}

/**
 * Fail-closed origin rule shared by the form, the DB layer, and refresh merging.
 * On an API-sourced recipe only an established 'user' origin survives; anything
 * else (null, unknown, cleared-then-retyped) is 'api'. Without API source,
 * only explicit 'api'/'user' are kept.
 */
export function stickyOrigin(
  current: FieldOrigin | undefined,
  hasValue: boolean,
  apiSourced: boolean,
): FieldOrigin {
  if (current === 'user' && hasValue) return 'user';
  if (apiSourced) return 'api';
  if (!hasValue) return null;
  return current === 'api' ? 'api' : null;
}

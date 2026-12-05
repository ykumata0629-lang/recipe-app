import { newId } from '@/src/lib/id';
import { CLEARED_YOUTUBE_TITLE, EXPIRED_YOUTUBE_TITLE } from '@/src/shared/youtube/constants';
import {
  API_DERIVED_CHILD_DELETES,
  clearApiDerivedUpdateSql,
  type FieldOrigin,
} from '@/src/shared/youtube/derivedFields';
import {
  fromColumns,
  isUserOwnedGeminiSource,
  isValidGeminiImageApiColumns,
  isValidGeminiVideoApiColumns,
  toColumns,
  toImageColumns,
  type GeminiImageApiColumns,
} from '@/src/shared/youtube/geminiProvenance';
import {
  INVALID_PROVENANCE_MESSAGE,
  isValidYoutubeApiColumns,
} from '@/src/shared/youtube/provenance';
import { shouldPurgeYoutubeData } from '@/src/shared/youtube/purge';

import { getDb } from './client';
import { withWriteTransaction } from './tx';
import type {
  GeminiVideoApiColumns,
  Ingredient,
  ListRecipesOptions,
  Recipe,
  RecipeDetail,
  RecipeInput,
  RecipeListItem,
  Step,
  Tag,
  YoutubeApiColumns,
} from './types';

/** YouTube, Gemini video, and Gemini photo provenance cannot replace each other. */
const API_SOURCE_SWITCH_MESSAGE = 'YouTube由来とGemini動画由来と写真取り込みは切り替えできません';

/**
 * Columns already stored for a magazine-image recipe. Round-tripped on edit
 * when the client omits `api`. Not part of the client create/update payload.
 */
type GeminiImageStoredColumns = {
  api_source: 'gemini_image';
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
};

type StoredApiColumns =
  | YoutubeApiColumns
  | GeminiVideoApiColumns
  | GeminiImageApiColumns
  | GeminiImageStoredColumns;

type PersistColumns = {
  api_source: string;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
};

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeTotalMinutes(
  value: number | null | undefined,
): number | null {
  if (value == null) return null;
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function normalizeRecipe(row: Recipe): Recipe {
  return {
    ...row,
    description: row.description ?? null,
    source_url: row.source_url ?? null,
    image_uri: row.image_uri ?? null,
    notes: row.notes ?? null,
    total_minutes: row.total_minutes ?? null,
    deleted_at: row.deleted_at ?? null,
    api_source: row.api_source ?? null,
    api_video_id: row.api_video_id ?? null,
    api_channel_title: row.api_channel_title ?? null,
    api_fetched_at: row.api_fetched_at ?? null,
    api_expires_at: row.api_expires_at ?? null,
    servings_unknown: Number(row.servings_unknown) === 1,
    servings_origin: asOrigin(row.servings_origin),
    minutes_origin: asOrigin(row.minutes_origin),
    image_origin: asOrigin(row.image_origin),
  };
}

function asOrigin(value: unknown): FieldOrigin {
  return value === 'api' || value === 'user' ? value : null;
}

function servingsColumns(input: RecipeInput): { servings: number; servingsUnknown: number } {
  const servings = input.servings > 0 ? input.servings : 1;
  return { servings, servingsUnknown: input.servings_unknown ? 1 : 0 };
}

type StoredOrigins = {
  servings_origin: FieldOrigin;
  minutes_origin: FieldOrigin;
  image_origin: FieldOrigin;
};

/**
 * Fail-closed origin for a write. Empty values carry no origin. On an
 * API-sourced recipe a non-empty value is 'api' unless 'user' is both requested
 * and already established in the stored row (entered before the import).
 */
function originForWrite(
  requested: FieldOrigin | undefined,
  stored: FieldOrigin | undefined,
  hasValue: boolean,
  apiSourced: boolean,
): FieldOrigin {
  if (!hasValue) return null;
  if (!apiSourced) return asOrigin(requested);
  if (requested === 'user' && stored === 'user') return 'user';
  return 'api';
}

/** YouTube columns as-is. Gemini model id is written into api_channel_title. */
function columnsForPersist(api: StoredApiColumns | null): PersistColumns | null {
  if (api == null) return null;
  if (api.api_source === 'gemini_video') return toColumns(api);
  if (api.api_source === 'gemini_image') {
    if ('api_model_id' in api) return toImageColumns(api);
    return {
      api_source: api.api_source,
      api_video_id: api.api_video_id,
      api_channel_title: api.api_channel_title,
      api_fetched_at: api.api_fetched_at,
      api_expires_at: api.api_expires_at,
    };
  }
  return api;
}

/**
 * Accept valid YouTube, Gemini video, or Gemini photo provenance.
 * Null clears stored API columns. Anything else is rejected.
 * YouTube validation is unchanged: a Gemini object never satisfies it.
 * An incomplete gemini_image object is still rejected.
 */
function apiForWrite(api: RecipeInput['api'], now: Date): StoredApiColumns | null {
  if (api == null) return null;
  if (isValidYoutubeApiColumns(api, now)) return api;
  if (isValidGeminiVideoApiColumns(api, now)) return api;
  if (isValidGeminiImageApiColumns(api, now)) return api;
  throw new Error(INVALID_PROVENANCE_MESSAGE);
}

function rejectApiSourceSwitch(
  existingSource: string | null,
  next: StoredApiColumns | null,
): void {
  if (next == null) return;
  if (existingSource == null || existingSource === '' || existingSource === next.api_source) return;
  const known =
    existingSource === 'youtube' || existingSource === 'gemini_video' || existingSource === 'gemini_image';
  if (known) throw new Error(API_SOURCE_SWITCH_MESSAGE);
}

async function readStoredApi(id: string): Promise<StoredApiColumns | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{
    api_source: string | null;
    api_video_id: string | null;
    api_channel_title: string | null;
    api_fetched_at: string | null;
    api_expires_at: string | null;
  }>(
    `SELECT api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at
     FROM recipes WHERE id = ?`,
    [id],
  );
  if (!row || row.api_source == null || row.api_source === '') return null;
  if (row.api_source === 'gemini_image') {
    return {
      api_source: 'gemini_image',
      api_video_id: row.api_video_id,
      api_channel_title: row.api_channel_title,
      api_fetched_at: row.api_fetched_at,
      api_expires_at: row.api_expires_at,
    };
  }
  if (row.api_source === 'gemini_video') {
    const candidate = fromColumns({
      api_source: 'gemini_video',
      api_video_id: row.api_video_id ?? '',
      api_channel_title: row.api_channel_title,
      api_fetched_at: row.api_fetched_at ?? '',
      api_expires_at: null,
    });
    if (!isValidGeminiVideoApiColumns(candidate, new Date())) {
      throw new Error(INVALID_PROVENANCE_MESSAGE);
    }
    return candidate;
  }
  const candidate = {
    api_source: 'youtube' as const,
    api_video_id: row.api_video_id ?? '',
    api_channel_title: row.api_channel_title ?? '',
    api_fetched_at: row.api_fetched_at ?? '',
    api_expires_at: row.api_expires_at ?? '',
  };
  if (row.api_source !== 'youtube' || !isValidYoutubeApiColumns(candidate, new Date())) {
    throw new Error(INVALID_PROVENANCE_MESSAGE);
  }
  return candidate;
}

async function tagsForRecipes(
  recipeIds: string[],
): Promise<Map<string, Tag[]>> {
  const map = new Map<string, Tag[]>();
  if (recipeIds.length === 0) return map;
  const db = await getDb();
  const placeholders = recipeIds.map(() => '?').join(',');
  const rows = await db.getAllAsync<{
    recipe_id: string;
    id: string;
    name: string;
  }>(
    `SELECT rt.recipe_id, t.id, t.name
     FROM recipe_tags rt
     JOIN tags t ON t.id = rt.tag_id
     WHERE rt.recipe_id IN (${placeholders})
     ORDER BY t.name COLLATE NOCASE`,
    recipeIds,
  );
  for (const r of rows) {
    const list = map.get(r.recipe_id) ?? [];
    list.push({ id: r.id, name: r.name });
    map.set(r.recipe_id, list);
  }
  return map;
}

export async function listTags(): Promise<Tag[]> {
  const db = await getDb();
  return db.getAllAsync<Tag>(
    `SELECT t.id, t.name FROM tags t
     WHERE EXISTS (
       SELECT 1 FROM recipe_tags rt
       JOIN recipes r ON r.id = rt.recipe_id
       WHERE rt.tag_id = t.id AND r.deleted_at IS NULL
     )
     ORDER BY t.name COLLATE NOCASE`,
  );
}

export async function listRecipes(
  options: ListRecipesOptions = {},
): Promise<RecipeListItem[]> {
  await purgeExpiredYoutubeData(new Date());
  const db = await getDb();
  const search = options.search?.trim();
  const tagIds = options.tagIds?.filter(Boolean) ?? [];

  const params: (string | number)[] = [];
  let sql = `
    SELECT DISTINCT r.*
    FROM recipes r
  `;

  if (tagIds.length > 0) {
    sql += `
      JOIN recipe_tags rt_filter ON rt_filter.recipe_id = r.id
        AND rt_filter.tag_id IN (${tagIds.map(() => '?').join(',')})
    `;
    params.push(...tagIds);
  }

  sql += ` WHERE r.deleted_at IS NULL`;

  if (search) {
    sql += `
      AND (
        r.title LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM ingredients i
          WHERE i.recipe_id = r.id AND i.name LIKE ? ESCAPE '\\'
        )
      )
    `;
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like);
  }

  if (tagIds.length > 0) {
    sql += `
      GROUP BY r.id
      HAVING COUNT(DISTINCT rt_filter.tag_id) = ?
    `;
    params.push(tagIds.length);
  }

  sql += ` ORDER BY r.updated_at DESC`;

  const recipes = await db.getAllAsync<Recipe>(sql, params);
  const tagMap = await tagsForRecipes(recipes.map((r) => r.id));
  return recipes.map((r) => ({
    ...normalizeRecipe(r),
    tags: tagMap.get(r.id) ?? [],
  }));
}

export async function getRecipe(id: string): Promise<RecipeDetail | null> {
  await purgeExpiredYoutubeData(new Date());
  const db = await getDb();
  const recipe = await db.getFirstAsync<Recipe>(
    `SELECT * FROM recipes WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
  if (!recipe) return null;

  const ingredients = await db.getAllAsync<Ingredient>(
    `SELECT * FROM ingredients WHERE recipe_id = ? ORDER BY position ASC, rowid ASC`,
    [id],
  );
  const steps = await db.getAllAsync<Step>(
    `SELECT * FROM steps WHERE recipe_id = ? ORDER BY position ASC, rowid ASC`,
    [id],
  );
  const tagMap = await tagsForRecipes([id]);

  return {
    ...normalizeRecipe(recipe),
    ingredients,
    steps,
    tags: tagMap.get(id) ?? [],
  };
}

type Db = Awaited<ReturnType<typeof getDb>>;

async function ensureTagIds(db: Db, names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const existing = await db.getFirstAsync<Tag>(
      `SELECT id, name FROM tags WHERE name = ? COLLATE NOCASE`,
      [name],
    );
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    const id = newId();
    await db.runAsync(`INSERT INTO tags (id, name) VALUES (?, ?)`, [id, name]);
    ids.push(id);
  }
  return ids;
}

async function insertChildren(
  db: Db,
  recipeId: string,
  input: RecipeInput,
): Promise<void> {

  for (let i = 0; i < input.ingredients.length; i++) {
    const ing = input.ingredients[i];
    const name = ing.name.trim();
    if (!name) continue;
    await db.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name, quantity, unit, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        newId(),
        recipeId,
        i,
        name,
        ing.quantity ?? null,
        ing.unit?.trim() || null,
        ing.note?.trim() || null,
      ],
    );
  }

  for (let i = 0; i < input.steps.length; i++) {
    const text = input.steps[i].text.trim();
    if (!text) continue;
    await db.runAsync(
      `INSERT INTO steps (id, recipe_id, position, text) VALUES (?, ?, ?, ?)`,
      [newId(), recipeId, i, text],
    );
  }

  const tagIds = await ensureTagIds(db, input.tags);
  for (const tagId of tagIds) {
    await db.runAsync(
      `INSERT OR IGNORE INTO recipe_tags (recipe_id, tag_id) VALUES (?, ?)`,
      [recipeId, tagId],
    );
  }
}

export async function createRecipe(input: RecipeInput): Promise<string> {
  const now = new Date();
  const api = columnsForPersist(apiForWrite(input.api, now));
  const title = input.title.trim();
  if (!title) throw new Error('タイトルは必須です');
  const id = newId();
  const ts = nowIso();
  const servings = servingsColumns(input);

  await withWriteTransaction(async (db) => {
    await db.runAsync(
      `INSERT INTO recipes (
        id, title, description, servings, servings_unknown, servings_origin,
        source_url, image_uri, image_origin, notes, total_minutes, minutes_origin,
        api_source, api_video_id, api_channel_title,
        api_fetched_at, api_expires_at, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        title,
        input.description?.trim() || null,
        servings.servings,
        servings.servingsUnknown,
        originForWrite(input.servings_origin, null, !servings.servingsUnknown, api != null),
        input.source_url?.trim() || null,
        input.image_uri?.trim() || null,
        originForWrite(input.image_origin, null, Boolean(input.image_uri?.trim()), api != null),
        input.notes?.trim() || null,
        normalizeTotalMinutes(input.total_minutes),
        originForWrite(
          input.minutes_origin,
          null,
          normalizeTotalMinutes(input.total_minutes) != null,
          api != null,
        ),
        api?.api_source ?? null,
        api?.api_video_id ?? null,
        api?.api_channel_title ?? null,
        api?.api_fetched_at ?? null,
        api?.api_expires_at ?? null,
        ts,
        ts,
      ],
    );
    await insertChildren(db, id, input);
  });
  return id;
}

export async function updateRecipe(
  id: string,
  input: RecipeInput,
): Promise<void> {
  const now = new Date();
  const suppliedApi = input.api === undefined ? undefined : apiForWrite(input.api, now);
  const title = input.title.trim();
  if (!title) throw new Error('タイトルは必須です');
  const db = await getDb();
  const existing = await db.getFirstAsync<{ id: string; api_source: string | null } & StoredOrigins>(
    `SELECT id, api_source, servings_origin, minutes_origin, image_origin FROM recipes WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
  if (!existing) throw new Error('レシピが見つかりません');
  if (suppliedApi !== undefined) rejectApiSourceSwitch(existing.api_source, suppliedApi);

  const api = columnsForPersist(suppliedApi === undefined ? await readStoredApi(id) : suppliedApi);
  // A recipe saved without YouTube data had only user-entered values, so an unset
  // origin there is an established 'user' origin (first import onto a manual recipe).
  const storedManual = existing.api_source == null || existing.api_source === '';
  const established = (o: FieldOrigin | undefined): FieldOrigin =>
    o === 'user' || (storedManual && o == null) ? 'user' : asOrigin(o);
  const servings = servingsColumns(input);
  const minutes = normalizeTotalMinutes(input.total_minutes);
  const image = input.image_uri?.trim() || null;
  const ts = nowIso();
  await withWriteTransaction(async (db) => {
    await db.runAsync(
      `UPDATE recipes SET
        title = ?, description = ?, servings = ?, servings_unknown = ?, servings_origin = ?,
        source_url = ?, image_uri = ?, image_origin = ?, notes = ?, total_minutes = ?,
        minutes_origin = ?,
        api_source = ?, api_video_id = ?, api_channel_title = ?,
        api_fetched_at = ?, api_expires_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        title,
        input.description?.trim() || null,
        servings.servings,
        servings.servingsUnknown,
        originForWrite(
          input.servings_origin,
          established(existing.servings_origin),
          !servings.servingsUnknown,
          api != null,
        ),
        input.source_url?.trim() || null,
        image,
        originForWrite(input.image_origin, established(existing.image_origin), image != null, api != null),
        input.notes?.trim() || null,
        minutes,
        originForWrite(input.minutes_origin, established(existing.minutes_origin), minutes != null, api != null),
        api?.api_source ?? null,
        api?.api_video_id ?? null,
        api?.api_channel_title ?? null,
        api?.api_fetched_at ?? null,
        api?.api_expires_at ?? null,
        ts,
        id,
      ],
    );
    await db.runAsync(`DELETE FROM ingredients WHERE recipe_id = ?`, [id]);
    await db.runAsync(`DELETE FROM steps WHERE recipe_id = ?`, [id]);
    await db.runAsync(`DELETE FROM recipe_tags WHERE recipe_id = ?`, [id]);
    await insertChildren(db, id, input);
  });
}

export async function softDeleteRecipe(id: string): Promise<void> {
  await withWriteTransaction(async (db) => {
    const row = await db.getFirstAsync<{ api_source: string | null }>(
      `SELECT api_source FROM recipes WHERE id = ? AND deleted_at IS NULL`,
      [id],
    );
    if (!row) return;
    // Only YouTube API rows lose their body. gemini_video, gemini_image, and manual stay intact.
    // Clearing and the delete mark commit together, so a failure leaves neither.
    if (row.api_source === 'youtube') {
      await clearApiDerivedContentIn(db, id, CLEARED_YOUTUBE_TITLE);
    }
    const ts = nowIso();
    await db.runAsync(
      `UPDATE recipes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
      [ts, ts, id],
    );
  });
}

async function clearApiDerivedContentIn(db: Db, id: string, title: string): Promise<void> {
  await db.runAsync(clearApiDerivedUpdateSql(), [title, nowIso(), id]);
  for (const sql of API_DERIVED_CHILD_DELETES) {
    await db.runAsync(sql, [id]);
  }
}

function clearApiDerivedContent(id: string, title: string): Promise<void> {
  return withWriteTransaction((db) => clearApiDerivedContentIn(db, id, title));
}

/**
 * Drop expired YouTube Data API fields, including soft-deleted rows.
 * Notes and source_url stay. Offline: uses `now` only.
 */
export async function purgeExpiredYoutubeData(now: Date = new Date()): Promise<number> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    api_source: string | null;
    api_video_id: string | null;
    api_channel_title: string | null;
    api_fetched_at: string | null;
    api_expires_at: string | null;
  }>(
    `SELECT id, api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at
     FROM recipes
     WHERE api_source IS NOT NULL`,
  );
  let cleared = 0;
  for (const row of rows) {
    if (!shouldPurgeYoutubeData(row, now)) continue;
    await clearApiDerivedContent(row.id, EXPIRED_YOUTUBE_TITLE);
    cleared += 1;
  }
  return cleared;
}

/**
 * Magazine-image rows only drop api_* columns. Title and ingredients stay.
 * YouTube and gemini_video keep the full clear, including the cleared title.
 */
function clearGeminiImageApiColumns(id: string): Promise<void> {
  return withWriteTransaction(async (db) => {
    await db.runAsync(
      `UPDATE recipes SET
        api_source = NULL,
        api_video_id = NULL,
        api_channel_title = NULL,
        api_fetched_at = NULL,
        api_expires_at = NULL,
        updated_at = ?
       WHERE id = ?`,
      [nowIso(), id],
    );
  });
}

/** Explicit user action: remove API-derived content immediately. Notes and source_url stay. */
export async function clearYoutubeDerivedData(id: string): Promise<void> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ api_source: string | null }>(
    `SELECT api_source FROM recipes WHERE id = ?`,
    [id],
  );
  if (!row || (row.api_source !== 'youtube' && !isUserOwnedGeminiSource(row.api_source))) return;
  if (row.api_source === 'gemini_image') {
    await clearGeminiImageApiColumns(id);
    return;
  }
  await clearApiDerivedContent(id, CLEARED_YOUTUBE_TITLE);
}

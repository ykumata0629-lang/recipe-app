import {
  isBackupRecipeImportable,
  parseBackup,
  prepareRestoredRecipe,
  sanitizeApiDerivedRecipe,
  type BackupFileV2,
  type BackupIngredient,
  type BackupOrigin,
  type BackupRecipe,
  type BackupStep,
  type BackupTag,
  type RestoreResult,
} from '@/src/lib/backup';
import { isUserOwnedGeminiSource } from '@/src/shared/youtube/geminiProvenance';

import { getDb } from './client';
import { purgeExpiredYoutubeData } from './recipes';
import { withWriteTransaction } from './tx';

type Db = Awaited<ReturnType<typeof getDb>>;

type RecipeRow = {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  servings_unknown: number | boolean;
  servings_origin: string | null;
  source_url: string | null;
  image_uri: string | null;
  image_origin: string | null;
  notes: string | null;
  total_minutes: number | null;
  minutes_origin: string | null;
  api_source: string | null;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

type IngredientRow = {
  id: string;
  recipe_id: string;
  position: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
};

type StepRow = {
  id: string;
  recipe_id: string;
  position: number;
  text: string;
};

type TagRow = {
  recipe_id: string;
  id: string;
  name: string;
};

function asOrigin(value: string | null): BackupOrigin {
  return value === 'api' || value === 'user' ? value : null;
}

function asBool(value: number | boolean): boolean {
  return value === true || value === 1;
}

function textOrNull(value: string | null): string | null {
  return value ?? null;
}

function toIngredient(row: IngredientRow): BackupIngredient {
  const note = textOrNull(row.note);
  return {
    id: row.id,
    recipe_id: row.recipe_id,
    position: row.position,
    name: row.name,
    quantity: row.quantity ?? null,
    unit: textOrNull(row.unit),
    note,
    raw_text: note,
  };
}

function toStep(row: StepRow): BackupStep {
  return {
    id: row.id,
    recipe_id: row.recipe_id,
    position: row.position,
    text: row.text,
  };
}

function toPortableRecipe(
  row: RecipeRow,
  ingredients: BackupIngredient[],
  steps: BackupStep[],
  tags: BackupTag[],
): BackupRecipe {
  const shared = {
    id: row.id,
    source_url: textOrNull(row.source_url),
    notes: textOrNull(row.notes),
    created_at: row.created_at,
    updated_at: row.updated_at,
    tags,
    servings: row.servings,
    servings_unknown: asBool(row.servings_unknown),
    servings_origin: asOrigin(row.servings_origin),
    total_minutes: row.total_minutes ?? null,
    minutes_origin: asOrigin(row.minutes_origin),
    image_origin: asOrigin(row.image_origin),
  };
  // YouTube API rows lose their body. gemini_video and gemini_image are user-owned
  // and are exported like a manual recipe: body kept, needsRefetch false, no api_* keys.
  if (row.api_source != null && row.api_source.trim() !== '' && !isUserOwnedGeminiSource(row.api_source)) {
    return sanitizeApiDerivedRecipe(shared);
  }
  return {
    ...shared,
    title: row.title,
    description: textOrNull(row.description),
    deleted_at: null,
    ingredients,
    steps,
    needsRefetch: false,
  };
}

/**
 * Non-deleted recipes only.
 * Purges expired YouTube rows first, then omits API-derived content.
 * image_uri is not exported. Settings, the extractor token, and consent are not read.
 */
export async function exportBackup(now: Date = new Date()): Promise<BackupFileV2> {
  await purgeExpiredYoutubeData(now);
  const db = await getDb();
  const recipes = await db.getAllAsync<RecipeRow>(
    `SELECT
       id, title, description, servings, servings_unknown, servings_origin,
       source_url, image_uri, image_origin, notes, total_minutes, minutes_origin,
       api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
       created_at, updated_at, deleted_at
     FROM recipes
     WHERE deleted_at IS NULL
     ORDER BY created_at ASC, id ASC`,
  );
  const ids = recipes.map((recipe) => recipe.id);
  const ingredients = new Map<string, BackupIngredient[]>();
  const steps = new Map<string, BackupStep[]>();
  const tags = new Map<string, BackupTag[]>();
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const ingredientRows = await db.getAllAsync<IngredientRow>(
      `SELECT id, recipe_id, position, name, quantity, unit, note
       FROM ingredients
       WHERE recipe_id IN (${placeholders})
       ORDER BY position ASC, rowid ASC`,
      ids,
    );
    for (const row of ingredientRows) {
      const list = ingredients.get(row.recipe_id) ?? [];
      list.push(toIngredient(row));
      ingredients.set(row.recipe_id, list);
    }
    const stepRows = await db.getAllAsync<StepRow>(
      `SELECT id, recipe_id, position, text
       FROM steps
       WHERE recipe_id IN (${placeholders})
       ORDER BY position ASC, rowid ASC`,
      ids,
    );
    for (const row of stepRows) {
      const list = steps.get(row.recipe_id) ?? [];
      list.push(toStep(row));
      steps.set(row.recipe_id, list);
    }
    const tagRows = await db.getAllAsync<TagRow>(
      `SELECT rt.recipe_id AS recipe_id, t.id AS id, t.name AS name
       FROM recipe_tags rt
       JOIN tags t ON t.id = rt.tag_id
       WHERE rt.recipe_id IN (${placeholders})
       ORDER BY t.name COLLATE NOCASE, t.id ASC`,
      ids,
    );
    for (const row of tagRows) {
      const list = tags.get(row.recipe_id) ?? [];
      list.push({ id: row.id, name: row.name });
      tags.set(row.recipe_id, list);
    }
  }

  const file: BackupFileV2 = {
    format: 'recipe-app-backup',
    version: 2,
    exportedAt: now.toISOString(),
    recipes: recipes.map((recipe) =>
      toPortableRecipe(
        recipe,
        ingredients.get(recipe.id) ?? [],
        steps.get(recipe.id) ?? [],
        tags.get(recipe.id) ?? [],
      ),
    ),
  };
  const parsed = parseBackup(JSON.stringify(file));
  if (parsed.version !== 2) {
    throw new Error('backup export was not version 2');
  }
  return parsed;
}

async function idsExist(
  db: Db,
  table: 'ingredients' | 'steps',
  ids: string[],
  exceptRecipeId?: string,
): Promise<boolean> {
  if (ids.length === 0) return false;
  const placeholders = ids.map(() => '?').join(',');
  const sql = exceptRecipeId
    ? `SELECT id FROM ${table} WHERE id IN (${placeholders}) AND recipe_id != ? LIMIT 1`
    : `SELECT id FROM ${table} WHERE id IN (${placeholders}) LIMIT 1`;
  const params = exceptRecipeId ? [...ids, exceptRecipeId] : ids;
  const row = await db.getFirstAsync<{ id: string }>(sql, params);
  return row != null;
}

async function tagsConflict(db: Db, tags: BackupTag[]): Promise<boolean> {
  for (const tag of tags) {
    const byName = await db.getFirstAsync<{ id: string }>(
      `SELECT id FROM tags WHERE name = ? COLLATE NOCASE`,
      [tag.name],
    );
    if (byName) continue;
    const byId = await db.getFirstAsync<{ name: string }>(
      `SELECT name FROM tags WHERE id = ?`,
      [tag.id],
    );
    if (byId && byId.name.toLowerCase() !== tag.name.toLowerCase()) return true;
  }
  return false;
}

async function resolveTagId(db: Db, tag: BackupTag): Promise<string> {
  const byName = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM tags WHERE name = ? COLLATE NOCASE`,
    [tag.name],
  );
  if (byName) return byName.id;
  const byId = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM tags WHERE id = ?`,
    [tag.id],
  );
  if (!byId) {
    await db.runAsync(`INSERT INTO tags (id, name) VALUES (?, ?)`, [tag.id, tag.name]);
    return tag.id;
  }
  return byId.id;
}

async function insertRecipeChildren(db: Db, recipe: BackupRecipe): Promise<void> {
  for (const ingredient of recipe.ingredients) {
    await db.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name, quantity, unit, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        ingredient.id,
        recipe.id,
        ingredient.position,
        ingredient.name,
        ingredient.quantity,
        ingredient.unit,
        ingredient.note,
      ],
    );
  }
  for (const step of recipe.steps) {
    await db.runAsync(
      `INSERT INTO steps (id, recipe_id, position, text) VALUES (?, ?, ?, ?)`,
      [step.id, recipe.id, step.position, step.text],
    );
  }
  const linked = new Set<string>();
  for (const tag of recipe.tags) {
    const tagId = await resolveTagId(db, tag);
    if (linked.has(tagId)) continue;
    linked.add(tagId);
    await db.runAsync(
      `INSERT OR IGNORE INTO recipe_tags (recipe_id, tag_id) VALUES (?, ?)`,
      [recipe.id, tagId],
    );
  }
}

async function insertRecipe(db: Db, recipe: BackupRecipe): Promise<void> {
  await db.runAsync(
    `INSERT INTO recipes (
      id, title, description, servings, servings_unknown, servings_origin,
      source_url, image_uri, image_origin, notes, total_minutes, minutes_origin,
      api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
      created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
    [
      recipe.id,
      recipe.title,
      recipe.description,
      recipe.servings,
      recipe.servings_unknown ? 1 : 0,
      recipe.servings_origin,
      recipe.source_url,
      recipe.image_origin,
      recipe.notes,
      recipe.total_minutes,
      recipe.minutes_origin,
      recipe.created_at,
      recipe.updated_at,
    ],
  );
  await insertRecipeChildren(db, recipe);
}

/**
 * Put a soft-deleted row back from the backup. image_uri is not in the file,
 * so the value already stored on the row is left in place. Children that
 * belonged to this recipe are replaced. Other recipes' rows are not touched.
 */
async function restoreDeletedRecipe(db: Db, recipe: BackupRecipe): Promise<void> {
  await db.runAsync(
    `UPDATE recipes SET
      title = ?, description = ?, servings = ?, servings_unknown = ?, servings_origin = ?,
      source_url = ?, image_origin = ?, notes = ?, total_minutes = ?, minutes_origin = ?,
      api_source = NULL, api_video_id = NULL, api_channel_title = NULL,
      api_fetched_at = NULL, api_expires_at = NULL,
      created_at = ?, updated_at = ?, deleted_at = NULL
     WHERE id = ?`,
    [
      recipe.title,
      recipe.description,
      recipe.servings,
      recipe.servings_unknown ? 1 : 0,
      recipe.servings_origin,
      recipe.source_url,
      recipe.image_origin,
      recipe.notes,
      recipe.total_minutes,
      recipe.minutes_origin,
      recipe.created_at,
      recipe.updated_at,
      recipe.id,
    ],
  );
  await db.runAsync(`DELETE FROM ingredients WHERE recipe_id = ?`, [recipe.id]);
  await db.runAsync(`DELETE FROM steps WHERE recipe_id = ?`, [recipe.id]);
  await db.runAsync(`DELETE FROM recipe_tags WHERE recipe_id = ?`, [recipe.id]);
  await insertRecipeChildren(db, recipe);
}

/**
 * Validate the whole file before any write. New ids are inserted in one
 * transaction. A live row with the same id is skipped. A soft-deleted row
 * is replaced from a non-deleted backup copy, including its children, and
 * deleted_at is cleared. Recipes absent from the file are left alone.
 * Version 1 API rows are sanitized inside the transaction before write.
 * API columns and image_uri are never written. api_expires_at from the file
 * is never stored and is never extended.
 */
export async function restoreBackup(
  text: string,
  now: Date = new Date(),
): Promise<RestoreResult> {
  const backup = parseBackup(text);
  const result: RestoreResult = { added: 0, skipped: 0, invalid: 0 };
  await withWriteTransaction(async (db) => {
    for (const recipe of backup.recipes) {
      const existing = await db.getFirstAsync<{ id: string; deleted_at: string | null }>(
        `SELECT id, deleted_at FROM recipes WHERE id = ?`,
        [recipe.id],
      );
      const bringBack = existing != null && existing.deleted_at != null && recipe.deleted_at === null;
      if (existing && !bringBack) {
        result.skipped += 1;
        continue;
      }
      if (recipe.deleted_at !== null) {
        result.invalid += 1;
        continue;
      }
      const prepared = prepareRestoredRecipe(backup.version, recipe);
      if (!isBackupRecipeImportable(prepared)) {
        result.invalid += 1;
        continue;
      }
      const ownId = bringBack ? prepared.id : undefined;
      const ingredientClash = await idsExist(
        db,
        'ingredients',
        prepared.ingredients.map((item) => item.id),
        ownId,
      );
      const stepClash = await idsExist(
        db,
        'steps',
        prepared.steps.map((item) => item.id),
        ownId,
      );
      if (ingredientClash || stepClash || (await tagsConflict(db, prepared.tags))) {
        result.invalid += 1;
        continue;
      }
      if (bringBack) await restoreDeletedRecipe(db, prepared);
      else await insertRecipe(db, prepared);
      result.added += 1;
    }
  });
  await purgeExpiredYoutubeData(now);
  return result;
}

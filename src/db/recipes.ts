import { newId } from '@/src/lib/id';

import { getDb } from './client';
import type {
  Ingredient,
  ListRecipesOptions,
  Recipe,
  RecipeDetail,
  RecipeInput,
  RecipeListItem,
  Step,
  Tag,
} from './types';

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
        r.title LIKE ?
        OR EXISTS (
          SELECT 1 FROM ingredients i
          WHERE i.recipe_id = r.id AND i.name LIKE ?
        )
      )
    `;
    const like = `%${search}%`;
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
    ...r,
    total_minutes: r.total_minutes ?? null,
    tags: tagMap.get(r.id) ?? [],
  }));
}

export async function getRecipe(id: string): Promise<RecipeDetail | null> {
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
    ...recipe,
    total_minutes: recipe.total_minutes ?? null,
    ingredients,
    steps,
    tags: tagMap.get(id) ?? [],
  };
}

async function ensureTagIds(names: string[]): Promise<string[]> {
  const db = await getDb();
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
  recipeId: string,
  input: RecipeInput,
): Promise<void> {
  const db = await getDb();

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

  const tagIds = await ensureTagIds(input.tags);
  for (const tagId of tagIds) {
    await db.runAsync(
      `INSERT OR IGNORE INTO recipe_tags (recipe_id, tag_id) VALUES (?, ?)`,
      [recipeId, tagId],
    );
  }
}

export async function createRecipe(input: RecipeInput): Promise<string> {
  const db = await getDb();
  const id = newId();
  const ts = nowIso();
  const title = input.title.trim();
  if (!title) throw new Error('タイトルは必須です');

  await db.execAsync('BEGIN');
  try {
    await db.runAsync(
      `INSERT INTO recipes (
        id, title, description, servings, source_url, image_uri, notes,
        total_minutes, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        title,
        input.description?.trim() || null,
        input.servings > 0 ? input.servings : 1,
        input.source_url?.trim() || null,
        input.image_uri?.trim() || null,
        input.notes?.trim() || null,
        normalizeTotalMinutes(input.total_minutes),
        ts,
        ts,
      ],
    );
    await insertChildren(id, input);
    await db.execAsync('COMMIT');
  } catch (e) {
    await db.execAsync('ROLLBACK');
    throw e;
  }
  return id;
}

export async function updateRecipe(
  id: string,
  input: RecipeInput,
): Promise<void> {
  const db = await getDb();
  const title = input.title.trim();
  if (!title) throw new Error('タイトルは必須です');
  const existing = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM recipes WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
  if (!existing) throw new Error('レシピが見つかりません');

  const ts = nowIso();
  await db.execAsync('BEGIN');
  try {
    await db.runAsync(
      `UPDATE recipes SET
        title = ?, description = ?, servings = ?, source_url = ?,
        image_uri = ?, notes = ?, total_minutes = ?, updated_at = ?
       WHERE id = ?`,
      [
        title,
        input.description?.trim() || null,
        input.servings > 0 ? input.servings : 1,
        input.source_url?.trim() || null,
        input.image_uri?.trim() || null,
        input.notes?.trim() || null,
        normalizeTotalMinutes(input.total_minutes),
        ts,
        id,
      ],
    );
    await db.runAsync(`DELETE FROM ingredients WHERE recipe_id = ?`, [id]);
    await db.runAsync(`DELETE FROM steps WHERE recipe_id = ?`, [id]);
    await db.runAsync(`DELETE FROM recipe_tags WHERE recipe_id = ?`, [id]);
    await insertChildren(id, input);
    await db.execAsync('COMMIT');
  } catch (e) {
    await db.execAsync('ROLLBACK');
    throw e;
  }
}

export async function softDeleteRecipe(id: string): Promise<void> {
  const db = await getDb();
  const ts = nowIso();
  await db.runAsync(
    `UPDATE recipes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [ts, ts, id],
  );
}

/**
 * Versioned local backup. Pure parse and serialize: no database and no I/O.
 * Settings, the extractor token, consent, and any other key are not part of
 * this document.
 *
 * image_uri is never written. Device-local paths are not portable, and restore
 * stores a null image. YouTube Data API content is not exported. YouTube rows
 * become a manual recipe with needsRefetch, a placeholder title, the source URL,
 * user notes, tags, timestamps, and only servings, minutes, or image origin when
 * that origin is exactly 'user'. A gemini_video or gemini_image row is user-owned:
 * export keeps the title, description, ingredients, and steps, with needsRefetch
 * false, and does not add API columns to the version 2 file.
 *
 * Format version 2 is what this app writes. Version 1 files are still accepted.
 * Any version 1 row with a non-empty api_source, including gemini_video and
 * gemini_image, is sanitized before insert. Legitimate Gemini content arrives
 * only as version 2 with needsRefetch false and no api_* keys.
 *
 * Ingredient `note` is the stored line (raw text when the amount was uncertain).
 * `raw_text` repeats that same string so the raw line is explicit in the file.
 */

export const BACKUP_FORMAT = 'recipe-app-backup' as const;
export const BACKUP_VERSION = 2 as const;
export const YOUTUBE_BACKUP_TITLE = 'YouTubeレシピ（再取得が必要）';

export const BACKUP_LIMITS = {
  maxBytes: 20 * 1024 * 1024,
  /** Above the schema (root, recipe, child list, child object). */
  maxDepth: 16,
  recipes: 100_000,
  ingredients: 10_000,
  steps: 10_000,
  tags: 10_000,
  /**
   * One string, in UTF-16 code units. A string this long cannot fit in the
   * file together with JSON syntax, so the 20 MiB byte budget is the real ceiling.
   */
  string: 20 * 1024 * 1024,
} as const;

const FORMAT_MESSAGE = 'バックアップの形式が正しくありません。データは変更していません。';

export const BACKUP_TOO_LARGE_MESSAGE =
  'バックアップが20MiBを超えます。データは変更していません。';

const TOO_DEEP_MESSAGE = 'バックアップの入れ子が深すぎます。データは変更していません。';

export class BackupFormatError extends Error {
  constructor(message: string = FORMAT_MESSAGE) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

export type BackupOrigin = 'api' | 'user' | null;

export type BackupIngredient = {
  id: string;
  recipe_id: string;
  position: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  /** Same value as `note`. The database has no separate raw-text column. */
  raw_text: string | null;
};

export type BackupStep = {
  id: string;
  recipe_id: string;
  position: number;
  text: string;
};

export type BackupTag = {
  id: string;
  name: string;
};

/** Version 2 recipe. No image_uri and no API columns. */
export type BackupRecipe = {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  servings_unknown: boolean;
  servings_origin: BackupOrigin;
  source_url: string | null;
  image_origin: BackupOrigin;
  notes: string | null;
  total_minutes: number | null;
  minutes_origin: BackupOrigin;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  ingredients: BackupIngredient[];
  steps: BackupStep[];
  tags: BackupTag[];
  /**
   * True when the row was YouTube API data and must be stored as a manual recipe.
   * gemini_video and gemini_image exports set this false and keep the recipe body.
   */
  needsRefetch: boolean;
};

/** Version 1 recipe. API fields are accepted only so restore can strip them. */
export type BackupRecipeV1 = {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  servings_unknown: boolean;
  servings_origin: BackupOrigin;
  source_url: string | null;
  image_uri: string | null;
  image_origin: BackupOrigin;
  notes: string | null;
  total_minutes: number | null;
  minutes_origin: BackupOrigin;
  api_source: string | null;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  ingredients: BackupIngredient[];
  steps: BackupStep[];
  tags: BackupTag[];
};

export type BackupFileV2 = {
  format: typeof BACKUP_FORMAT;
  version: 2;
  exportedAt: string;
  recipes: BackupRecipe[];
};

export type BackupFileV1 = {
  format: typeof BACKUP_FORMAT;
  version: 1;
  exportedAt: string;
  recipes: BackupRecipeV1[];
};

export type BackupFile = BackupFileV1 | BackupFileV2;

export type RestoreResult = {
  added: number;
  skipped: number;
  invalid: number;
};

const ROOT_KEYS = ['format', 'version', 'exportedAt', 'recipes'] as const;

const RECIPE_KEYS_V2 = [
  'id',
  'title',
  'description',
  'servings',
  'servings_unknown',
  'servings_origin',
  'source_url',
  'image_origin',
  'notes',
  'total_minutes',
  'minutes_origin',
  'created_at',
  'updated_at',
  'deleted_at',
  'ingredients',
  'steps',
  'tags',
  'needsRefetch',
] as const;

const RECIPE_KEYS_V1 = [
  'id',
  'title',
  'description',
  'servings',
  'servings_unknown',
  'servings_origin',
  'source_url',
  'image_uri',
  'image_origin',
  'notes',
  'total_minutes',
  'minutes_origin',
  'api_source',
  'api_video_id',
  'api_channel_title',
  'api_fetched_at',
  'api_expires_at',
  'created_at',
  'updated_at',
  'deleted_at',
  'ingredients',
  'steps',
  'tags',
] as const;

const INGREDIENT_KEYS = [
  'id',
  'recipe_id',
  'position',
  'name',
  'quantity',
  'unit',
  'note',
  'raw_text',
] as const;

const STEP_KEYS = ['id', 'recipe_id', 'position', 'text'] as const;

const TAG_KEYS = ['id', 'name'] as const;

function fail(): never {
  throw new BackupFormatError();
}

function failLimit(recipeIndex: number | null, kind: string, limit: number): never {
  const where = recipeIndex == null ? '' : `レシピ${recipeIndex + 1}の`;
  throw new BackupFormatError(
    `${where}${kind}が上限（${limit}）を超えています。データは変更していません。`,
  );
}

/** UTF-8 byte length without allocating a second copy of the text. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Reject unexpected nesting before JSON.parse. Strings and escapes are not depth. */
function assertJsonDepth(text: string): void {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > BACKUP_LIMITS.maxDepth) throw new BackupFormatError(TOO_DEEP_MESSAGE);
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) fail();
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const present = Object.keys(value);
  if (present.length !== keys.length) fail();
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail();
  }
}

function isOrigin(value: unknown): value is BackupOrigin {
  return value === null || value === 'api' || value === 'user';
}

function boundedString(value: unknown, recipeIndex: number, kind: string): string {
  if (typeof value !== 'string') fail();
  if (value.length > BACKUP_LIMITS.string) failLimit(recipeIndex, kind, BACKUP_LIMITS.string);
  return value;
}

function nullableString(value: unknown, recipeIndex: number, kind: string): string | null {
  if (value === null) return null;
  return boundedString(value, recipeIndex, kind);
}

function positiveServings(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail();
  if (value <= 0) fail();
  return value;
}

function minutes(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) fail();
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) fail();
  return value;
}

function quantity(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail();
  return value;
}

function wholePosition(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail();
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) fail();
  return value;
}

function timestamp(value: unknown, nullable: boolean, recipeIndex: number | null): string | null {
  if (value === null && nullable) return null;
  if (typeof value !== 'string') fail();
  if (value.length === 0) fail();
  if (value.length > BACKUP_LIMITS.string) {
    failLimit(recipeIndex, '日時の文字数', BACKUP_LIMITS.string);
  }
  if (Number.isNaN(Date.parse(value))) fail();
  return value;
}

function parseIngredient(value: unknown, recipeId: string, recipeIndex: number): BackupIngredient {
  if (!isRecord(value)) fail();
  assertExactKeys(value, INGREDIENT_KEYS);
  const id = boundedString(value.id, recipeIndex, 'IDの文字数');
  const recipe_id = boundedString(value.recipe_id, recipeIndex, 'IDの文字数');
  const position = wholePosition(value.position);
  const name = boundedString(value.name, recipeIndex, '材料名の文字数');
  const amount = quantity(value.quantity);
  const unit = nullableString(value.unit, recipeIndex, '単位の文字数');
  const note = nullableString(value.note, recipeIndex, '材料メモの文字数');
  const raw_text = nullableString(value.raw_text, recipeIndex, '材料メモの文字数');
  if (recipe_id !== recipeId) fail();
  return { id, recipe_id: recipeId, position, name, quantity: amount, unit, note, raw_text };
}

function parseStep(value: unknown, recipeId: string, recipeIndex: number): BackupStep {
  if (!isRecord(value)) fail();
  assertExactKeys(value, STEP_KEYS);
  const id = boundedString(value.id, recipeIndex, 'IDの文字数');
  const position = wholePosition(value.position);
  const text = boundedString(value.text, recipeIndex, '手順の文字数');
  const recipe_id = boundedString(value.recipe_id, recipeIndex, 'IDの文字数');
  if (recipe_id !== recipeId) fail();
  return { id, recipe_id: recipeId, position, text };
}

function parseTag(value: unknown, recipeIndex: number): BackupTag {
  if (!isRecord(value)) fail();
  assertExactKeys(value, TAG_KEYS);
  return {
    id: boundedString(value.id, recipeIndex, 'IDの文字数'),
    name: boundedString(value.name, recipeIndex, 'タグの文字数'),
  };
}

function parseChildren(
  ingredients: unknown,
  steps: unknown,
  tags: unknown,
  recipeId: string,
  recipeIndex: number,
): { ingredients: BackupIngredient[]; steps: BackupStep[]; tags: BackupTag[] } {
  if (!Array.isArray(ingredients)) fail();
  if (ingredients.length > BACKUP_LIMITS.ingredients) {
    failLimit(recipeIndex, '材料の件数', BACKUP_LIMITS.ingredients);
  }
  if (!Array.isArray(steps)) fail();
  if (steps.length > BACKUP_LIMITS.steps) {
    failLimit(recipeIndex, '手順の件数', BACKUP_LIMITS.steps);
  }
  if (!Array.isArray(tags)) fail();
  if (tags.length > BACKUP_LIMITS.tags) {
    failLimit(recipeIndex, 'タグの件数', BACKUP_LIMITS.tags);
  }
  return {
    ingredients: ingredients.map((item) => parseIngredient(item, recipeId, recipeIndex)),
    steps: steps.map((item) => parseStep(item, recipeId, recipeIndex)),
    tags: tags.map((item) => parseTag(item, recipeIndex)),
  };
}

function parseShared(value: Record<string, unknown>, recipeIndex: number): {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  servings_unknown: boolean;
  servings_origin: BackupOrigin;
  source_url: string | null;
  image_origin: BackupOrigin;
  notes: string | null;
  total_minutes: number | null;
  minutes_origin: BackupOrigin;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  ingredients: BackupIngredient[];
  steps: BackupStep[];
  tags: BackupTag[];
} {
  const id = boundedString(value.id, recipeIndex, 'IDの文字数');
  const title = boundedString(value.title, recipeIndex, 'タイトルの文字数');
  const description = nullableString(value.description, recipeIndex, '説明の文字数');
  const servings = positiveServings(value.servings);
  const servings_unknown = value.servings_unknown;
  const servings_origin = value.servings_origin;
  const source_url = nullableString(value.source_url, recipeIndex, '出典URLの文字数');
  const image_origin = value.image_origin;
  const notes = nullableString(value.notes, recipeIndex, 'メモの文字数');
  const total_minutes = minutes(value.total_minutes);
  const minutes_origin = value.minutes_origin;
  const created_at = timestamp(value.created_at, false, recipeIndex);
  const updated_at = timestamp(value.updated_at, false, recipeIndex);
  const deleted_at = timestamp(value.deleted_at, true, recipeIndex);
  if (typeof servings_unknown !== 'boolean') fail();
  if (!isOrigin(servings_origin) || !isOrigin(image_origin) || !isOrigin(minutes_origin)) fail();
  if (created_at == null || updated_at == null) fail();
  const children = parseChildren(value.ingredients, value.steps, value.tags, id, recipeIndex);
  return {
    id,
    title,
    description,
    servings,
    servings_unknown,
    servings_origin,
    source_url,
    image_origin,
    notes,
    total_minutes,
    minutes_origin,
    created_at,
    updated_at,
    deleted_at,
    ...children,
  };
}

function parseRecipeV2(value: unknown, recipeIndex: number): BackupRecipe {
  if (!isRecord(value)) fail();
  assertExactKeys(value, RECIPE_KEYS_V2);
  const shared = parseShared(value, recipeIndex);
  if (typeof value.needsRefetch !== 'boolean') fail();
  return { ...shared, needsRefetch: value.needsRefetch };
}

function parseRecipeV1(value: unknown, recipeIndex: number): BackupRecipeV1 {
  if (!isRecord(value)) fail();
  assertExactKeys(value, RECIPE_KEYS_V1);
  const shared = parseShared(value, recipeIndex);
  return {
    ...shared,
    image_uri: nullableString(value.image_uri, recipeIndex, '画像パスの文字数'),
    api_source: nullableString(value.api_source, recipeIndex, 'API項目の文字数'),
    api_video_id: nullableString(value.api_video_id, recipeIndex, 'API項目の文字数'),
    api_channel_title: nullableString(value.api_channel_title, recipeIndex, 'API項目の文字数'),
    api_fetched_at: nullableString(value.api_fetched_at, recipeIndex, 'API項目の文字数'),
    api_expires_at: nullableString(value.api_expires_at, recipeIndex, 'API項目の文字数'),
  };
}

/**
 * Strict check. A failure throws and the caller must not write.
 * The byte budget, nesting depth, types, and list caps match export and restore.
 */
export function parseBackup(text: string): BackupFile {
  if (utf8ByteLength(text) > BACKUP_LIMITS.maxBytes) {
    throw new BackupFormatError(BACKUP_TOO_LARGE_MESSAGE);
  }
  assertJsonDepth(text);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    fail();
  }
  if (!isRecord(data)) fail();
  assertExactKeys(data, ROOT_KEYS);
  if (data.format !== BACKUP_FORMAT) fail();
  if (data.version !== 1 && data.version !== 2) fail();
  const exportedAt = timestamp(data.exportedAt, false, null);
  if (exportedAt == null) fail();
  if (!Array.isArray(data.recipes)) fail();
  if (data.recipes.length > BACKUP_LIMITS.recipes) {
    failLimit(null, 'レシピの件数', BACKUP_LIMITS.recipes);
  }
  if (data.version === 1) {
    return {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt,
      recipes: data.recipes.map((recipe, index) => parseRecipeV1(recipe, index)),
    };
  }
  return {
    format: BACKUP_FORMAT,
    version: 2,
    exportedAt,
    recipes: data.recipes.map((recipe, index) => parseRecipeV2(recipe, index)),
  };
}

function recipeToJson(recipe: BackupRecipe): BackupRecipe {
  return {
    id: recipe.id,
    title: recipe.title,
    description: recipe.description,
    servings: recipe.servings,
    servings_unknown: recipe.servings_unknown,
    servings_origin: recipe.servings_origin,
    source_url: recipe.source_url,
    image_origin: recipe.image_origin,
    notes: recipe.notes,
    total_minutes: recipe.total_minutes,
    minutes_origin: recipe.minutes_origin,
    created_at: recipe.created_at,
    updated_at: recipe.updated_at,
    deleted_at: recipe.deleted_at,
    ingredients: recipe.ingredients,
    steps: recipe.steps,
    tags: recipe.tags,
    needsRefetch: recipe.needsRefetch,
  };
}

export function serializeBackup(file: BackupFileV2): string {
  return JSON.stringify({
    format: BACKUP_FORMAT,
    version: 2,
    exportedAt: file.exportedAt,
    recipes: file.recipes.map((recipe) => recipeToJson(recipe)),
  });
}

function unique(ids: string[]): boolean {
  return new Set(ids).size === ids.length;
}

/**
 * Type-valid recipe that must not be inserted.
 * Blank identity, a soft-deleted row, or note/raw_text disagreement.
 */
export function isBackupRecipeImportable(recipe: BackupRecipe): boolean {
  if (recipe.id.trim() === '' || recipe.title.trim() === '') return false;
  if (recipe.deleted_at !== null) return false;
  if (!unique(recipe.ingredients.map((item) => item.id))) return false;
  if (!unique(recipe.steps.map((item) => item.id))) return false;
  if (!unique(recipe.tags.map((item) => item.id))) return false;
  for (const ingredient of recipe.ingredients) {
    if (ingredient.id.trim() === '' || ingredient.name.trim() === '') return false;
    if (ingredient.recipe_id !== recipe.id) return false;
    if (ingredient.note !== ingredient.raw_text) return false;
  }
  for (const step of recipe.steps) {
    if (step.id.trim() === '' || step.text.trim() === '') return false;
    if (step.recipe_id !== recipe.id) return false;
  }
  for (const tag of recipe.tags) {
    if (tag.id.trim() === '' || tag.name.trim() === '') return false;
  }
  return true;
}

type Sanitizable = {
  id: string;
  source_url: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  tags: BackupTag[];
  servings: number;
  servings_unknown: boolean;
  servings_origin: BackupOrigin;
  total_minutes: number | null;
  minutes_origin: BackupOrigin;
  image_origin: BackupOrigin;
};

export function hasApiDerivedContent(recipe: {
  api_source: string | null;
  api_video_id: string | null;
  api_channel_title: string | null;
  api_fetched_at: string | null;
  api_expires_at: string | null;
}): boolean {
  // Version 1 sanitization: any non-empty api_source is API-derived, including
  // gemini_video and gemini_image. A relabeled YouTube body must not pass through as user content.
  return [
    recipe.api_source,
    recipe.api_video_id,
    recipe.api_channel_title,
    recipe.api_fetched_at,
    recipe.api_expires_at,
  ].some((value) => value != null && value.trim() !== '');
}

/** Drop API body. Keep user notes, source URL, tags, and user-origin fields only. */
export function sanitizeApiDerivedRecipe(recipe: Sanitizable): BackupRecipe {
  const servingsUser = recipe.servings_origin === 'user';
  const minutesUser = recipe.minutes_origin === 'user';
  const imageUser = recipe.image_origin === 'user';
  return {
    id: recipe.id,
    title: YOUTUBE_BACKUP_TITLE,
    description: null,
    servings: servingsUser ? recipe.servings : 1,
    servings_unknown: servingsUser ? recipe.servings_unknown : true,
    servings_origin: servingsUser ? 'user' : null,
    source_url: recipe.source_url,
    image_origin: imageUser ? 'user' : null,
    notes: recipe.notes,
    total_minutes: minutesUser ? recipe.total_minutes : null,
    minutes_origin: minutesUser ? 'user' : null,
    created_at: recipe.created_at,
    updated_at: recipe.updated_at,
    deleted_at: null,
    ingredients: [],
    steps: [],
    tags: recipe.tags.map((tag) => ({ id: tag.id, name: tag.name })),
    needsRefetch: true,
  };
}

function manualFromV1(recipe: BackupRecipeV1): BackupRecipe {
  return {
    id: recipe.id,
    title: recipe.title,
    description: recipe.description,
    servings: recipe.servings,
    servings_unknown: recipe.servings_unknown,
    servings_origin: recipe.servings_origin,
    source_url: recipe.source_url,
    image_origin: recipe.image_origin,
    notes: recipe.notes,
    total_minutes: recipe.total_minutes,
    minutes_origin: recipe.minutes_origin,
    created_at: recipe.created_at,
    updated_at: recipe.updated_at,
    deleted_at: recipe.deleted_at,
    ingredients: recipe.ingredients,
    steps: recipe.steps,
    tags: recipe.tags,
    needsRefetch: false,
  };
}

/**
 * Shape written to SQLite. Version 1 rows with any non-empty api_source, and
 * version 2 rows with needsRefetch, lose API content here. Version 2 has no
 * api_* fields; a needsRefetch false body is restored as written. Call this
 * inside the restore transaction, before insert.
 */
export function prepareRestoredRecipe(
  version: 1 | 2,
  recipe: BackupRecipe | BackupRecipeV1,
): BackupRecipe {
  if (version === 2) {
    const current = recipe as BackupRecipe;
    // BackupRecipe has no api_* keys. Do not invent a second check here.
    if (!current.needsRefetch) return current;
    return sanitizeApiDerivedRecipe(current);
  }
  const legacy = recipe as BackupRecipeV1;
  if (hasApiDerivedContent(legacy)) return sanitizeApiDerivedRecipe(legacy);
  return manualFromV1(legacy);
}

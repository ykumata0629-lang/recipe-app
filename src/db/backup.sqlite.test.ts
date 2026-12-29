/**
 * @jest-environment node
 */
import type { GeminiImageApiColumns, GeminiVideoApiColumns } from '@/src/shared/youtube/geminiProvenance';
import { buildYoutubeProvenance, provenanceToApiColumns } from '@/src/shared/youtube/provenance';
import {
  BACKUP_LIMITS,
  BACKUP_TOO_LARGE_MESSAGE,
  BackupFormatError,
  YOUTUBE_BACKUP_TITLE,
  parseBackup,
  serializeBackup,
  type BackupFileV1,
  type BackupRecipe,
  type BackupRecipeV1,
} from '@/src/lib/backup';

import { exportBackup, restoreBackup } from './backup';
import { getDb } from './client';
import { createRecipe, getRecipe, softDeleteRecipe } from './recipes';
import { MIGRATIONS } from './schema';
import type { RecipeInput } from './types';

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: jest.fn(),
}));

jest.mock('./client', () => ({
  getDb: jest.fn(),
}));

jest.mock('@/src/lib/id', () => {
  let n = 0;
  return { newId: () => `sqlite-${++n}` };
});

const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
    };
    close(): void;
  };
};

type Adapter = {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: unknown[]): Promise<void>;
  getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  close(): void;
};

function createAdapter(): Adapter {
  const db = new DatabaseSync(':memory:');
  const bind = (params?: unknown[]) => (params == null ? [] : params);
  return {
    async execAsync(sql: string) {
      db.exec(sql);
    },
    async runAsync(sql: string, params?: unknown[]) {
      db.prepare(sql).run(...bind(params));
    },
    async getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...bind(params)) as T[];
    },
    async getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null> {
      const row = db.prepare(sql).get(...bind(params));
      return (row as T) ?? null;
    },
    async withTransactionAsync(task: () => Promise<void>) {
      db.exec('BEGIN');
      try {
        await task();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

const getDbMock = getDb as jest.MockedFunction<typeof getDb>;
const NOW = new Date('2026-11-08T00:00:00.000Z');
const TOKEN = 'extractor-token-do-not-export-9f3a';
const RAW_LINE = '玉ねぎ 1個（生）';
const MANUAL_IMAGE = 'file:///data/user/0/app/cache/curry.jpg';
const API_IMAGE = 'file:///data/user/0/app/cache/api-only.jpg';
const USER_IMAGE = 'file:///data/user/0/app/cache/user-only.jpg';
const EDITED_TITLE = 'Edited API title';
const API_DESCRIPTION = 'api-secret-description';

function youtubeApi(fetchedAt: string) {
  return provenanceToApiColumns(
    buildYoutubeProvenance({
      videoId: 'dQw4w9WgXcQ',
      channelTitle: 'Channel',
      fetchedAt,
    }),
  );
}

async function migrate(db: Adapter): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON;');
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    await db.withTransactionAsync(async () => {
      await db.execAsync(migration.sql);
      await db.execAsync(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

async function wipeRecipes(db: Adapter): Promise<void> {
  await db.execAsync('DELETE FROM recipe_tags');
  await db.execAsync('DELETE FROM ingredients');
  await db.execAsync('DELETE FROM steps');
  await db.execAsync('DELETE FROM recipes');
  await db.execAsync('DELETE FROM tags');
}

let adapter: Adapter;

beforeEach(async () => {
  adapter = createAdapter();
  await migrate(adapter);
  getDbMock.mockReset();
  getDbMock.mockImplementation(async () => adapter as never);
});

afterEach(() => {
  adapter.close();
});

describe('recipe backup round-trip', () => {
  it('round-trips a manual recipe without image paths, tokens, or settings', async () => {
    const manual: RecipeInput = {
      title: '手作りカレー',
      description: '家庭の味',
      servings: 1.5,
      servings_unknown: false,
      servings_origin: 'user',
      total_minutes: 40,
      minutes_origin: 'user',
      image_uri: MANUAL_IMAGE,
      image_origin: 'user',
      notes: '翌日の方が美味しい',
      source_url: 'https://example.com/curry',
      ingredients: [
        { name: '玉ねぎ', quantity: null, unit: null, note: RAW_LINE },
        { name: '塩', quantity: 1, unit: 'g', note: '塩 1g' },
      ],
      steps: [{ text: '炒める' }, { text: '煮込む' }],
      tags: ['カレー', '和食'],
    };
    const manualId = await createRecipe(manual);
    const deletedId = await createRecipe({
      title: '消すレシピ',
      servings: 1,
      notes: '消えるメモ',
      ingredients: [],
      steps: [],
      tags: [],
    });
    await softDeleteRecipe(deletedId);
    await adapter.runAsync(
      `INSERT INTO settings (key, value) VALUES (?, ?), (?, ?)`,
      ['extractor_device_token', TOKEN, 'youtube_data_api_consent', 'granted'],
    );

    const file = await exportBackup(NOW);
    const text = serializeBackup(file);
    expect(parseBackup(text)).toEqual(file);
    expect(file.version).toBe(2);
    expect(file.exportedAt).toBe('2026-11-08T00:00:00.000Z');
    expect(file.recipes.map((recipe) => recipe.id)).not.toContain(deletedId);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('extractor_device_token');
    expect(text).not.toContain('extractor_token');
    expect(text).not.toContain('youtube_data_api_consent');
    expect(text).not.toContain('"settings"');
    expect(text).not.toContain('image_uri');
    expect(text).not.toContain(MANUAL_IMAGE);
    expect(Object.keys(file).sort()).toEqual(['exportedAt', 'format', 'recipes', 'version']);

    const exportedManual = file.recipes.find((recipe) => recipe.id === manualId);
    expect(exportedManual?.needsRefetch).toBe(false);
    expect(exportedManual?.title).toBe('手作りカレー');
    expect(exportedManual?.description).toBe('家庭の味');
    expect(exportedManual?.notes).toBe('翌日の方が美味しい');
    expect(exportedManual?.source_url).toBe('https://example.com/curry');
    expect(exportedManual).not.toHaveProperty('image_uri');
    expect(exportedManual?.servings).toBe(1.5);
    expect(exportedManual?.servings_unknown).toBe(false);
    expect(exportedManual?.servings_origin).toBe('user');
    expect(exportedManual?.total_minutes).toBe(40);
    expect(exportedManual?.minutes_origin).toBe('user');
    expect(exportedManual?.image_origin).toBe('user');
    expect(exportedManual?.deleted_at).toBeNull();
    const onion = exportedManual?.ingredients.find((item) => item.name === '玉ねぎ');
    expect(onion?.note).toBe(RAW_LINE);
    expect(onion?.raw_text).toBe(RAW_LINE);
    expect(exportedManual?.tags.map((tag) => tag.name).sort()).toEqual(['カレー', '和食']);

    await wipeRecipes(adapter);
    const restored = await restoreBackup(text, NOW);
    expect(restored).toEqual({ added: 1, skipped: 0, invalid: 0 });

    const manualRow = await getRecipe(manualId);
    expect(manualRow?.title).toBe('手作りカレー');
    expect(manualRow?.description).toBe('家庭の味');
    expect(manualRow?.notes).toBe('翌日の方が美味しい');
    expect(manualRow?.source_url).toBe('https://example.com/curry');
    expect(manualRow?.image_uri).toBeNull();
    expect(manualRow?.servings).toBe(1.5);
    expect(manualRow?.servings_unknown).toBe(false);
    expect(manualRow?.servings_origin).toBe('user');
    expect(manualRow?.total_minutes).toBe(40);
    expect(manualRow?.minutes_origin).toBe('user');
    expect(manualRow?.image_origin).toBe('user');
    expect(manualRow?.api_source).toBeNull();
    expect(manualRow?.created_at).toBe(exportedManual?.created_at);
    expect(manualRow?.updated_at).toBe(exportedManual?.updated_at);
    expect(manualRow?.ingredients.find((item) => item.name === '玉ねぎ')?.note).toBe(RAW_LINE);
    expect(manualRow?.ingredients.find((item) => item.name === '塩')?.note).toBe('塩 1g');
    expect(manualRow?.steps.map((step) => step.text)).toEqual(['炒める', '煮込む']);
    expect(manualRow?.tags.map((tag) => tag.name).sort()).toEqual(['カレー', '和食']);

    const tokenRow = await adapter.getFirstAsync<{ value: string }>(
      `SELECT value FROM settings WHERE key = ?`,
      ['extractor_device_token'],
    );
    expect(tokenRow?.value).toBe(TOKEN);
    const consentRow = await adapter.getFirstAsync<{ value: string }>(
      `SELECT value FROM settings WHERE key = ?`,
      ['youtube_data_api_consent'],
    );
    expect(consentRow?.value).toBe('granted');
    expect(await getRecipe(deletedId)).toBeNull();
  });

  it('exports unexpired API recipes without API content and keeps only user-origin fields', async () => {
    const freshApi = youtubeApi('2026-11-01T00:00:00.000Z');
    const userId = await createRecipe({
      title: 'API draft',
      description: API_DESCRIPTION,
      servings: 2,
      servings_unknown: false,
      servings_origin: 'api',
      total_minutes: 9,
      minutes_origin: 'api',
      image_uri: API_IMAGE,
      image_origin: 'api',
      notes: 'user note kept',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [{ name: 'API胡椒', quantity: 1, unit: 'g', note: 'API raw line' }],
      steps: [{ text: 'API手順' }],
      tags: ['カレー'],
      api: freshApi,
    });
    await adapter.runAsync(
      `UPDATE recipes
       SET title = ?, servings = 3, servings_unknown = 0, servings_origin = 'user',
           total_minutes = 15, minutes_origin = 'user',
           image_uri = ?, image_origin = 'user'
       WHERE id = ?`,
      [EDITED_TITLE, USER_IMAGE, userId],
    );
    const apiId = await createRecipe({
      title: 'API curry',
      description: API_DESCRIPTION,
      servings: 4,
      servings_unknown: false,
      servings_origin: 'api',
      total_minutes: 25,
      minutes_origin: 'api',
      image_uri: API_IMAGE,
      image_origin: 'api',
      notes: 'api note kept',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [{ name: 'API塩', quantity: 2, unit: 'g', note: 'API salt raw' }],
      steps: [{ text: 'API混ぜる' }],
      tags: [],
      api: freshApi,
    });

    const file = await exportBackup(NOW);
    const text = serializeBackup(file);
    const userExported = file.recipes.find((recipe) => recipe.id === userId);
    const apiExported = file.recipes.find((recipe) => recipe.id === apiId);
    expect(userExported?.needsRefetch).toBe(true);
    expect(userExported?.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(userExported?.description).toBeNull();
    expect(userExported?.ingredients).toEqual([]);
    expect(userExported?.steps).toEqual([]);
    expect(userExported?.notes).toBe('user note kept');
    expect(userExported?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(userExported?.servings).toBe(3);
    expect(userExported?.servings_unknown).toBe(false);
    expect(userExported?.servings_origin).toBe('user');
    expect(userExported?.total_minutes).toBe(15);
    expect(userExported?.minutes_origin).toBe('user');
    expect(userExported?.image_origin).toBe('user');
    expect(userExported).not.toHaveProperty('image_uri');
    expect(userExported?.tags.map((tag) => tag.name)).toEqual(['カレー']);
    expect(apiExported?.needsRefetch).toBe(true);
    expect(apiExported?.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(apiExported?.servings).toBe(1);
    expect(apiExported?.servings_unknown).toBe(true);
    expect(apiExported?.servings_origin).toBeNull();
    expect(apiExported?.total_minutes).toBeNull();
    expect(apiExported?.minutes_origin).toBeNull();
    expect(apiExported?.image_origin).toBeNull();
    expect(apiExported?.notes).toBe('api note kept');
    expect(apiExported?.ingredients).toEqual([]);
    expect(text).not.toContain(EDITED_TITLE);
    expect(text).not.toContain(API_DESCRIPTION);
    expect(text).not.toContain('API胡椒');
    expect(text).not.toContain('API手順');
    expect(text).not.toContain('API混ぜる');
    expect(text).not.toContain('Channel');
    expect(text).not.toContain('"api_source"');
    expect(text).not.toContain('"api_video_id"');
    expect(text).not.toContain('"api_expires_at"');
    expect(text).not.toContain('"api_fetched_at"');
    expect(text).not.toContain('image_uri');
    expect(text).not.toContain(API_IMAGE);
    expect(text).not.toContain(USER_IMAGE);
    expect(text).not.toContain(freshApi.api_expires_at);

    await wipeRecipes(adapter);
    const restored = await restoreBackup(text, NOW);
    expect(restored).toEqual({ added: 2, skipped: 0, invalid: 0 });
    const userRow = await getRecipe(userId);
    expect(userRow?.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(userRow?.api_source).toBeNull();
    expect(userRow?.api_video_id).toBeNull();
    expect(userRow?.api_channel_title).toBeNull();
    expect(userRow?.api_fetched_at).toBeNull();
    expect(userRow?.api_expires_at).toBeNull();
    expect(userRow?.description).toBeNull();
    expect(userRow?.ingredients).toEqual([]);
    expect(userRow?.steps).toEqual([]);
    expect(userRow?.notes).toBe('user note kept');
    expect(userRow?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(userRow?.servings).toBe(3);
    expect(userRow?.servings_origin).toBe('user');
    expect(userRow?.total_minutes).toBe(15);
    expect(userRow?.minutes_origin).toBe('user');
    expect(userRow?.image_uri).toBeNull();
    expect(userRow?.image_origin).toBe('user');
    expect(userRow?.tags.map((tag) => tag.name)).toEqual(['カレー']);
    const apiRow = await getRecipe(apiId);
    expect(apiRow?.servings_origin).toBeNull();
    expect(apiRow?.minutes_origin).toBeNull();
    expect(apiRow?.image_origin).toBeNull();
    expect(apiRow?.image_uri).toBeNull();
    expect(apiRow?.api_expires_at).toBeNull();
  });

  it('exports a gemini_video recipe as user content without API columns', async () => {
    const api: GeminiVideoApiColumns = {
      api_source: 'gemini_video',
      api_video_id: 'dQw4w9WgXcQ',
      api_model_id: 'gemini-test-model',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: null,
    };
    const id = await createRecipe({
      title: '星空シチュー',
      description: '動画の説明',
      servings: 2,
      servings_unknown: true,
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      notes: 'メモ',
      ingredients: [{ name: '架空塩', quantity: null, unit: null, note: '【調味料】少々' }],
      steps: [{ text: '煮込む' }],
      tags: ['シチュー'],
      api,
    });
    const file = await exportBackup(NOW);
    const exported = file.recipes.find((recipe) => recipe.id === id);
    expect(exported?.needsRefetch).toBe(false);
    expect(exported?.title).toBe('星空シチュー');
    expect(exported?.description).toBe('動画の説明');
    expect(exported?.ingredients.map((item) => item.name)).toEqual(['架空塩']);
    expect(exported?.steps.map((step) => step.text)).toEqual(['煮込む']);
    expect(exported?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const text = serializeBackup(file);
    expect(text).toContain('星空シチュー');
    expect(text).toContain('【調味料】少々');
    expect(text).not.toContain('gemini-test-model');
    expect(text).not.toContain('"api_source"');
  });

  it('exports a gemini_image row with a past or null expiry and no youtube metadata', async () => {
    const insert = `INSERT INTO recipes (
        id, title, description, servings, servings_unknown, notes,
        api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    await adapter.runAsync(insert, [
      'mag-null',
      '雑誌グラタン',
      '見開きの説明',
      2,
      0,
      'メモ',
      'gemini_image',
      null,
      'gemini-image-model',
      null,
      null,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
    await adapter.runAsync(insert, [
      'mag-past',
      '雑誌シチュー',
      null,
      3,
      0,
      null,
      'gemini_image',
      null,
      null,
      null,
      '2020-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name, note) VALUES (?, ?, ?, ?, ?)`,
      ['mag-ing', 'mag-null', 0, '牛乳', '大さじ1〜2'],
    );
    const file = await exportBackup(NOW);
    const exported = file.recipes.find((recipe) => recipe.id === 'mag-null');
    const past = file.recipes.find((recipe) => recipe.id === 'mag-past');
    expect(exported?.needsRefetch).toBe(false);
    expect(exported?.title).toBe('雑誌グラタン');
    expect(exported?.description).toBe('見開きの説明');
    expect(exported?.ingredients.map((item) => item.name)).toEqual(['牛乳']);
    expect(past?.needsRefetch).toBe(false);
    expect(past?.title).toBe('雑誌シチュー');
    const text = serializeBackup(file);
    expect(text).toContain('雑誌グラタン');
    expect(text).toContain('大さじ1〜2');
    expect(text).not.toContain('gemini-image-model');
    expect(text).not.toContain('"api_source"');
    expect(text).not.toContain('gemini_image');
  });

  it('exports a created gemini_image recipe as user content without API columns', async () => {
    const api: GeminiImageApiColumns = {
      api_source: 'gemini_image',
      api_video_id: 'imgBatch001',
      api_model_id: 'magazine-reader-model',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: null,
    };
    const id = await createRecipe({
      title: '雑誌ハンバーグ',
      description: '見開き',
      servings: 2,
      servings_unknown: true,
      source_url: null,
      image_uri: null,
      notes: '写真メモ',
      ingredients: [{ name: '合挽き肉', quantity: null, unit: null, note: '200g' }],
      steps: [{ text: '焼く' }],
      tags: ['雑誌'],
      api,
    });
    const reopened = await getRecipe(id);
    expect(reopened?.api_source).toBe('gemini_image');
    expect(reopened?.api_channel_title).toBe('magazine-reader-model');
    expect(reopened?.api_expires_at).toBeNull();
    expect(reopened?.image_uri).toBeNull();
    const file = await exportBackup(NOW);
    const exported = file.recipes.find((recipe) => recipe.id === id);
    expect(exported?.needsRefetch).toBe(false);
    expect(exported?.title).toBe('雑誌ハンバーグ');
    expect(exported?.description).toBe('見開き');
    expect(exported?.ingredients.map((item) => item.note)).toEqual(['200g']);
    expect(exported?.steps.map((step) => step.text)).toEqual(['焼く']);
    const text = serializeBackup(file);
    expect(text).toContain('雑誌ハンバーグ');
    expect(text).toContain('200g');
    expect(text).not.toContain('magazine-reader-model');
    expect(text).not.toContain('imgBatch001');
    expect(text).not.toContain('"api_source"');
    expect(text).not.toContain('gemini_image');
  });

  it('sanitizes version 1 API rows inside restore and does not keep or extend expiry', async () => {
    const keeperId = await createRecipe({
      title: 'keep-me',
      servings: 1,
      notes: 'stay',
      ingredients: [],
      steps: [],
      tags: [],
    });
    const legacyApi: BackupRecipeV1 = {
      id: 'v1-api',
      title: EDITED_TITLE,
      description: API_DESCRIPTION,
      servings: 4,
      servings_unknown: false,
      servings_origin: 'api',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      image_uri: API_IMAGE,
      image_origin: 'api',
      notes: 'v1 note',
      total_minutes: 20,
      minutes_origin: 'api',
      api_source: 'youtube',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: 'Channel',
      api_fetched_at: '2026-11-01T00:00:00.000Z',
      api_expires_at: '2099-01-01T00:00:00.000Z',
      created_at: '2026-11-02T00:00:00.000Z',
      updated_at: '2026-11-03T00:00:00.000Z',
      deleted_at: null,
      ingredients: [
        {
          id: 'v1-ing',
          recipe_id: 'v1-api',
          position: 0,
          name: 'API塩',
          quantity: 1,
          unit: 'g',
          note: 'API salt raw',
          raw_text: 'API salt raw',
        },
      ],
      steps: [{ id: 'v1-step', recipe_id: 'v1-api', position: 0, text: 'API混ぜる' }],
      tags: [{ id: 'v1-tag', name: '動画' }],
    };
    const legacyManual: BackupRecipeV1 = {
      id: 'v1-manual',
      title: '手書き',
      description: '残す説明',
      servings: 2,
      servings_unknown: false,
      servings_origin: 'user',
      source_url: 'https://example.com/manual',
      image_uri: MANUAL_IMAGE,
      image_origin: 'user',
      notes: '手書きメモ',
      total_minutes: 10,
      minutes_origin: 'user',
      api_source: null,
      api_video_id: null,
      api_channel_title: null,
      api_fetched_at: null,
      api_expires_at: null,
      created_at: '2026-11-02T00:00:00.000Z',
      updated_at: '2026-11-03T00:00:00.000Z',
      deleted_at: null,
      ingredients: [
        {
          id: 'v1-manual-ing',
          recipe_id: 'v1-manual',
          position: 0,
          name: '玉ねぎ',
          quantity: null,
          unit: null,
          note: RAW_LINE,
          raw_text: RAW_LINE,
        },
      ],
      steps: [{ id: 'v1-manual-step', recipe_id: 'v1-manual', position: 0, text: '切る' }],
      tags: [{ id: 'v1-manual-tag', name: '和食' }],
    };
    const payload: BackupFileV1 = {
      format: 'recipe-app-backup',
      version: 1,
      exportedAt: NOW.toISOString(),
      recipes: [legacyApi, legacyManual],
    };
    const result = await restoreBackup(JSON.stringify(payload), NOW);
    expect(result).toEqual({ added: 2, skipped: 0, invalid: 0 });

    const apiRow = await adapter.getFirstAsync<{
      title: string;
      description: string | null;
      notes: string;
      source_url: string;
      image_uri: string | null;
      image_origin: string | null;
      servings: number;
      servings_origin: string | null;
      total_minutes: number | null;
      minutes_origin: string | null;
      api_source: string | null;
      api_video_id: string | null;
      api_channel_title: string | null;
      api_fetched_at: string | null;
      api_expires_at: string | null;
    }>(`SELECT * FROM recipes WHERE id = ?`, ['v1-api']);
    expect(apiRow?.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(apiRow?.description).toBeNull();
    expect(apiRow?.notes).toBe('v1 note');
    expect(apiRow?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(apiRow?.image_uri).toBeNull();
    expect(apiRow?.image_origin).toBeNull();
    expect(apiRow?.servings_origin).toBeNull();
    expect(apiRow?.minutes_origin).toBeNull();
    expect(apiRow?.total_minutes).toBeNull();
    expect(apiRow?.api_source).toBeNull();
    expect(apiRow?.api_video_id).toBeNull();
    expect(apiRow?.api_channel_title).toBeNull();
    expect(apiRow?.api_fetched_at).toBeNull();
    expect(apiRow?.api_expires_at).toBeNull();
    const apiIngredients = await adapter.getFirstAsync<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?`,
      ['v1-api'],
    );
    expect(Number(apiIngredients?.n)).toBe(0);

    const manualRow = await getRecipe('v1-manual');
    expect(manualRow?.title).toBe('手書き');
    expect(manualRow?.description).toBe('残す説明');
    expect(manualRow?.notes).toBe('手書きメモ');
    expect(manualRow?.image_uri).toBeNull();
    expect(manualRow?.image_origin).toBe('user');
    expect(manualRow?.ingredients[0]?.note).toBe(RAW_LINE);
    expect(manualRow?.steps.map((step) => step.text)).toEqual(['切る']);
    expect(manualRow?.api_source).toBeNull();
    expect((await getRecipe(keeperId))?.title).toBe('keep-me');
    expect((await getRecipe(keeperId))?.notes).toBe('stay');
  });

  it('rejects a malformed file without writing or purging', async () => {
    const expiredApi = youtubeApi('2020-01-01T00:00:00.000Z');
    const expiredId = await createRecipe({
      title: 'Old API',
      servings: 2,
      servings_origin: 'api',
      notes: 'legacy notes',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [{ name: '塩', quantity: 1, unit: 'g' }],
      steps: [{ text: '混ぜる' }],
      tags: [],
      api: expiredApi,
    });
    await createRecipe({
      title: 'keep-me',
      servings: 1,
      notes: 'stay',
      ingredients: [],
      steps: [],
      tags: [],
    });
    const before = await adapter.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM recipes`);

    const badFiles = [
      '{',
      'null',
      JSON.stringify({ format: 'other', version: 1, exportedAt: NOW.toISOString(), recipes: [] }),
      JSON.stringify({
        format: 'recipe-app-backup',
        version: 99,
        exportedAt: NOW.toISOString(),
        recipes: [],
      }),
      JSON.stringify({
        format: 'recipe-app-backup',
        version: 1,
        exportedAt: NOW.toISOString(),
        recipes: [],
        settings: { extractor_token: TOKEN },
      }),
      JSON.stringify({
        format: 'recipe-app-backup',
        version: 2,
        exportedAt: NOW.toISOString(),
        recipes: [],
        settings: { extractor_token: TOKEN },
      }),
      JSON.stringify({
        format: 'recipe-app-backup',
        version: 1,
        exportedAt: NOW.toISOString(),
        recipes: [{ id: 'should-not-land', title: 1 }],
      }),
    ];
    for (const text of badFiles) {
      await expect(restoreBackup(text, NOW)).rejects.toBeInstanceOf(BackupFormatError);
    }

    const after = await adapter.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM recipes`);
    expect(Number(after?.n)).toBe(Number(before?.n));
    const expired = await adapter.getFirstAsync<{
      api_source: string | null;
      api_expires_at: string | null;
      title: string;
      notes: string;
    }>(`SELECT api_source, api_expires_at, title, notes FROM recipes WHERE id = ?`, [expiredId]);
    expect(expired?.api_source).toBe('youtube');
    expect(expired?.api_expires_at).toBe(expiredApi.api_expires_at);
    expect(expired?.title).toBe('Old API');
    expect(expired?.notes).toBe('legacy notes');
    const landed = await adapter.getFirstAsync<{ id: string }>(
      `SELECT id FROM recipes WHERE id = ?`,
      ['should-not-land'],
    );
    expect(landed).toBeNull();
  });

  it('skips recipes whose id already exists and does not overwrite them', async () => {
    const id = await createRecipe({
      title: 'original',
      servings: 2,
      notes: 'original note',
      source_url: 'https://example.com/original',
      ingredients: [{ name: '塩', quantity: 1, unit: 'g', note: RAW_LINE }],
      steps: [{ text: '混ぜる' }],
      tags: ['和食'],
    });
    const file = await exportBackup(NOW);
    await adapter.runAsync(`UPDATE recipes SET title = ? WHERE id = ?`, ['kept-title', id]);

    const result = await restoreBackup(serializeBackup(file), NOW);
    expect(result).toEqual({ added: 0, skipped: 1, invalid: 0 });
    const row = await adapter.getFirstAsync<{ title: string; notes: string }>(
      `SELECT title, notes FROM recipes WHERE id = ?`,
      [id],
    );
    expect(row?.title).toBe('kept-title');
    expect(row?.notes).toBe('original note');
  });

  it('restores a soft-deleted recipe from an older backup without touching the others', async () => {
    const deletedId = await createRecipe({
      title: '戻すカレー',
      description: '昔の説明',
      servings: 2,
      notes: '昔のメモ',
      source_url: 'https://example.com/curry',
      image_uri: 'file:///old.jpg',
      image_origin: 'user',
      ingredients: [
        { name: '玉ねぎ', quantity: 1, unit: '個', note: '薄切り' },
        { name: '肉', quantity: 200, unit: 'g', note: null },
      ],
      steps: [{ text: '炒める' }, { text: '煮込む' }],
      tags: ['カレー'],
    });
    const liveId = await createRecipe({
      title: '残すレシピ',
      servings: 1,
      notes: '残すメモ',
      ingredients: [{ name: '塩', quantity: 1, unit: 'g' }],
      steps: [{ text: 'ふる' }],
      tags: ['和食'],
    });
    const file = await exportBackup(NOW);
    await softDeleteRecipe(deletedId);
    await adapter.runAsync(`UPDATE recipes SET title = ?, image_uri = ? WHERE id = ?`, [
      '消したあと',
      MANUAL_IMAGE,
      deletedId,
    ]);
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name, quantity, unit, note) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['extra-while-deleted', deletedId, 9, '消える材料', 3, 'g', null],
    );
    await adapter.runAsync(`UPDATE recipes SET title = ?, notes = ? WHERE id = ?`, [
      '手で直した',
      '新しいメモ',
      liveId,
    ]);
    const outsiderId = await createRecipe({
      title: 'バックアップに無い',
      servings: 3,
      notes: '残る',
      ingredients: [{ name: '水', quantity: 100, unit: 'ml' }],
      steps: [{ text: '注ぐ' }],
      tags: [],
    });
    const deletedOutsiderId = await createRecipe({
      title: '無い削除済み',
      servings: 1,
      notes: '消えたまま',
      ingredients: [{ name: '胡椒', quantity: null, unit: null, note: '少々' }],
      steps: [{ text: '振る' }],
      tags: [],
    });
    await softDeleteRecipe(deletedOutsiderId);

    const result = await restoreBackup(serializeBackup(file), NOW);
    expect(result).toEqual({ added: 1, skipped: 1, invalid: 0 });

    const restored = await getRecipe(deletedId);
    expect(restored?.title).toBe('戻すカレー');
    expect(restored?.description).toBe('昔の説明');
    expect(restored?.notes).toBe('昔のメモ');
    expect(restored?.source_url).toBe('https://example.com/curry');
    expect(restored?.image_uri).toBe(MANUAL_IMAGE);
    expect(restored?.deleted_at).toBeNull();
    expect(restored?.ingredients.map((item) => [item.name, item.quantity, item.unit, item.note])).toEqual([
      ['玉ねぎ', 1, '個', '薄切り'],
      ['肉', 200, 'g', null],
    ]);
    expect(restored?.steps.map((step) => step.text)).toEqual(['炒める', '煮込む']);
    expect(restored?.tags.map((tag) => tag.name)).toEqual(['カレー']);
    expect(
      await adapter.getFirstAsync<{ id: string }>(`SELECT id FROM ingredients WHERE id = ?`, [
        'extra-while-deleted',
      ]),
    ).toBeNull();

    const live = await getRecipe(liveId);
    expect(live?.title).toBe('手で直した');
    expect(live?.notes).toBe('新しいメモ');
    expect(live?.ingredients.map((item) => item.name)).toEqual(['塩']);

    const outsider = await getRecipe(outsiderId);
    expect(outsider?.title).toBe('バックアップに無い');
    expect(outsider?.ingredients.map((item) => item.name)).toEqual(['水']);
    const stillDeleted = await adapter.getFirstAsync<{ title: string; deleted_at: string | null }>(
      `SELECT title, deleted_at FROM recipes WHERE id = ?`,
      [deletedOutsiderId],
    );
    expect(stillDeleted?.title).toBe('無い削除済み');
    expect(stillDeleted?.deleted_at).not.toBeNull();
    expect(await getRecipe(deletedOutsiderId)).toBeNull();
  });

  it('restores a deleted YouTube row as the backup shell and does not invent a body', async () => {
    const id = await createRecipe({
      title: 'APIの本文',
      servings: 2,
      notes: '残すメモ',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      image_uri: USER_IMAGE,
      image_origin: 'user',
      ingredients: [{ name: '秘密の塩', quantity: 9, unit: 'g' }],
      steps: [{ text: '秘密の手順' }],
      tags: ['動画'],
      api: youtubeApi('2026-11-01T00:00:00.000Z'),
    });
    const file = await exportBackup(NOW);
    expect(file.recipes.find((recipe) => recipe.id === id)?.ingredients).toEqual([]);
    await softDeleteRecipe(id);
    const result = await restoreBackup(serializeBackup(file), NOW);
    expect(result).toEqual({ added: 1, skipped: 0, invalid: 0 });
    const row = await getRecipe(id);
    expect(row?.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(row?.notes).toBe('残すメモ');
    expect(row?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    // The stored image was API-derived (image_origin 'api'), so deleting the
    // YouTube row already cleared it. Restore does not bring an image back.
    expect(row?.image_uri).toBeNull();
    expect(row?.ingredients).toEqual([]);
    expect(row?.steps).toEqual([]);
    expect(row?.api_source).toBeNull();
    expect(JSON.stringify(row)).not.toContain('秘密の塩');
    expect(JSON.stringify(row)).not.toContain('秘密の手順');
  });

  it('rolls back a restore of a deleted recipe when a later child insert fails', async () => {
    const deletedId = await createRecipe({
      title: '戻す前',
      servings: 2,
      notes: '元メモ',
      ingredients: [{ name: '玉ねぎ', quantity: 1, unit: '個', note: '薄切り' }],
      steps: [{ text: '切る' }],
      tags: ['和食'],
    });
    const file = await exportBackup(NOW);
    await softDeleteRecipe(deletedId);
    await adapter.runAsync(`UPDATE recipes SET title = ? WHERE id = ?`, ['消したまま', deletedId]);
    const keeperId = await createRecipe({
      title: 'keeper',
      servings: 1,
      notes: 'unchanged',
      ingredients: [],
      steps: [],
      tags: [],
    });
    const beforeChild = await adapter.getFirstAsync<{ name: string }>(
      `SELECT name FROM ingredients WHERE recipe_id = ?`,
      [deletedId],
    );
    expect(beforeChild?.name).toBe('玉ねぎ');

    getDbMock.mockImplementation(async () => ({
      execAsync: (sql: string) => adapter.execAsync(sql),
      runAsync: async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO ingredients')) throw new Error('mid-way');
        return adapter.runAsync(sql, params);
      },
      getAllAsync: adapter.getAllAsync.bind(adapter),
      getFirstAsync: adapter.getFirstAsync.bind(adapter),
      withTransactionAsync: adapter.withTransactionAsync.bind(adapter),
      close: () => adapter.close(),
    }));

    await expect(restoreBackup(serializeBackup(file), NOW)).rejects.toThrow('mid-way');
    const deleted = await adapter.getFirstAsync<{ title: string; deleted_at: string | null }>(
      `SELECT title, deleted_at FROM recipes WHERE id = ?`,
      [deletedId],
    );
    expect(deleted?.title).toBe('消したまま');
    expect(deleted?.deleted_at).not.toBeNull();
    expect(
      await adapter.getFirstAsync<{ name: string }>(`SELECT name FROM ingredients WHERE recipe_id = ?`, [
        deletedId,
      ]),
    ).toEqual({ name: '玉ねぎ' });
    const keeper = await adapter.getFirstAsync<{ title: string; notes: string }>(
      `SELECT title, notes FROM recipes WHERE id = ?`,
      [keeperId],
    );
    expect(keeper).toEqual({ title: 'keeper', notes: 'unchanged' });
  });

  it('skips a repeated id in the file and counts a blank title as invalid', async () => {
    const id = await createRecipe({
      title: 'original',
      servings: 2,
      notes: 'original note',
      ingredients: [{ name: '玉ねぎ', quantity: null, note: RAW_LINE }],
      steps: [{ text: '切る' }],
      tags: ['和食'],
    });
    const file = await exportBackup(NOW);
    const good = file.recipes.find((recipe) => recipe.id === id);
    expect(good).toBeTruthy();
    await wipeRecipes(adapter);

    const duplicated = {
      ...file,
      recipes: [good as BackupRecipe, { ...(good as BackupRecipe) }],
    };
    const duplicateResult = await restoreBackup(JSON.stringify(duplicated), NOW);
    expect(duplicateResult).toEqual({ added: 1, skipped: 1, invalid: 0 });

    await wipeRecipes(adapter);
    const blank: BackupRecipe = {
      ...(good as BackupRecipe),
      id: 'blank-title',
      title: '',
      ingredients: [],
      steps: [],
      tags: [],
    };
    const mixed = { ...file, recipes: [good as BackupRecipe, blank] };
    const mixedResult = await restoreBackup(JSON.stringify(mixed), NOW);
    expect(mixedResult).toEqual({ added: 1, skipped: 0, invalid: 1 });
    expect(
      await adapter.getFirstAsync<{ id: string }>(`SELECT id FROM recipes WHERE id = ?`, [
        'blank-title',
      ]),
    ).toBeNull();
    expect(
      await adapter.getFirstAsync<{ title: string }>(`SELECT title FROM recipes WHERE id = ?`, [
        id,
      ]),
    ).toEqual({ title: 'original' });
  });

  it('rolls back a node:sqlite transaction when a later insert fails', async () => {
    const firstId = await createRecipe({
      title: 'first-new',
      servings: 1,
      notes: 'one',
      ingredients: [{ name: '塩', quantity: 1, unit: 'g' }],
      steps: [{ text: '混ぜる' }],
      tags: ['和食'],
    });
    const secondId = await createRecipe({
      title: 'second-new',
      servings: 2,
      notes: 'two',
      ingredients: [],
      steps: [],
      tags: [],
    });
    const file = await exportBackup(NOW);
    await wipeRecipes(adapter);
    const keeperId = await createRecipe({
      title: 'keeper',
      servings: 1,
      notes: 'unchanged',
      ingredients: [],
      steps: [],
      tags: [],
    });
    await adapter.runAsync(
      `INSERT INTO settings (key, value) VALUES (?, ?)`,
      ['extractor_device_token', TOKEN],
    );
    const before = await adapter.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM recipes`);

    let recipeInserts = 0;
    getDbMock.mockImplementation(async () => ({
      execAsync: (sql: string) => adapter.execAsync(sql),
      runAsync: async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO recipes')) {
          recipeInserts += 1;
          if (recipeInserts >= 2) throw new Error('mid-way');
        }
        return adapter.runAsync(sql, params);
      },
      getAllAsync: adapter.getAllAsync.bind(adapter),
      getFirstAsync: adapter.getFirstAsync.bind(adapter),
      withTransactionAsync: adapter.withTransactionAsync.bind(adapter),
      close: () => adapter.close(),
    }));

    await expect(restoreBackup(serializeBackup(file), NOW)).rejects.toThrow('mid-way');

    const after = await adapter.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM recipes`);
    expect(Number(after?.n)).toBe(Number(before?.n));
    const keeper = await adapter.getFirstAsync<{ title: string; notes: string }>(
      `SELECT title, notes FROM recipes WHERE id = ?`,
      [keeperId],
    );
    expect(keeper).toEqual({ title: 'keeper', notes: 'unchanged' });
    expect(
      await adapter.getFirstAsync<{ id: string }>(`SELECT id FROM recipes WHERE id = ?`, [firstId]),
    ).toBeNull();
    expect(
      await adapter.getFirstAsync<{ id: string }>(`SELECT id FROM recipes WHERE id = ?`, [
        secondId,
      ]),
    ).toBeNull();
    const tokenRow = await adapter.getFirstAsync<{ value: string }>(
      `SELECT value FROM settings WHERE key = ?`,
      ['extractor_device_token'],
    );
    expect(tokenRow?.value).toBe(TOKEN);
    expect(recipeInserts).toBe(2);
  });

  it('exports and restores a manual recipe with a long step and note unchanged', async () => {
    const stepText = 'S'.repeat(9000);
    const notes = 'N'.repeat(20001);
    const id = await createRecipe({
      title: '長いレシピ',
      servings: 2,
      notes,
      ingredients: [],
      steps: [{ text: stepText }],
      tags: [],
    });
    const file = await exportBackup(NOW);
    const exported = file.recipes.find((recipe) => recipe.id === id);
    expect(exported?.steps.map((step) => step.text)).toEqual([stepText]);
    expect(exported?.notes).toBe(notes);
    expect(exported?.title).toBe('長いレシピ');

    await wipeRecipes(adapter);
    const restored = await restoreBackup(serializeBackup(file), NOW);
    expect(restored).toEqual({ added: 1, skipped: 0, invalid: 0 });
    const row = await getRecipe(id);
    expect(row?.title).toBe('長いレシピ');
    expect(row?.notes).toBe(notes);
    expect(row?.steps.map((step) => step.text)).toEqual([stepText]);
    expect(row?.servings).toBe(2);
  });

  it('rejects a backup over 20 MiB on export and restore and leaves the database unchanged', async () => {
    const marker = 'OVERSIZE-MARKER-9f3a';
    const notes = marker + 'x'.repeat(BACKUP_LIMITS.maxBytes);
    const id = await createRecipe({
      title: '巨大',
      servings: 1,
      notes,
      ingredients: [],
      steps: [],
      tags: [],
    });
    const stored = async () =>
      adapter.getFirstAsync<{ n: number; title: string; head: string }>(
        `SELECT length(notes) AS n, title AS title, substr(notes, 1, ?) AS head
         FROM recipes WHERE id = ?`,
        [marker.length, id],
      );
    const before = await stored();
    expect(before).toEqual({ n: notes.length, title: '巨大', head: marker });

    await expect(exportBackup(NOW)).rejects.toBeInstanceOf(BackupFormatError);
    try {
      await exportBackup(NOW);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe(BACKUP_TOO_LARGE_MESSAGE);
      expect(message).not.toContain(marker);
    }
    expect(await stored()).toEqual(before);

    const huge = marker + 'y'.repeat(BACKUP_LIMITS.maxBytes);
    await expect(restoreBackup(huge, NOW)).rejects.toBeInstanceOf(BackupFormatError);
    try {
      await restoreBackup(huge, NOW);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe(BACKUP_TOO_LARGE_MESSAGE);
      expect(message).not.toContain(marker);
    }
    expect(await stored()).toEqual(before);
  }, 30000);
});

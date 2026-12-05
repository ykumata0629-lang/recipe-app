/**
 * @jest-environment node
 */
import { buildYoutubeProvenance, provenanceToApiColumns } from '@/src/shared/youtube/provenance';
import { EXPIRED_YOUTUBE_TITLE } from '@/src/shared/youtube/constants';
import type { GeminiImageApiColumns, GeminiVideoApiColumns } from '@/src/shared/youtube/geminiProvenance';

import { getDb } from './client';
import {
  clearYoutubeDerivedData,
  createRecipe,
  getRecipe,
  purgeExpiredYoutubeData,
  softDeleteRecipe,
  updateRecipe,
} from './recipes';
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
  return { newId: () => `gem-${++n}` };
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

function imageApi(overrides: Partial<GeminiImageApiColumns> = {}): GeminiImageApiColumns {
  return {
    api_source: 'gemini_image',
    api_video_id: 'imgBatch001',
    api_model_id: 'magazine-model-id',
    api_fetched_at: '2026-01-01T00:00:00.000Z',
    api_expires_at: null,
    ...overrides,
  };
}

function geminiApi(overrides: Partial<GeminiVideoApiColumns> = {}): GeminiVideoApiColumns {
  return {
    api_source: 'gemini_video',
    api_video_id: 'dQw4w9WgXcQ',
    api_model_id: 'gemini-2.0-flash',
    api_fetched_at: '2026-01-01T00:00:00.000Z',
    api_expires_at: null,
    ...overrides,
  };
}

function baseInput(overrides: Partial<RecipeInput> = {}): RecipeInput {
  return {
    title: 'Gemini soup',
    description: 'from video',
    servings: 2,
    ingredients: [{ name: '塩', quantity: 1, unit: 'g' }],
    steps: [{ text: '混ぜる' }],
    tags: [],
    notes: 'keep me',
    source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ...overrides,
  };
}

let adapter: Adapter;

beforeEach(() => {
  adapter = createAdapter();
  getDbMock.mockReset();
  getDbMock.mockImplementation(async () => adapter as never);
});

afterEach(() => {
  adapter.close();
});

describe('sqlite gemini_video recipes', () => {
  it('keeps a gemini_video row across purge and stores the model id', async () => {
    await migrate(adapter);
    const id = await createRecipe(baseInput({ api: geminiApi() }));
    const created = await getRecipe(id);
    expect(created?.api_source).toBe('gemini_video');
    expect(created?.api_channel_title).toBe('gemini-2.0-flash');
    expect(created?.api_expires_at).toBeNull();
    expect(created?.ingredients).toHaveLength(1);

    const cleared = await purgeExpiredYoutubeData(new Date('2030-01-01T00:00:00.000Z'));
    expect(cleared).toBe(0);
    const after = await getRecipe(id);
    expect(after?.api_source).toBe('gemini_video');
    expect(after?.api_video_id).toBe('dQw4w9WgXcQ');
    expect(after?.api_channel_title).toBe('gemini-2.0-flash');
    expect(after?.title).toBe('Gemini soup');
    expect(after?.ingredients).toHaveLength(1);
    expect(after?.steps).toHaveLength(1);

    await updateRecipe(id, baseInput({ title: 'Renamed', api: undefined }));
    const kept = await getRecipe(id);
    expect(kept?.title).toBe('Renamed');
    expect(kept?.api_source).toBe('gemini_video');
    expect(kept?.api_channel_title).toBe('gemini-2.0-flash');
    expect(kept?.api_expires_at).toBeNull();
  });

  it('still purges an expired youtube row', async () => {
    await migrate(adapter);
    const api = provenanceToApiColumns(
      buildYoutubeProvenance({
        videoId: 'dQw4w9WgXcQ',
        channelTitle: 'Channel',
        fetchedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const id = await createRecipe(
      baseInput({
        title: 'YT curry',
        servings_origin: 'api',
        api,
      }),
    );
    const cleared = await purgeExpiredYoutubeData(new Date('2026-06-01T00:00:00.000Z'));
    expect(cleared).toBe(1);
    const row = await getRecipe(id);
    expect(row?.title).toBe(EXPIRED_YOUTUBE_TITLE);
    expect(row?.api_source).toBeNull();
    expect(row?.notes).toBe('keep me');
    expect(row?.ingredients).toHaveLength(0);
  });

  it('rejects switching a youtube row to gemini_video and the reverse', async () => {
    await migrate(adapter);
    const youtube = provenanceToApiColumns(
      buildYoutubeProvenance({
        videoId: 'dQw4w9WgXcQ',
        channelTitle: 'Channel',
        fetchedAt: new Date().toISOString(),
      }),
    );
    const youtubeId = await createRecipe(baseInput({ title: 'YT', api: youtube }));
    await expect(
      updateRecipe(youtubeId, baseInput({ title: 'switched', api: geminiApi() })),
    ).rejects.toThrow(/切り替えできません/);
    const youtubeRow = await getRecipe(youtubeId);
    expect(youtubeRow?.title).toBe('YT');
    expect(youtubeRow?.api_source).toBe('youtube');
    expect(youtubeRow?.api_channel_title).toBe('Channel');

    const geminiId = await createRecipe(baseInput({ title: 'Gem', api: geminiApi() }));
    await expect(
      updateRecipe(geminiId, baseInput({ title: 'switched', api: youtube })),
    ).rejects.toThrow(/切り替えできません/);
    const geminiRow = await getRecipe(geminiId);
    expect(geminiRow?.title).toBe('Gem');
    expect(geminiRow?.api_source).toBe('gemini_video');
    expect(geminiRow?.api_channel_title).toBe('gemini-2.0-flash');
  });

  it('soft-deletes a gemini_video row without clearing title or ingredients', async () => {
    await migrate(adapter);
    const id = await createRecipe(baseInput({ api: geminiApi() }));
    await softDeleteRecipe(id);
    expect(await getRecipe(id)).toBeNull();
    const raw = await adapter.getFirstAsync<{
      title: string;
      deleted_at: string | null;
      api_source: string | null;
    }>('SELECT title, deleted_at, api_source FROM recipes WHERE id = ?', [id]);
    expect(raw?.deleted_at).toBeTruthy();
    expect(raw?.title).toBe('Gemini soup');
    expect(raw?.api_source).toBe('gemini_video');
    const ingredients = await adapter.getFirstAsync<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?',
      [id],
    );
    expect(Number(ingredients?.n)).toBe(1);
  });

  it('rejects create with invalid gemini provenance', async () => {
    await migrate(adapter);
    await expect(
      createRecipe(
        baseInput({
          api: geminiApi({ api_video_id: 'short' }),
        }),
      ),
    ).rejects.toThrow(/来歴/);
    const count = await adapter.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM recipes');
    expect(count?.n).toBe(0);
  });

  it('rejects create of a gemini_image payload', async () => {
    await migrate(adapter);
    await expect(
      createRecipe(baseInput({ api: { api_source: 'gemini_image' } as never })),
    ).rejects.toThrow(/来歴/);
  });

  it('does not purge a gemini_image row with a null or past expiry and no youtube metadata', async () => {
    await migrate(adapter);
    const insert = `INSERT INTO recipes (
        id, title, description, servings, servings_unknown, servings_origin,
        source_url, notes, api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    await adapter.runAsync(insert, [
      'img-null',
      '雑誌の肉じゃが',
      '見開き',
      2,
      0,
      'user',
      null,
      '切り抜きメモ',
      'gemini_image',
      null,
      null,
      null,
      null,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
    await adapter.runAsync(insert, [
      'img-past',
      '雑誌のカレー',
      null,
      4,
      0,
      'user',
      null,
      '過去の期限',
      'gemini_image',
      null,
      null,
      null,
      '2020-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name, quantity, unit, note) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['img-ing', 'img-null', 0, '牛肉', null, null, '大さじ1'],
    );
    const cleared = await purgeExpiredYoutubeData(new Date('2030-01-01T00:00:00.000Z'));
    expect(cleared).toBe(0);
    const kept = await getRecipe('img-null');
    expect(kept?.title).toBe('雑誌の肉じゃが');
    expect(kept?.api_source).toBe('gemini_image');
    expect(kept?.ingredients.map((item) => item.name)).toEqual(['牛肉']);
    expect(kept?.notes).toBe('切り抜きメモ');
    const past = await getRecipe('img-past');
    expect(past?.title).toBe('雑誌のカレー');
    expect(past?.api_source).toBe('gemini_image');
    expect(past?.api_expires_at).toBe('2020-01-01T00:00:00.000Z');
  });

  it('clears a gemini_image row when the user explicitly clears derived data', async () => {
    await migrate(adapter);
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, notes, api_source, api_video_id, api_channel_title,
        api_fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'img-clear',
        '雑誌の肉じゃが',
        2,
        0,
        '残すメモ',
        'gemini_image',
        'page-1',
        'gemini-4-hydrogen',
        '2026-04-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      ],
    );
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name) VALUES (?, ?, ?, ?)`,
      ['img-clear-ing', 'img-clear', 0, '牛肉'],
    );
    await clearYoutubeDerivedData('img-clear');
    const row = await adapter.getFirstAsync<{
      title: string;
      notes: string;
      api_source: string | null;
      api_video_id: string | null;
      api_channel_title: string | null;
    }>('SELECT title, notes, api_source, api_video_id, api_channel_title FROM recipes WHERE id = ?', ['img-clear']);
    expect(row?.title).toBe('雑誌の肉じゃが');
    expect(row?.notes).toBe('残すメモ');
    expect(row?.api_source).toBeNull();
    expect(row?.api_video_id).toBeNull();
    expect(row?.api_channel_title).toBeNull();
    const ingredients = await adapter.getFirstAsync<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?',
      ['img-clear'],
    );
    expect(Number(ingredients?.n)).toBe(1);
  });

  it('updates a gemini_image row when api is omitted and keeps provenance', async () => {
    await migrate(adapter);
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, notes, api_source, api_video_id, api_channel_title,
        api_fetched_at, api_expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'img-edit',
        '雑誌の肉じゃが',
        2,
        0,
        '残すメモ',
        'gemini_image',
        'page-1',
        'gemini-4-hydrogen',
        '2026-04-01T00:00:00.000Z',
        null,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      ],
    );
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name) VALUES (?, ?, ?, ?)`,
      ['img-edit-ing', 'img-edit', 0, '牛肉'],
    );
    await updateRecipe(
      'img-edit',
      baseInput({
        title: '新しいタイトル',
        api: undefined,
        ingredients: [{ name: '豚肉', quantity: 1, unit: 'g' }],
      }),
    );
    const kept = await getRecipe('img-edit');
    expect(kept?.title).toBe('新しいタイトル');
    expect(kept?.api_source).toBe('gemini_image');
    expect(kept?.api_video_id).toBe('page-1');
    expect(kept?.api_channel_title).toBe('gemini-4-hydrogen');
    expect(kept?.api_fetched_at).toBe('2026-04-01T00:00:00.000Z');
    expect(kept?.ingredients.map((item) => item.name)).toEqual(['豚肉']);
    await expect(
      updateRecipe('img-edit', baseInput({ title: '拒否', api: { api_source: 'gemini_image' } as never })),
    ).rejects.toThrow(/来歴/);
    const still = await getRecipe('img-edit');
    expect(still?.title).toBe('新しいタイトル');
    expect(still?.api_source).toBe('gemini_image');
  });

  it('creates, reopens, updates, and does not purge a valid gemini_image recipe', async () => {
    await migrate(adapter);
    const id = await createRecipe(
      baseInput({
        title: '雑誌スープ',
        source_url: null,
        image_uri: null,
        image_origin: 'user',
        api: imageApi(),
        ingredients: [{ name: '塩', quantity: null, unit: null, note: '少々' }],
      }),
    );
    const created = await getRecipe(id);
    expect(created?.api_source).toBe('gemini_image');
    expect(created?.api_video_id).toBe('imgBatch001');
    expect(created?.api_channel_title).toBe('magazine-model-id');
    expect(created?.api_fetched_at).toBe('2026-01-01T00:00:00.000Z');
    expect(created?.api_expires_at).toBeNull();
    expect(created?.image_uri).toBeNull();
    expect(created?.image_origin).toBeNull();
    expect(created?.source_url).toBeNull();
    expect(created?.ingredients.map((item) => item.name)).toEqual(['塩']);

    await updateRecipe(
      id,
      baseInput({
        title: '雑誌スープ改',
        source_url: null,
        api: imageApi({
          api_model_id: 'magazine-model-b',
          api_fetched_at: '2026-02-01T00:00:00.000Z',
        }),
        ingredients: [{ name: '胡椒', quantity: null, unit: null, note: null }],
      }),
    );
    const updated = await getRecipe(id);
    expect(updated?.title).toBe('雑誌スープ改');
    expect(updated?.api_source).toBe('gemini_image');
    expect(updated?.api_video_id).toBe('imgBatch001');
    expect(updated?.api_channel_title).toBe('magazine-model-b');
    expect(updated?.api_fetched_at).toBe('2026-02-01T00:00:00.000Z');
    expect(updated?.ingredients.map((item) => item.name)).toEqual(['胡椒']);

    const cleared = await purgeExpiredYoutubeData(new Date('2030-01-01T00:00:00.000Z'));
    expect(cleared).toBe(0);
    const after = await getRecipe(id);
    expect(after?.api_source).toBe('gemini_image');
    expect(after?.title).toBe('雑誌スープ改');
    expect(after?.notes).toBe('keep me');
  });

  it('rejects switching gemini_image and youtube', async () => {
    await migrate(adapter);
    const youtube = provenanceToApiColumns(
      buildYoutubeProvenance({
        videoId: 'dQw4w9WgXcQ',
        channelTitle: 'Channel',
        fetchedAt: new Date().toISOString(),
      }),
    );
    const imageId = await createRecipe(baseInput({ title: '雑誌', source_url: null, api: imageApi() }));
    await expect(updateRecipe(imageId, baseInput({ title: '切替', api: youtube }))).rejects.toThrow(
      /切り替えできません/,
    );
    const imageRow = await getRecipe(imageId);
    expect(imageRow?.title).toBe('雑誌');
    expect(imageRow?.api_source).toBe('gemini_image');

    const youtubeId = await createRecipe(baseInput({ title: 'YT', api: youtube }));
    await expect(updateRecipe(youtubeId, baseInput({ title: '切替', api: imageApi() }))).rejects.toThrow(
      /切り替えできません/,
    );
    const youtubeRow = await getRecipe(youtubeId);
    expect(youtubeRow?.api_source).toBe('youtube');
  });
});

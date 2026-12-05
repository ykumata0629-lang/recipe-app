/**
 * @jest-environment node
 */
import { buildYoutubeProvenance, provenanceToApiColumns } from '@/src/shared/youtube/provenance';
import { CLEARED_YOUTUBE_TITLE, EXPIRED_YOUTUBE_TITLE } from '@/src/shared/youtube/constants';

import { getDb } from './client';
import {
  createRecipe,
  getRecipe,
  listRecipes,
  purgeExpiredYoutubeData,
  softDeleteRecipe,
  updateRecipe,
} from './recipes';
import { originAfterEdit } from '@/src/lib/fieldOrigin';
import { mergeRefreshedDraft } from '@/src/shared/youtube/refresh';
import { LATEST_VERSION, MIGRATIONS } from './schema';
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

async function migrate(db: Adapter, untilVersion?: number): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON;');
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    if (untilVersion != null && migration.version > untilVersion) break;
    await db.withTransactionAsync(async () => {
      await db.execAsync(migration.sql);
      await db.execAsync(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

function youtubeApi(fetchedAt: string) {
  return provenanceToApiColumns(
    buildYoutubeProvenance({
      videoId: 'dQw4w9WgXcQ',
      channelTitle: 'Channel',
      fetchedAt,
    }),
  );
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

describe('sqlite purge of soft-deleted YouTube rows', () => {
  it('clears API fields on soft-delete, then purge keeps notes after expiry', async () => {
    await migrate(adapter);
    const api = youtubeApi('2026-11-01T00:00:00.000Z');
    const input: RecipeInput = {
      title: 'API curry',
      description: 'from api',
      servings: 4,
      servings_unknown: false,
      servings_origin: 'api',
      total_minutes: 25,
      minutes_origin: 'api',
      image_uri: 'file://api.jpg',
      image_origin: 'api',
      notes: 'keep this note',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [{ name: '塩', quantity: 1, unit: 'g' }],
      steps: [{ text: '混ぜる' }],
      tags: [],
      api,
    };
    const id = await createRecipe(input);
    await softDeleteRecipe(id);

    const afterDelete = await adapter.getFirstAsync<{
      notes: string;
      api_source: string | null;
      api_video_id: string | null;
      api_expires_at: string | null;
      description: string | null;
      source_url: string | null;
      deleted_at: string | null;
      title: string;
      servings_origin: string | null;
      image_uri: string | null;
      total_minutes: number | null;
    }>('SELECT * FROM recipes WHERE id = ?', [id]);
    expect(afterDelete?.title).toBe(CLEARED_YOUTUBE_TITLE);
    expect(afterDelete?.api_source).toBeNull();
    expect(afterDelete?.api_video_id).toBeNull();
    expect(afterDelete?.api_expires_at).toBeNull();
    expect(afterDelete?.description).toBeNull();
    expect(afterDelete?.servings_origin).toBeNull();
    expect(afterDelete?.image_uri).toBeNull();
    expect(afterDelete?.total_minutes).toBeNull();
    expect(afterDelete?.notes).toBe('keep this note');
    expect(afterDelete?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(afterDelete?.deleted_at).toBeTruthy();
    const ingredients = await adapter.getFirstAsync<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?',
      [id],
    );
    expect(Number(ingredients?.n)).toBe(0);

    const beforeExpiry = await purgeExpiredYoutubeData(new Date('2026-11-08T00:00:00.000Z'));
    expect(beforeExpiry).toBe(0);
    const pastExpiry = await purgeExpiredYoutubeData(new Date('2027-01-01T00:00:00.000Z'));
    expect(pastExpiry).toBe(0);
    const afterPurge = await adapter.getFirstAsync<{ notes: string; api_source: string | null }>(
      'SELECT notes, api_source FROM recipes WHERE id = ?',
      [id],
    );
    expect(afterPurge?.api_source).toBeNull();
    expect(afterPurge?.notes).toBe('keep this note');
  });

  it('purges a soft-deleted row that still holds API data once it expires', async () => {
    await migrate(adapter);
    const expired = youtubeApi('2020-01-01T00:00:00.000Z');
    const fresh = youtubeApi('2026-11-01T00:00:00.000Z');
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, description, servings, servings_unknown, servings_origin,
        source_url, image_uri, image_origin, notes, total_minutes, minutes_origin,
        api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'legacy-expired',
        'Old API',
        'desc',
        4,
        0,
        'api',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'file://old.jpg',
        'api',
        'legacy notes',
        12,
        'api',
        expired.api_source,
        expired.api_video_id,
        expired.api_channel_title,
        expired.api_fetched_at,
        expired.api_expires_at,
        '2020-01-01T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
        '2020-06-01T00:00:00.000Z',
      ],
    );
    await adapter.runAsync(
      `INSERT INTO ingredients (id, recipe_id, position, name) VALUES (?, ?, ?, ?)`,
      ['ing-1', 'legacy-expired', 0, '塩'],
    );
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, servings_origin, notes,
        api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'legacy-fresh',
        'Still fresh',
        2,
        0,
        'api',
        'fresh notes',
        fresh.api_source,
        fresh.api_video_id,
        fresh.api_channel_title,
        fresh.api_fetched_at,
        fresh.api_expires_at,
        '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z',
        '2026-11-02T00:00:00.000Z',
      ],
    );

    const early = await purgeExpiredYoutubeData(new Date('2026-11-08T00:00:00.000Z'));
    expect(early).toBe(1);
    const expiredRow = await adapter.getFirstAsync<{
      title: string;
      notes: string;
      api_source: string | null;
      source_url: string | null;
      deleted_at: string | null;
    }>('SELECT * FROM recipes WHERE id = ?', ['legacy-expired']);
    expect(expiredRow?.title).toBe(EXPIRED_YOUTUBE_TITLE);
    expect(expiredRow?.api_source).toBeNull();
    expect(expiredRow?.notes).toBe('legacy notes');
    expect(expiredRow?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(expiredRow?.deleted_at).toBe('2020-06-01T00:00:00.000Z');
    const left = await adapter.getFirstAsync<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?',
      ['legacy-expired'],
    );
    expect(Number(left?.n)).toBe(0);

    const freshRow = await adapter.getFirstAsync<{ api_source: string | null; notes: string }>(
      'SELECT api_source, notes FROM recipes WHERE id = ?',
      ['legacy-fresh'],
    );
    expect(freshRow?.api_source).toBe('youtube');
    expect(freshRow?.notes).toBe('fresh notes');

    const later = await purgeExpiredYoutubeData(new Date('2027-01-01T00:00:00.000Z'));
    expect(later).toBe(1);
    const freshAfter = await adapter.getFirstAsync<{ api_source: string | null; notes: string }>(
      'SELECT api_source, notes FROM recipes WHERE id = ?',
      ['legacy-fresh'],
    );
    expect(freshAfter?.api_source).toBeNull();
    expect(freshAfter?.notes).toBe('fresh notes');
  });
});

describe('migration v5 origin backfill', () => {
  it('marks present YouTube values as api and leaves blanks and manual rows alone', async () => {
    await migrate(adapter, 4);
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, source_url, image_uri, notes, total_minutes,
        api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'yt-full',
        'Full',
        4,
        0,
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        'notes stay',
        20,
        'youtube',
        'dQw4w9WgXcQ',
        'Channel',
        '2020-01-01T00:00:00.000Z',
        '2020-01-31T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
        null,
      ],
    );
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, notes, total_minutes, image_uri,
        api_source, api_video_id, api_channel_title, api_fetched_at, api_expires_at,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'yt-blank',
        'Blank',
        1,
        1,
        'unknown servings',
        null,
        '',
        'youtube',
        'dQw4w9WgXcQ',
        'Channel',
        '2020-01-01T00:00:00.000Z',
        '2020-01-31T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
        '2020-02-01T00:00:00.000Z',
      ],
    );
    await adapter.runAsync(
      `INSERT INTO recipes (
        id, title, servings, servings_unknown, image_uri, notes, total_minutes,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['manual', 'Mine', 2, 0, 'file://mine.jpg', 'my notes', 15, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z'],
    );

    await migrate(adapter);
    const version = await adapter.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    expect(version?.user_version).toBe(LATEST_VERSION);
    expect(version?.user_version).toBeGreaterThanOrEqual(6);

    const full = await adapter.getFirstAsync<{
      servings_origin: string | null;
      minutes_origin: string | null;
      image_origin: string | null;
      notes: string;
    }>('SELECT * FROM recipes WHERE id = ?', ['yt-full']);
    expect(full?.servings_origin).toBe('api');
    expect(full?.minutes_origin).toBe('api');
    expect(full?.image_origin).toBe('api');
    expect(full?.notes).toBe('notes stay');

    const blank = await adapter.getFirstAsync<{
      servings_origin: string | null;
      minutes_origin: string | null;
      image_origin: string | null;
    }>('SELECT * FROM recipes WHERE id = ?', ['yt-blank']);
    expect(blank?.servings_origin).toBeNull();
    expect(blank?.minutes_origin).toBeNull();
    expect(blank?.image_origin).toBeNull();

    const manual = await adapter.getFirstAsync<{
      servings_origin: string | null;
      minutes_origin: string | null;
      image_origin: string | null;
    }>('SELECT * FROM recipes WHERE id = ?', ['manual']);
    expect(manual?.servings_origin).toBeNull();
    expect(manual?.minutes_origin).toBeNull();
    expect(manual?.image_origin).toBeNull();
  });
});


describe('sticky API provenance across clear/retype and save/reopen (sqlite)', () => {
  type Row = {
    servings: number;
    servings_unknown: number;
    servings_origin: string | null;
    total_minutes: number | null;
    minutes_origin: string | null;
    image_uri: string | null;
    image_origin: string | null;
    notes: string | null;
    api_source: string | null;
    title: string;
  };
  const row = (id: string) => adapter.getFirstAsync<Row>('SELECT * FROM recipes WHERE id = ?', [id]);

  function apiInput(api: ReturnType<typeof youtubeApi>, over: Partial<RecipeInput> = {}): RecipeInput {
    return {
      title: 'API curry',
      description: 'from api',
      servings: 4,
      servings_unknown: false,
      servings_origin: 'api',
      total_minutes: 25,
      minutes_origin: 'api',
      image_uri: null,
      image_origin: null,
      notes: 'my note',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [],
      steps: [],
      tags: [],
      api,
      ...over,
    };
  }

  it('clear then retype in the same edit stays api and is purged at expiry', async () => {
    await migrate(adapter);
    const api = youtubeApi('2026-11-01T00:00:00.000Z');
    const id = await createRecipe(apiInput(api));
    // form: clear servings, then retype 5 — origin flows through originAfterEdit
    let origin = originAfterEdit('api', false, true);
    expect(origin).toBe('api');
    origin = originAfterEdit(origin, true, true);
    expect(origin).toBe('api');
    await updateRecipe(id, apiInput(api, { servings: 5, servings_origin: origin }));
    expect((await row(id))?.servings_origin).toBe('api');

    await purgeExpiredYoutubeData(new Date('2027-01-01T00:00:00.000Z'));
    const after = await row(id);
    expect(after?.servings_unknown).toBe(1);
    expect(after?.servings_origin).toBeNull();
    expect(after?.total_minutes).toBeNull();
    expect(after?.notes).toBe('my note');
  });

  it('clear, save, reopen, retype stays api (DB fail-closed even if client claims user)', async () => {
    await migrate(adapter);
    const fetchedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const api = youtubeApi(fetchedAt);
    const id = await createRecipe(apiInput(api));
    // save with servings cleared and minutes cleared
    await updateRecipe(
      id,
      apiInput(api, { servings: null, servings_unknown: true, servings_origin: null, total_minutes: null, minutes_origin: null }),
    );
    let r = await row(id);
    expect(r?.servings_origin).toBeNull();
    expect(r?.minutes_origin).toBeNull();
    // reopen: stored origin null on an api-sourced recipe; retype
    const reopened = await getRecipe(id);
    const retyped = originAfterEdit(reopened!.servings_origin, true, reopened!.api_source != null);
    expect(retyped).toBe('api');
    // a buggy/hostile client sending 'user' must still be stored as api
    await updateRecipe(
      id,
      apiInput(api, { servings: 6, servings_origin: 'user', total_minutes: 10, minutes_origin: null }),
    );
    r = await row(id);
    expect(r?.servings_origin).toBe('api');
    expect(r?.minutes_origin).toBe('api');

    // refresh with unknown servings must not promote these to user
    const fresh = await getRecipe(id);
    const merged = mergeRefreshedDraft(
      {
        servings: fresh!.servings,
        servingsUnknown: fresh!.servings_unknown,
        servingsOrigin: null, // even unknown provenance must not be promoted
        totalMinutes: fresh!.total_minutes,
        minutesOrigin: null,
        imageUri: fresh!.image_uri,
        imageOrigin: fresh!.image_origin,
        notes: fresh!.notes,
        apiSourced: true,
      },
      {
        title: 't',
        description: null,
        servings: null,
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        totalMinutes: null,
        ingredients: [],
        steps: [],
        provenance: null,
      },
    );
    expect(merged.servingsOrigin).toBeNull();
    expect(merged.servingsUnknown).toBe(true);
    expect(merged.minutesOrigin).toBeNull();

    await purgeExpiredYoutubeData(new Date(Date.parse(api.api_expires_at) + 1000));
    r = await row(id);
    expect(r?.servings_unknown).toBe(1);
    expect(r?.total_minutes).toBeNull();
    expect(r?.notes).toBe('my note');
  });

  it('keeps independent pre-import user fields through import, edit, refresh and expiry', async () => {
    await migrate(adapter);
    const id = await createRecipe({
      title: '手作り',
      description: null,
      servings: 3,
      servings_unknown: false,
      total_minutes: 40,
      image_uri: 'file://mine.jpg',
      notes: 'mine',
      source_url: null,
      ingredients: [],
      steps: [],
      tags: [],
    });
    const manual = await getRecipe(id);
    const merged = mergeRefreshedDraft(
      {
        servings: manual!.servings,
        servingsUnknown: manual!.servings_unknown,
        servingsOrigin: manual!.servings_origin,
        totalMinutes: manual!.total_minutes,
        minutesOrigin: manual!.minutes_origin,
        imageUri: manual!.image_uri,
        imageOrigin: manual!.image_origin,
        notes: manual!.notes,
        apiSourced: false,
      },
      {
        title: 'API title',
        description: 'api',
        servings: null,
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        totalMinutes: null,
        ingredients: [],
        steps: [],
        provenance: null,
      },
    );
    expect(merged.servingsOrigin).toBe('user');
    const api = youtubeApi('2026-11-01T00:00:00.000Z');
    await updateRecipe(
      id,
      apiInput(api, {
        title: merged.title,
        servings: merged.servings,
        servings_origin: merged.servingsOrigin,
        total_minutes: merged.totalMinutes,
        minutes_origin: merged.minutesOrigin,
        image_uri: merged.imageUri,
        image_origin: merged.imageOrigin,
        notes: 'mine',
      }),
    );
    let r = await row(id);
    expect(r?.servings_origin).toBe('user');
    expect(r?.minutes_origin).toBe('user');
    expect(r?.image_origin).toBe('user');
    // typing a new value on a user field keeps user
    expect(originAfterEdit('user', true, true)).toBe('user');
    // clearing a user field then retyping is NOT user
    expect(originAfterEdit(originAfterEdit('user', false, true), true, true)).toBe('api');

    await purgeExpiredYoutubeData(new Date('2027-01-01T00:00:00.000Z'));
    r = await row(id);
    expect(r?.api_source).toBeNull();
    expect(r?.servings).toBe(3);
    expect(r?.servings_unknown).toBe(0);
    expect(r?.total_minutes).toBe(40);
    expect(r?.image_uri).toBe('file://mine.jpg');
    expect(r?.notes).toBe('mine');
  });
});

describe('write serialization and search (sqlite)', () => {
  function manual(title: string): RecipeInput {
    return {
      title,
      description: null,
      servings: 2,
      servings_unknown: false,
      total_minutes: null,
      image_uri: null,
      notes: null,
      source_url: null,
      ingredients: [{ name: `${title} 材料`, quantity: 1, unit: null, note: null }],
      steps: [{ text: 'step' }],
      tags: ['tag'],
      api: null,
    };
  }

  it('runs concurrent writes and purges without nested BEGIN or lost rows', async () => {
    await migrate(adapter);
    const results = await Promise.all([
      createRecipe(manual('a')),
      purgeExpiredYoutubeData(new Date()),
      createRecipe(manual('b')),
      purgeExpiredYoutubeData(new Date()),
      createRecipe(manual('c')),
    ]);
    const ids = [results[0], results[2], results[4]] as string[];
    await Promise.all([updateRecipe(ids[0], manual('a2')), softDeleteRecipe(ids[1])]);
    const rows = await adapter.getAllAsync<{ title: string; deleted_at: string | null }>(
      `SELECT title, deleted_at FROM recipes ORDER BY title`,
    );
    expect(rows.map((r) => [r.title, r.deleted_at != null])).toEqual([
      ['a2', false],
      ['b', true],
      ['c', false],
    ]);
    const ingredients = await adapter.getAllAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM ingredients`);
    expect(ingredients[0].n).toBe(3);
  });

  it('a failed write rolls back and the next write still runs', async () => {
    await migrate(adapter);
    await expect(createRecipe(manual('   '))).rejects.toThrow();
    await expect(
      updateRecipe('missing', manual('x')),
    ).rejects.toThrow('レシピが見つかりません');
    const id = await createRecipe(manual('ok'));
    expect((await getRecipe(id))?.title).toBe('ok');
  });

  it('treats % and _ in search as literal characters', async () => {
    await migrate(adapter);
    await createRecipe(manual('100%カレー'));
    await createRecipe(manual('普通のカレー'));
    await createRecipe(manual('a_b'));
    await createRecipe(manual('axb'));
    expect((await listRecipes({ search: '%' })).map((r) => r.title)).toEqual(['100%カレー']);
    expect((await listRecipes({ search: 'a_b' })).map((r) => r.title)).toEqual(['a_b']);
  });
});

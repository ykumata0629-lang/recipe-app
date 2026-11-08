import { buildYoutubeProvenance, provenanceToApiColumns } from '@/src/shared/youtube/provenance';
import { EXPIRED_YOUTUBE_TITLE } from '@/src/shared/youtube/constants';

import { getDb } from './client';
import { createRecipe, getRecipe, purgeExpiredYoutubeData, updateRecipe } from './recipes';
import type { RecipeInput } from './types';

jest.mock('./client', () => ({
  getDb: jest.fn(),
}));

jest.mock('@/src/lib/id', () => ({
  newId: () => 'id-fixed',
}));

const getDbMock = getDb as jest.MockedFunction<typeof getDb>;

function input(overrides: Partial<RecipeInput> = {}): RecipeInput {
  return {
    title: 'Soup',
    servings: 2,
    ingredients: [{ name: '塩', quantity: 1, unit: 'g', note: '塩 1g' }],
    steps: [{ text: '混ぜる' }],
    tags: [],
    ...overrides,
  };
}

describe('recipe provenance fail-closed', () => {
  beforeEach(() => {
    getDbMock.mockReset();
  });

  it('refuses to persist API-derived content when provenance is malformed', async () => {
    await expect(
      createRecipe(
        input({
          api: {
            api_source: 'youtube',
            api_video_id: 'not-valid',
            api_channel_title: 'C',
            api_fetched_at: '2026-01-01T00:00:00.000Z',
            api_expires_at: '2026-01-31T00:00:00.000Z',
          },
        }),
      ),
    ).rejects.toThrow(/来歴/);
    expect(getDbMock).not.toHaveBeenCalled();

    await expect(
      updateRecipe(
        'r1',
        input({
          api: {
            api_source: 'youtube',
            api_video_id: 'dQw4w9WgXcQ',
            api_channel_title: 'C',
            api_fetched_at: '2026-01-01T00:00:00.000Z',
            api_expires_at: '2026-02-01T00:00:00.000Z',
          },
        }),
      ),
    ).rejects.toThrow(/来歴/);
    expect(getDbMock).not.toHaveBeenCalled();
  });

  it('stores a valid provenance and purges a row whose metadata was altered', async () => {
    const calls: string[] = [];
    const provenance = provenanceToApiColumns(
      buildYoutubeProvenance({
        videoId: 'dQw4w9WgXcQ',
        channelTitle: 'C',
        fetchedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    getDbMock.mockResolvedValue({
      execAsync: async () => undefined,
      runAsync: async (sql: string) => {
        calls.push(sql);
      },
      getFirstAsync: async () => null,
      getAllAsync: async () => [],
    } as never);

    await createRecipe(
      input({
        servings_origin: 'api',
        api: provenance,
      }),
    );
    const insert = calls.find((sql) => sql.includes('INSERT INTO recipes'));
    expect(insert).toContain('servings_origin');
    expect(insert).toContain('api_expires_at');

    let row = {
      id: 'r1',
      title: 'API title',
      description: 'from api',
      servings: 4,
      servings_unknown: 0,
      servings_origin: 'api',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      image_uri: 'file://api',
      image_origin: 'api',
      notes: 'keep me',
      total_minutes: 12,
      minutes_origin: 'api',
      api_source: 'nope',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: 'C',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: '2026-01-31T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      deleted_at: null as string | null,
    };
    getDbMock.mockResolvedValue({
      execAsync: async () => undefined,
      runAsync: async (sql: string, params?: unknown[]) => {
        calls.push(sql);
        if (sql.includes('api_source = NULL')) {
          row = {
            ...row,
            title: String(params?.[0] ?? ''),
            description: null,
            servings: 1,
            servings_unknown: 1,
            servings_origin: null,
            total_minutes: null,
            minutes_origin: null,
            image_uri: null,
            image_origin: null,
            api_source: null,
            api_video_id: null,
            api_channel_title: null,
            api_fetched_at: null,
            api_expires_at: null,
          };
        }
      },
      getAllAsync: async (sql: string) => {
        if (sql.includes('api_source IS NOT NULL')) return row.api_source ? [row] : [];
        return [];
      },
      getFirstAsync: async (sql: string) => {
        if (sql.includes('FROM recipes')) return row;
        return null;
      },
    } as never);

    const cleared = await purgeExpiredYoutubeData(new Date('2026-06-01T00:00:00.000Z'));
    expect(cleared).toBe(1);
    const loaded = await getRecipe('r1');
    expect(loaded?.title).toBe(EXPIRED_YOUTUBE_TITLE);
    expect(loaded?.api_source).toBeNull();
    expect(loaded?.notes).toBe('keep me');
    expect(loaded?.source_url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(loaded?.servings_unknown).toBe(true);

    calls.length = 0;
    row.api_source = 'youtube';
    row.api_video_id = 'bad';
    row.api_expires_at = null;
    await expect(updateRecipe('r1', input({ api: undefined }))).rejects.toThrow(/来歴/);
    expect(calls.some((sql) => sql.includes('UPDATE recipes SET'))).toBe(false);
  });
});

import { EXPIRED_YOUTUBE_TITLE } from './constants';
import { planYoutubePurge, shouldPurgeYoutubeData, type YoutubeStoredSnapshot } from './purge';

function snapshot(overrides: Partial<YoutubeStoredSnapshot> = {}): YoutubeStoredSnapshot {
  return {
    title: '唐揚げ',
    description: 'APIの説明文',
    notes: '家族用の塩分メモ',
    source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ingredients: [{ name: '鶏肉', quantity: 300 }],
    steps: [{ text: '揚げる' }],
    servings: 4,
    servings_unknown: false,
    servings_origin: 'api',
    total_minutes: 25,
    minutes_origin: 'api',
    image_uri: 'file://from-api',
    image_origin: 'api',
    api_source: 'youtube',
    api_video_id: 'dQw4w9WgXcQ',
    api_channel_title: '料理ちゃん',
    api_fetched_at: '2026-01-01T00:00:00.000Z',
    api_expires_at: '2026-01-31T00:00:00.000Z',
    ...overrides,
  };
}

describe('planYoutubePurge', () => {
  const expiredAt = new Date('2026-02-01T00:00:00.000Z');

  it('decides expiry from local timestamps without network', () => {
    const plan = planYoutubePurge(snapshot(), expiredAt);
    expect(plan).not.toBeInstanceOf(Promise);
    expect(plan).toEqual({
      action: 'clear',
      title: EXPIRED_YOUTUBE_TITLE,
      description: null,
      notes: '家族用の塩分メモ',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [],
      steps: [],
      servings: 1,
      servings_unknown: true,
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
    });
  });

  it('clears when expiry is exactly now and keeps a future row', () => {
    const now = new Date('2026-01-31T00:00:00.000Z');
    expect(shouldPurgeYoutubeData(snapshot(), now)).toBe(true);
    expect(planYoutubePurge(snapshot(), now).action).toBe('clear');

    const future = new Date('2026-01-30T23:59:59.000Z');
    expect(planYoutubePurge(snapshot(), future)).toEqual({ action: 'keep' });
  });

  it('preserves user notes and source_url and does not touch non-youtube rows', () => {
    const notes = '自分で書いたメモ。材料は別';
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const plan = planYoutubePurge(snapshot({ notes, source_url: url }), expiredAt);
    expect(plan).toMatchObject({ notes, source_url: url, ingredients: [], steps: [] });

    const plain = snapshot({
      api_source: null,
      api_expires_at: '2000-01-01T00:00:00.000Z',
      notes,
    });
    expect(planYoutubePurge(plain, expiredAt)).toEqual({ action: 'keep' });
  });

  it('keeps user-origin servings, minutes, and image while clearing API fields', () => {
    const plan = planYoutubePurge(
      snapshot({
        servings: 3,
        servings_unknown: false,
        servings_origin: 'user',
        total_minutes: 40,
        minutes_origin: 'user',
        image_uri: 'file://mine.jpg',
        image_origin: 'user',
      }),
      expiredAt,
    );
    expect(plan).toMatchObject({
      action: 'clear',
      title: EXPIRED_YOUTUBE_TITLE,
      servings: 3,
      servings_unknown: false,
      servings_origin: 'user',
      total_minutes: 40,
      minutes_origin: 'user',
      image_uri: 'file://mine.jpg',
      image_origin: 'user',
      notes: '家族用の塩分メモ',
      ingredients: [],
      api_source: null,
    });
  });

  it('purges a youtube row with no expiry and an unknown api_source', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    expect(shouldPurgeYoutubeData(snapshot({ api_expires_at: null }), now)).toBe(true);
    expect(shouldPurgeYoutubeData(snapshot({ api_source: 'other-api' }), now)).toBe(true);
    expect(
      shouldPurgeYoutubeData(snapshot({ api_source: null, api_expires_at: null }), now),
    ).toBe(false);
  });

  it('never purges gemini_video, and still purges expired or invalid youtube', () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    expect(
      shouldPurgeYoutubeData(
        snapshot({
          api_source: 'gemini_video',
          api_channel_title: 'gemini-2.0-flash',
          api_fetched_at: '2020-01-01T00:00:00.000Z',
          api_expires_at: null,
        }),
        now,
      ),
    ).toBe(false);
    expect(
      shouldPurgeYoutubeData(
        snapshot({
          api_source: 'gemini_video',
          api_fetched_at: '2020-01-01T00:00:00.000Z',
          api_expires_at: '2020-01-31T00:00:00.000Z',
        }),
        now,
      ),
    ).toBe(false);
    expect(shouldPurgeYoutubeData(snapshot(), now)).toBe(true);
    expect(shouldPurgeYoutubeData(snapshot({ api_video_id: 'bad' }), now)).toBe(true);
    expect(shouldPurgeYoutubeData(snapshot({ api_expires_at: null }), now)).toBe(true);
  });

  it('never purges gemini_image, including a null or past expiry and no youtube metadata', () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    const owned = {
      api_source: 'gemini_image',
      api_video_id: null,
      api_channel_title: null,
      api_fetched_at: null,
      api_expires_at: null,
    };
    expect(shouldPurgeYoutubeData(snapshot(owned), now)).toBe(false);
    expect(
      shouldPurgeYoutubeData(snapshot({ ...owned, api_expires_at: '2020-01-01T00:00:00.000Z' }), now),
    ).toBe(false);
    expect(planYoutubePurge(snapshot(owned), now)).toEqual({ action: 'keep' });
    expect(
      planYoutubePurge(snapshot({ ...owned, api_expires_at: '2020-01-31T00:00:00.000Z' }), now),
    ).toEqual({ action: 'keep' });
    expect(shouldPurgeYoutubeData(snapshot({ api_source: 'other-api' }), now)).toBe(true);
    expect(shouldPurgeYoutubeData(snapshot(), now)).toBe(true);
  });

  it('clears a youtube row whose expiry cannot be parsed', () => {
    const plan = planYoutubePurge(snapshot({ api_expires_at: 'not-a-date' }), expiredAt);
    expect(plan.action).toBe('clear');
    if (plan.action === 'clear') {
      expect(plan.notes).toBe('家族用の塩分メモ');
      expect(plan.title).toBe(EXPIRED_YOUTUBE_TITLE);
    }
  });
});

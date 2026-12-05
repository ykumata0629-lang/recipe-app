import {
  fromColumns,
  fromImageColumns,
  isUserOwnedGeminiSource,
  isValidGeminiImageApiColumns,
  isValidGeminiVideoApiColumns,
  toColumns,
  toImageColumns,
  type GeminiImageApiColumns,
  type GeminiVideoApiColumns,
} from './geminiProvenance';

function row(overrides: Partial<GeminiVideoApiColumns> = {}): GeminiVideoApiColumns {
  return {
    api_source: 'gemini_video',
    api_video_id: 'dQw4w9WgXcQ',
    api_model_id: 'gemini-2.0-flash',
    api_fetched_at: '2026-01-01T00:00:00.000Z',
    api_expires_at: null,
    ...overrides,
  };
}

describe('gemini video provenance', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');

  it('maps model id onto api_channel_title and back', () => {
    const stored = toColumns(row());
    expect(stored).toEqual({
      api_source: 'gemini_video',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: 'gemini-2.0-flash',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: null,
    });
    expect(fromColumns(stored)).toEqual(row());
    expect(fromColumns(toColumns(row({ api_model_id: null }))).api_model_id).toBeNull();
  });

  it('accepts a null model id and a fetchedAt within clock skew', () => {
    expect(isValidGeminiVideoApiColumns(row({ api_model_id: null }), now)).toBe(true);
    expect(isValidGeminiVideoApiColumns(row({ api_model_id: 'm'.repeat(200) }), now)).toBe(true);
    const skewed = new Date(now.getTime() + 5 * 60 * 1000);
    expect(
      isValidGeminiVideoApiColumns(row({ api_fetched_at: skewed.toISOString() }), now),
    ).toBe(true);
  });

  it('does not require a 30-day expiry and rejects a non-null expiry', () => {
    expect(isValidGeminiVideoApiColumns(row(), now)).toBe(true);
    expect(
      isValidGeminiVideoApiColumns(
        { ...row(), api_expires_at: '2026-01-31T00:00:00.000Z' } as unknown,
        now,
      ),
    ).toBe(false);
    expect(isValidGeminiVideoApiColumns({ ...row(), api_expires_at: '' } as unknown, now)).toBe(false);
  });

  it('rejects a bad source, video id, model id, timestamp, or future fetch', () => {
    expect(isValidGeminiVideoApiColumns({ ...row(), api_source: 'youtube' }, now)).toBe(false);
    expect(isValidGeminiVideoApiColumns(row({ api_video_id: 'short' }), now)).toBe(false);
    expect(isValidGeminiVideoApiColumns(row({ api_video_id: 'dQw4w9WgXc!' }), now)).toBe(false);
    expect(isValidGeminiVideoApiColumns(row({ api_model_id: '' }), now)).toBe(false);
    expect(isValidGeminiVideoApiColumns(row({ api_model_id: 'm'.repeat(201) }), now)).toBe(false);
    expect(isValidGeminiVideoApiColumns({ ...row(), api_model_id: 1 } as unknown, now)).toBe(false);
    expect(isValidGeminiVideoApiColumns(row({ api_fetched_at: '2026-01-01T00:00:00Z' }), now)).toBe(
      false,
    );
    expect(isValidGeminiVideoApiColumns(row({ api_fetched_at: 'not-a-date' }), now)).toBe(false);
    const tooFar = new Date(now.getTime() + 5 * 60 * 1000 + 1);
    expect(
      isValidGeminiVideoApiColumns(row({ api_fetched_at: tooFar.toISOString() }), now),
    ).toBe(false);
    expect(isValidGeminiVideoApiColumns(null, now)).toBe(false);
  });
});

describe('gemini image provenance', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');

  function image(overrides: Partial<GeminiImageApiColumns> = {}): GeminiImageApiColumns {
    return {
      api_source: 'gemini_image',
      api_video_id: 'imgBatch001',
      api_model_id: 'magazine-model-id',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: null,
      ...overrides,
    };
  }

  it('maps the model id onto api_channel_title and accepts a batch id', () => {
    const stored = toImageColumns(image());
    expect(stored.api_channel_title).toBe('magazine-model-id');
    expect(stored.api_expires_at).toBeNull();
    expect(fromImageColumns(stored)).toEqual(image());
    expect(isValidGeminiImageApiColumns(image(), now)).toBe(true);
    expect(isValidGeminiImageApiColumns(image({ api_model_id: null }), now)).toBe(true);
  });

  it('rejects an incomplete payload, a short batch id, and a non-null expiry', () => {
    expect(isValidGeminiImageApiColumns({ api_source: 'gemini_image' }, now)).toBe(false);
    expect(isValidGeminiImageApiColumns(image({ api_video_id: 'page-1' }), now)).toBe(false);
    expect(isValidGeminiImageApiColumns({ ...image(), api_expires_at: '2026-02-01T00:00:00.000Z' }, now)).toBe(
      false,
    );
  });
});

describe('isUserOwnedGeminiSource', () => {
  it('keeps gemini_video and gemini_image and rejects other sources', () => {
    expect(isUserOwnedGeminiSource('gemini_video')).toBe(true);
    expect(isUserOwnedGeminiSource('gemini_image')).toBe(true);
    expect(isUserOwnedGeminiSource('youtube')).toBe(false);
    expect(isUserOwnedGeminiSource('other-api')).toBe(false);
    expect(isUserOwnedGeminiSource(null)).toBe(false);
    expect(isUserOwnedGeminiSource('')).toBe(false);
    expect(isUserOwnedGeminiSource(undefined)).toBe(false);
  });
});

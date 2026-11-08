import { YOUTUBE_ATTRIBUTION_TEXT } from './constants';
import {
  buildYoutubeProvenance,
  isValidYoutubeApiColumns,
  isValidYoutubeProvenance,
  provenanceToApiColumns,
} from './provenance';

describe('youtube provenance mapping', () => {
  it('marks origin youtube_data_api and maps storage columns', () => {
    const provenance = buildYoutubeProvenance({
      videoId: 'dQw4w9WgXcQ',
      channelTitle: '料理ちゃん',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(provenance).toEqual({
      origin: 'youtube_data_api',
      videoId: 'dQw4w9WgXcQ',
      channelTitle: '料理ちゃん',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-31T00:00:00.000Z',
      attributionText: YOUTUBE_ATTRIBUTION_TEXT,
    });
    expect(provenance.attributionText).toBe('YouTube提供のデータ');

    expect(provenanceToApiColumns(provenance)).toEqual({
      api_source: 'youtube',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: '料理ちゃん',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: '2026-01-31T00:00:00.000Z',
    });
  });

  it('rejects a video id that is not 11 url-safe characters', () => {
    expect(() =>
      buildYoutubeProvenance({
        videoId: 'too-short',
        channelTitle: 'x',
        fetchedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/video id/);
  });

  it('rejects a malformed provenance and an expiry that is not fetchedAt plus 30 days', () => {
    const now = new Date('2026-01-15T00:00:00.000Z');
    const provenance = buildYoutubeProvenance({
      videoId: 'dQw4w9WgXcQ',
      channelTitle: '料理ちゃん',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(isValidYoutubeProvenance(provenance, now)).toBe(true);
    expect(isValidYoutubeApiColumns(provenanceToApiColumns(provenance), now)).toBe(true);

    expect(isValidYoutubeProvenance({ ...provenance, videoId: 'short' }, now)).toBe(false);
    expect(isValidYoutubeProvenance({ ...provenance, expiresAt: '2026-02-01T00:00:00.000Z' }, now)).toBe(false);
    expect(isValidYoutubeProvenance({ ...provenance, attributionText: 'other' }, now)).toBe(false);
    expect(
      isValidYoutubeProvenance(
        { ...provenance, fetchedAt: '2026-01-15T00:10:00.000Z', expiresAt: '2026-02-14T00:10:00.000Z' },
        now,
      ),
    ).toBe(false);
    expect(isValidYoutubeProvenance(null, now)).toBe(false);
    expect(
      isValidYoutubeApiColumns(
        { ...provenanceToApiColumns(provenance), api_expires_at: 'not-a-date' },
        now,
      ),
    ).toBe(false);
    expect(isValidYoutubeApiColumns({ ...provenanceToApiColumns(provenance), api_source: 'other' }, now)).toBe(
      false,
    );
  });
});

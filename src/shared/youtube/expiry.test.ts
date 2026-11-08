import { YOUTUBE_RETENTION_DAYS, YOUTUBE_RETENTION_MS } from './constants';
import { computeYoutubeExpiresAt } from './expiry';

describe('computeYoutubeExpiresAt', () => {
  it('adds exactly 30 days in milliseconds', () => {
    expect(YOUTUBE_RETENTION_DAYS).toBe(30);
    const fetchedAt = '2026-01-15T00:00:00.000Z';
    const expected = new Date(Date.parse(fetchedAt) + YOUTUBE_RETENTION_MS).toISOString();
    expect(computeYoutubeExpiresAt(fetchedAt)).toBe(expected);
    expect(expected).toBe('2026-02-14T00:00:00.000Z');
  });

  it('rejects timestamps that are not UTC ISO-8601', () => {
    expect(() => computeYoutubeExpiresAt('2026-01-15')).toThrow(/ISO-8601/);
    expect(() => computeYoutubeExpiresAt('2026-13-01T00:00:00.000Z')).toThrow(/ISO-8601/);
  });
});

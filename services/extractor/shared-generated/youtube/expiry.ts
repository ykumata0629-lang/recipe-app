import { YOUTUBE_RETENTION_MS } from './constants';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function assertUtcIso(value: string): void {
  if (!ISO_UTC.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error('fetchedAt must be a UTC ISO-8601 timestamp');
  }
}

/** API-derived YouTube data expires 30 days after fetch. Calendar math is not used. */
export function computeYoutubeExpiresAt(fetchedAtIso: string): string {
  assertUtcIso(fetchedAtIso);
  return new Date(Date.parse(fetchedAtIso) + YOUTUBE_RETENTION_MS).toISOString();
}

import { YOUTUBE_ATTRIBUTION_TEXT, VIDEO_ID_PATTERN } from './constants';
import { computeYoutubeExpiresAt } from './expiry';

export type YoutubeDataApiProvenance = {
  origin: 'youtube_data_api';
  videoId: string;
  channelTitle: string;
  fetchedAt: string;
  expiresAt: string;
  attributionText: typeof YOUTUBE_ATTRIBUTION_TEXT;
};

export type YoutubeApiColumns = {
  api_source: 'youtube';
  api_video_id: string;
  api_channel_title: string;
  api_fetched_at: string;
  api_expires_at: string;
};

export function buildYoutubeProvenance(input: {
  videoId: string;
  channelTitle: string;
  fetchedAt: string;
}): YoutubeDataApiProvenance {
  if (!VIDEO_ID_PATTERN.test(input.videoId)) {
    throw new Error('invalid video id');
  }
  const expiresAt = computeYoutubeExpiresAt(input.fetchedAt);
  return {
    origin: 'youtube_data_api',
    videoId: input.videoId,
    channelTitle: input.channelTitle,
    fetchedAt: input.fetchedAt,
    expiresAt,
    attributionText: YOUTUBE_ATTRIBUTION_TEXT,
  };
}

/** Map draft provenance onto local recipe columns. Origin `youtube_data_api` is stored as `youtube`. */
export function provenanceToApiColumns(provenance: YoutubeDataApiProvenance): YoutubeApiColumns {
  return {
    api_source: 'youtube',
    api_video_id: provenance.videoId,
    api_channel_title: provenance.channelTitle,
    api_fetched_at: provenance.fetchedAt,
    api_expires_at: provenance.expiresAt,
  };
}

/** Fetched timestamps slightly ahead of the device clock are still accepted. */
export const FETCHED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

export const INVALID_PROVENANCE_MESSAGE = 'API由来データの来歴が不正です';

/**
 * Network-boundary check for a YouTube Data API provenance object.
 * videoId must match the ID pattern, fetchedAt must be UTC ISO and not far
 * in the future, and expiresAt must be exactly fetchedAt plus 30 days.
 */
export function isValidYoutubeProvenance(
  value: unknown,
  now: Date = new Date(),
): value is YoutubeDataApiProvenance {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (row.origin !== 'youtube_data_api') return false;
  if (typeof row.videoId !== 'string' || !VIDEO_ID_PATTERN.test(row.videoId)) return false;
  if (typeof row.channelTitle !== 'string') return false;
  if (row.attributionText !== YOUTUBE_ATTRIBUTION_TEXT) return false;
  if (typeof row.fetchedAt !== 'string' || typeof row.expiresAt !== 'string') return false;
  let expectedExpires: string;
  try {
    expectedExpires = computeYoutubeExpiresAt(row.fetchedAt);
  } catch {
    return false;
  }
  if (row.expiresAt !== expectedExpires) return false;
  const fetched = Date.parse(row.fetchedAt);
  if (Number.isNaN(fetched) || fetched > now.getTime() + FETCHED_AT_FUTURE_SKEW_MS) return false;
  return true;
}

/** Same rules for the columns stored on a recipe row. */
export function isValidYoutubeApiColumns(
  value: unknown,
  now: Date = new Date(),
): value is YoutubeApiColumns {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (row.api_source !== 'youtube') return false;
  if (typeof row.api_video_id !== 'string' || typeof row.api_channel_title !== 'string') return false;
  if (typeof row.api_fetched_at !== 'string' || typeof row.api_expires_at !== 'string') return false;
  return isValidYoutubeProvenance(
    {
      origin: 'youtube_data_api',
      videoId: row.api_video_id,
      channelTitle: row.api_channel_title,
      fetchedAt: row.api_fetched_at,
      expiresAt: row.api_expires_at,
      attributionText: YOUTUBE_ATTRIBUTION_TEXT,
    },
    now,
  );
}

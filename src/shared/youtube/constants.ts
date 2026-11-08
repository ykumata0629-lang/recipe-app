/** Fixed display string for YouTube Data API attribution. Do not reword per recipe. */
export const YOUTUBE_ATTRIBUTION_TEXT = 'YouTube提供のデータ';

/** Title used when API-derived content is removed because the 30-day window elapsed. */
export const EXPIRED_YOUTUBE_TITLE = 'YouTubeレシピ（期限切れ・再取得が必要）';

/** Title used when the user explicitly deletes API-derived content. */
export const CLEARED_YOUTUBE_TITLE = 'YouTubeレシピ（由来データを削除済み）';

export const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';
export const GOOGLE_PRIVACY_URL = 'https://policies.google.com/privacy';
export const YOUTUBE_TERMS_LABEL = 'YouTube Terms';
export const GOOGLE_PRIVACY_LABEL = 'Google Privacy Policy';

export const REFRESH_YOUTUBE_LABEL = 'YouTubeから再取得';
export const DELETE_YOUTUBE_DATA_LABEL = 'YouTube由来データを削除';

export const YOUTUBE_RETENTION_DAYS = 30;
export const YOUTUBE_RETENTION_MS = YOUTUBE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

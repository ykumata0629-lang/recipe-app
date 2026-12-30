import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import type { YoutubeConsentChoice } from '@/src/shared/youtube/consent';

import { getDb } from './client';
import type { ListViewMode } from './types';

const LIST_VIEW_KEY = 'list_view_mode';
const DEFAULT_LIST_VIEW: ListViewMode = 'card';

export async function getSetting(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM settings WHERE key = ?`,
    [key],
  );
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}

export async function getListViewMode(): Promise<ListViewMode> {
  const value = await getSetting(LIST_VIEW_KEY);
  if (value === 'card' || value === 'list') return value;
  return DEFAULT_LIST_VIEW;
}

export async function setListViewMode(mode: ListViewMode): Promise<void> {
  await setSetting(LIST_VIEW_KEY, mode);
}

export type YoutubeConsent = YoutubeConsentChoice;

const YOUTUBE_CONSENT_KEY = 'youtube_data_api_consent';

export async function getYoutubeConsent(): Promise<YoutubeConsent | null> {
  const value = await getSetting(YOUTUBE_CONSENT_KEY);
  if (value === 'granted' || value === 'declined') return value;
  return null;
}

export async function setYoutubeConsent(value: YoutubeConsent): Promise<void> {
  await setSetting(YOUTUBE_CONSENT_KEY, value);
}

/** Forget a grant or a decline so the next YouTube import asks again. */
export async function clearYoutubeConsent(): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM settings WHERE key = ?`, [YOUTUBE_CONSENT_KEY]);
}

/** Photo analysis consent. Separate from the YouTube Data API choice. */
const GEMINI_IMAGE_CONSENT_KEY = 'gemini_image_consent';

export type GeminiImageConsent = YoutubeConsent;

export async function getGeminiImageConsent(): Promise<GeminiImageConsent | null> {
  const value = await getSetting(GEMINI_IMAGE_CONSENT_KEY);
  if (value === 'granted' || value === 'declined') return value;
  return null;
}

export async function setGeminiImageConsent(value: GeminiImageConsent): Promise<void> {
  await setSetting(GEMINI_IMAGE_CONSENT_KEY, value);
}

/** Forget a grant so the next photo analysis asks again. */
export async function clearGeminiImageConsent(): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM settings WHERE key = ?`, [GEMINI_IMAGE_CONSENT_KEY]);
}

/**
 * Video analysis consent. Separate from the photo consent and from the
 * YouTube Data API choice. A photo grant does not cover video, or the reverse.
 */
const GEMINI_VIDEO_CONSENT_KEY = 'gemini_video_consent';

export type GeminiVideoConsent = YoutubeConsent;

export async function getGeminiVideoConsent(): Promise<GeminiVideoConsent | null> {
  const value = await getSetting(GEMINI_VIDEO_CONSENT_KEY);
  if (value === 'granted' || value === 'declined') return value;
  return null;
}

export async function setGeminiVideoConsent(value: GeminiVideoConsent): Promise<void> {
  await setSetting(GEMINI_VIDEO_CONSENT_KEY, value);
}

/** Forget a grant so the next video analysis asks again. */
export async function clearGeminiVideoConsent(): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM settings WHERE key = ?`, [GEMINI_VIDEO_CONSENT_KEY]);
}

/**
 * Legacy SQLite key. Read only to migrate an existing install into SecureStore.
 * New writes do not keep the token here.
 */
const EXTRACTOR_TOKEN_SQLITE_KEY = 'extractor_device_token';

/** SecureStore key. Keys may contain alphanumeric characters, ".", "-", and "_". */
const EXTRACTOR_TOKEN_SECURE_KEY = 'extractor_token';

function normalizeToken(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

async function readSqliteExtractorToken(): Promise<string | null> {
  return normalizeToken(await getSetting(EXTRACTOR_TOKEN_SQLITE_KEY));
}

async function deleteSqliteExtractorToken(): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM settings WHERE key = ?`, [EXTRACTOR_TOKEN_SQLITE_KEY]);
}

/**
 * Drop a SecureStore value that does not match SQLite.
 * Returns true only when a follow-up read shows it is gone.
 * A failed delete must not be treated as success.
 */
async function removeUnverifiedSecure(): Promise<boolean> {
  try {
    await secureDelete(EXTRACTOR_TOKEN_SECURE_KEY);
  } catch {
    return false;
  }
  try {
    return normalizeToken(await secureGet(EXTRACTOR_TOKEN_SECURE_KEY)) == null;
  } catch {
    return false;
  }
}

/**
 * User-entered extractor token. Stored in SecureStore on this device. Not bundled.
 * Never log the token. On first read, copy a legacy SQLite value into SecureStore,
 * read it back, and delete the SQLite row only when the copy matches.
 * If SecureStore and SQLite disagree, the SecureStore value is unverified:
 * try to delete it, and always return the SQLite value. A failed delete leaves
 * SQLite in place and must not return the SecureStore value on this read or the next.
 */
export async function getExtractorToken(): Promise<string | null> {
  let secureValue: string | null = null;
  let secureReadable = true;
  try {
    secureValue = normalizeToken(await secureGet(EXTRACTOR_TOKEN_SECURE_KEY));
  } catch {
    secureReadable = false;
  }
  const legacy = await readSqliteExtractorToken();
  if (!secureReadable) return legacy;

  if (secureValue && legacy && secureValue !== legacy) {
    await removeUnverifiedSecure();
    return legacy;
  }

  if (secureValue && legacy && secureValue === legacy) {
    try {
      await deleteSqliteExtractorToken();
    } catch {
      // SecureStore holds a verified copy. Keeping the SQLite row still works.
    }
    return secureValue;
  }

  if (secureValue) return secureValue;
  if (!legacy) return null;

  let readBack: string | null = null;
  try {
    await secureSet(EXTRACTOR_TOKEN_SECURE_KEY, legacy);
    readBack = normalizeToken(await secureGet(EXTRACTOR_TOKEN_SECURE_KEY));
  } catch {
    return legacy;
  }
  if (readBack !== legacy) {
    await removeUnverifiedSecure();
    return legacy;
  }

  try {
    await deleteSqliteExtractorToken();
  } catch {
    // SecureStore holds a verified copy. Keeping the SQLite row still works.
  }
  return legacy;
}

/** Writes SecureStore and deletes any SQLite copy. Null or blank clears both. */
export async function setExtractorToken(token: string | null): Promise<void> {
  const trimmed = normalizeToken(token);
  if (!trimmed) {
    await secureDelete(EXTRACTOR_TOKEN_SECURE_KEY);
    await deleteSqliteExtractorToken();
    return;
  }
  await secureSet(EXTRACTOR_TOKEN_SECURE_KEY, trimmed);
  await deleteSqliteExtractorToken();
}

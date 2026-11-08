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

/** User-entered extractor token. Stored only in this device's SQLite settings. Not bundled. */
const EXTRACTOR_TOKEN_KEY = 'extractor_device_token';

export async function getExtractorToken(): Promise<string | null> {
  const value = (await getSetting(EXTRACTOR_TOKEN_KEY))?.trim() ?? '';
  return value ? value : null;
}

export async function setExtractorToken(token: string | null): Promise<void> {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) {
    const db = await getDb();
    await db.runAsync(`DELETE FROM settings WHERE key = ?`, [EXTRACTOR_TOKEN_KEY]);
    return;
  }
  await setSetting(EXTRACTOR_TOKEN_KEY, trimmed);
}

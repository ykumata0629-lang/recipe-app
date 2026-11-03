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

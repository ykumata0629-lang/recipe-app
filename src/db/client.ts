import * as SQLite from 'expo-sqlite';

import { LATEST_VERSION, MIGRATIONS } from './schema';

const DB_NAME = 'recipes.db';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

/** Exported for tests. */
export async function migrate(
  db: Pick<SQLite.SQLiteDatabase, 'execAsync' | 'getFirstAsync'>,
): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON;');
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;

  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    await db.execAsync('BEGIN');
    try {
      await db.execAsync(m.sql);
      await db.execAsync(`PRAGMA user_version = ${m.version}`);
      await db.execAsync('COMMIT');
    } catch (e) {
      try {
        await db.execAsync('ROLLBACK');
      } catch {
        // Keep the migration error.
      }
      throw e;
    }
  }
}

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    const pending = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await migrate(db);
      return db;
    })();
    dbPromise = pending;
    // A failed open or migration must not stick until the app is killed.
    pending.catch(() => {
      if (dbPromise === pending) dbPromise = null;
    });
  }
  return dbPromise;
}

/** Reset cached connection (tests / hot reload). */
export function resetDbCache(): void {
  dbPromise = null;
}

export function getLatestSchemaVersion(): number {
  return LATEST_VERSION;
}

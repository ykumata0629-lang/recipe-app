/**
 * @jest-environment node
 */
import { migrate } from './client';
import { LATEST_VERSION } from './schema';

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { get(...params: unknown[]): unknown; all(): unknown[] };
    close(): void;
  };
};

function adapter() {
  const db = new DatabaseSync(':memory:');
  return {
    raw: db,
    async execAsync(sql: string) {
      db.exec(sql);
    },
    async getFirstAsync<T>(sql: string): Promise<T | null> {
      return (db.prepare(sql).get() as T) ?? null;
    },
  };
}

describe('migrate (real implementation)', () => {
  it('applies every migration once and is idempotent', async () => {
    const db = adapter();
    await migrate(db as never);
    await migrate(db as never);
    const row = db.raw.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(row.user_version).toBe(LATEST_VERSION);
    const indexes = (db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as {
      name: string;
    }[]).map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_recipe_tags_tag', 'idx_recipes_live_updated']));
    db.raw.close();
  });
});

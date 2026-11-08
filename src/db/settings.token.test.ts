/**
 * @jest-environment node
 */
import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';

import { getDb } from './client';
import { MIGRATIONS } from './schema';
import { getExtractorToken, setExtractorToken } from './settings';

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: jest.fn(),
}));

jest.mock('./client', () => ({
  getDb: jest.fn(),
}));

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(),
  secureSet: jest.fn(),
  secureDelete: jest.fn(),
}));

const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
    };
    close(): void;
  };
};

type Adapter = {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: unknown[]): Promise<void>;
  getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  close(): void;
};

function createAdapter(): Adapter {
  const db = new DatabaseSync(':memory:');
  const bind = (params?: unknown[]) => (params == null ? [] : params);
  return {
    async execAsync(sql: string) {
      db.exec(sql);
    },
    async runAsync(sql: string, params?: unknown[]) {
      db.prepare(sql).run(...bind(params));
    },
    async getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...bind(params)) as T[];
    },
    async getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null> {
      const row = db.prepare(sql).get(...bind(params));
      return (row as T) ?? null;
    },
    async withTransactionAsync(task: () => Promise<void>) {
      db.exec('BEGIN');
      try {
        await task();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

const getDbMock = getDb as jest.MockedFunction<typeof getDb>;
const secureGetMock = secureGet as jest.MockedFunction<typeof secureGet>;
const secureSetMock = secureSet as jest.MockedFunction<typeof secureSet>;
const secureDeleteMock = secureDelete as jest.MockedFunction<typeof secureDelete>;

const TOKEN = 'secret-token-value';
const SQLITE_KEY = 'extractor_device_token';
const SECURE_KEY = 'extractor_token';

async function migrate(db: Adapter): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON;');
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    await db.withTransactionAsync(async () => {
      await db.execAsync(migration.sql);
      await db.execAsync(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

let adapter: Adapter;
let memory: Map<string, string>;
let scriptedGets: Array<string | null>;
const consoleSpies: jest.SpiedFunction<(...args: unknown[]) => void>[] = [];

async function sqliteToken(): Promise<string | null> {
  const row = await adapter.getFirstAsync<{ value: string }>(
    `SELECT value FROM settings WHERE key = ?`,
    [SQLITE_KEY],
  );
  return row?.value ?? null;
}

async function insertSqliteToken(value: string): Promise<void> {
  await adapter.runAsync(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [SQLITE_KEY, value],
  );
}

beforeEach(async () => {
  adapter = createAdapter();
  await migrate(adapter);
  getDbMock.mockReset();
  getDbMock.mockImplementation(async () => adapter as never);

  memory = new Map();
  scriptedGets = [];
  secureGetMock.mockReset();
  secureSetMock.mockReset();
  secureDeleteMock.mockReset();
  secureGetMock.mockImplementation(async (key: string) => {
    if (scriptedGets.length > 0) return scriptedGets.shift() ?? null;
    return memory.get(key) ?? null;
  });
  secureSetMock.mockImplementation(async (key: string, value: string) => {
    memory.set(key, value);
  });
  secureDeleteMock.mockImplementation(async (key: string) => {
    memory.delete(key);
  });

  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    consoleSpies.push(jest.spyOn(console, method).mockImplementation(() => {}));
  }
});

afterEach(() => {
  for (const spy of consoleSpies) {
    expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
    spy.mockRestore();
  }
  consoleSpies.length = 0;
  adapter.close();
});

describe('extractor token in SecureStore', () => {
  it('migrates a SQLite token into SecureStore and deletes SQLite after a matching read-back', async () => {
    await insertSqliteToken(`  ${TOKEN}  `);

    const first = await getExtractorToken();
    expect(first).toBe(TOKEN);
    expect(memory.get(SECURE_KEY)).toBe(TOKEN);
    expect(secureSetMock).toHaveBeenCalledWith(SECURE_KEY, TOKEN);
    expect(await sqliteToken()).toBeNull();

    const second = await getExtractorToken();
    expect(second).toBe(TOKEN);
    expect(await sqliteToken()).toBeNull();
  });

  it('keeps the SQLite token when SecureStore write fails', async () => {
    await insertSqliteToken(TOKEN);
    secureSetMock.mockImplementation(async () => {
      throw new Error('secure-store-unavailable');
    });

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.has(SECURE_KEY)).toBe(false);
    expect(secureDeleteMock).not.toHaveBeenCalled();

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
  });

  it('keeps the SQLite token when the SecureStore read-back does not match', async () => {
    await insertSqliteToken(TOKEN);
    scriptedGets.push(null, 'not-the-token');

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.has(SECURE_KEY)).toBe(false);

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBeNull();
    expect(memory.get(SECURE_KEY)).toBe(TOKEN);
  });

  it('clears SecureStore and SQLite', async () => {
    await insertSqliteToken('legacy-token');
    await setExtractorToken(`  ${TOKEN}  `);
    expect(memory.get(SECURE_KEY)).toBe(TOKEN);
    expect(await sqliteToken()).toBeNull();
    expect(await getExtractorToken()).toBe(TOKEN);

    await insertSqliteToken('legacy-token');
    await setExtractorToken(null);
    expect(memory.has(SECURE_KEY)).toBe(false);
    expect(await sqliteToken()).toBeNull();
    expect(await getExtractorToken()).toBeNull();

    await insertSqliteToken(TOKEN);
    await setExtractorToken('   ');
    expect(memory.has(SECURE_KEY)).toBe(false);
    expect(await sqliteToken()).toBeNull();
  });

  it('prefers the SQLite token when a mismatched SecureStore value cannot be deleted', async () => {
    await insertSqliteToken(TOKEN);
    memory.set(SECURE_KEY, 'not-the-token');
    secureDeleteMock.mockImplementation(async () => {
      throw new Error('delete-failed');
    });

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.get(SECURE_KEY)).toBe('not-the-token');

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.get(SECURE_KEY)).toBe('not-the-token');
  });

  it('does not return an unverified SecureStore read-back when deleting it fails', async () => {
    await insertSqliteToken(TOKEN);
    scriptedGets.push(null, 'not-the-token');
    secureSetMock.mockImplementation(async (key: string) => {
      memory.set(key, 'not-the-token');
    });
    secureDeleteMock.mockImplementation(async () => {
      throw new Error('delete-failed');
    });

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);

    scriptedGets.length = 0;
    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.get(SECURE_KEY)).toBe('not-the-token');
  });

  it('rejects setExtractorToken when SecureStore write fails and keeps SQLite', async () => {
    await insertSqliteToken(TOKEN);
    secureSetMock.mockImplementation(async () => {
      throw new Error('secure-store-unavailable');
    });

    await expect(setExtractorToken('next-token')).rejects.toThrow('secure-store-unavailable');
    expect(await sqliteToken()).toBe(TOKEN);
    expect(memory.has(SECURE_KEY)).toBe(false);
  });

  it('keeps the SQLite token when SecureStore cannot be read', async () => {
    await insertSqliteToken(TOKEN);
    secureGetMock.mockImplementation(async () => {
      throw new Error('secure-store-unavailable');
    });

    await expect(getExtractorToken()).resolves.toBe(TOKEN);
    expect(await sqliteToken()).toBe(TOKEN);
    expect(secureSetMock).not.toHaveBeenCalled();
    expect(secureDeleteMock).not.toHaveBeenCalled();
  });
});

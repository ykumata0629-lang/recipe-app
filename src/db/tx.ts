import { getDb } from './client';

type Db = Awaited<ReturnType<typeof getDb>>;

/**
 * All writes share one SQLite connection. A manual BEGIN on that connection
 * would swallow any other write issued meanwhile (or fail with "cannot start a
 * transaction within a transaction"). Every write transaction goes through
 * this queue so only one runs at a time.
 */
let queue: Promise<unknown> = Promise.resolve();

export function withWriteTransaction<T>(task: (db: Db) => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const db = await getDb();
    await db.execAsync('BEGIN');
    try {
      const result = await task(db);
      await db.execAsync('COMMIT');
      return result;
    } catch (error) {
      try {
        await db.execAsync('ROLLBACK');
      } catch {
        // Keep the original error; a failed ROLLBACK would hide it.
      }
      throw error;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

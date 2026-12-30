import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';

import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import { startFailureNotice } from './videoAnalyzeNotice';
import {
  clearVideoAnalyzeSession,
  flushVideoAnalyzeSessionStore,
  forgetVideoAnalyzeSessionMemoryForTests,
  hydrateVideoAnalyzeSession,
  isSessionResumable,
  putVideoAnalyzeSession,
  readVideoAnalyzePersistNotice,
  readVideoAnalyzeSession,
  VIDEO_ANALYZE_PERSIST_NOTICE,
  type VideoAnalyzeSession,
} from './videoAnalyzeSession';

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

const secureGetMock = jest.mocked(secureGet);
const secureSetMock = jest.mocked(secureSet);
const secureDeleteMock = jest.mocked(secureDelete);
const store = new Map<string, string>();

const NOW = Date.parse('2026-06-02T00:00:00.000Z');

function session(overrides: Partial<VideoAnalyzeSession> = {}): VideoAnalyzeSession {
  return {
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: '2026-06-01T00:00:00.000Z',
    clips: [{ start: 0, end: 30, handle: 'interactionOk1', status: 'in_progress' }],
    ...overrides,
  };
}

describe('videoAnalyzeSession', () => {
  beforeEach(() => {
    store.clear();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
  });

  afterEach(async () => {
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
  });

  it('replaces the previous session and keeps only clip ids, not observations or secrets', () => {
    putVideoAnalyzeSession(session());
    putVideoAnalyzeSession(
      session({
        videoId: 'abcdefghijk',
        clips: [{ start: 0, end: 10, handle: null, status: 'unpolled' }],
      }),
    );
    const stored = readVideoAnalyzeSession();
    expect(stored?.videoId).toBe('abcdefghijk');
    expect(stored?.clips).toEqual([{ start: 0, end: 10, handle: null, status: 'unpolled' }]);
    expect(JSON.stringify(stored).includes('observations')).toBe(false);
    expect(JSON.stringify(stored)).not.toMatch(/token|apiKey|AIza/i);
    clearVideoAnalyzeSession();
    expect(readVideoAnalyzeSession()).toBeNull();
  });

  it('is resumable within 24h when a clip can be polled again', () => {
    expect(isSessionResumable(session(), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, handle: 'interactionOk1', status: 'completed' }] }), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, handle: 'interactionOk1', status: 'unpolled' }] }), NOW)).toBe(true);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, handle: 'interactionOk1', status: 'failed' }] }), NOW)).toBe(false);
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, handle: 'interactionOk1', status: 'cancelled' }] }), NOW)).toBe(false);
    // Resume never calls start, so a session with only unstarted clips is not resumable.
    expect(isSessionResumable(session({ clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }] }), NOW)).toBe(false);
    expect(
      isSessionResumable(
        session({
          clips: [
            { start: 0, end: 30, handle: 'interactionOk1', status: 'failed' },
            { start: 30, end: 60, handle: null, status: 'unpolled' },
          ],
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isSessionResumable(
        session({
          clips: [{ start: 0, end: 30, handle: null, status: 'failed' }],
        }),
        NOW,
      ),
    ).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW - SESSION_TTL_MS).toISOString() }), NOW)).toBe(true);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW - SESSION_TTL_MS - 1).toISOString() }), NOW)).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: 'not-a-date' }), NOW)).toBe(false);
    expect(isSessionResumable(session({ createdAtIso: new Date(NOW + 1000).toISOString() }), NOW)).toBe(false);
  });

  it('copies duration, description, and duration_unknown without raw model output', () => {
    putVideoAnalyzeSession(
      session({
        durationSec: null,
        warning: 'duration_unknown',
        description: {
          lines: [{ name: '架空塩', amountText: '少々', group: null }],
          meta: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
        },
      }),
    );
    const stored = readVideoAnalyzeSession();
    expect(stored?.durationSec).toBeNull();
    expect(stored?.warning).toBe('duration_unknown');
    expect(stored?.description?.lines).toEqual([{ name: '架空塩', amountText: '少々', group: null }]);
    expect(stored?.description?.meta.expiresAt).toBe('2026-07-01T00:00:00.000Z');
    expect(JSON.stringify(stored)).not.toMatch(/candidates|apiKey|Bearer/i);
  });
});

describe('videoAnalyzeSession persistence', () => {
  const secretHandle = 'persist-handle-not-for-logs';

  beforeEach(() => {
    store.clear();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
  });

  afterEach(async () => {
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    jest.restoreAllMocks();
  });

  function fresh(overrides: Partial<VideoAnalyzeSession> = {}): VideoAnalyzeSession {
    return session({
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: secretHandle, status: 'in_progress' }],
      ...overrides,
    });
  }

  function savedBlob(): string {
    const blobs = [...store.values()];
    return blobs[0] ?? '';
  }

  it('round-trips a resumable session and drops token, observations, and logs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => undefined),
    );
    const createdAtIso = new Date().toISOString();
    putVideoAnalyzeSession(
      fresh({
        createdAtIso,
        durationSec: null,
        warning: 'duration_unknown',
        description: {
          lines: [{ name: '架空塩', amountText: '少々', group: null }],
          meta: { retrievedAt: createdAtIso, expiresAt: null },
        },
      }),
    );
    await flushVideoAnalyzeSessionStore();
    expect(readVideoAnalyzeSession()?.description?.lines[0]?.name).toBe('架空塩');
    const key = secureSetMock.mock.calls.at(-1)?.[0] ?? '';
    expect(key.includes(secretHandle)).toBe(false);
    expect(savedBlob().includes('架空塩')).toBe(false);
    const poisoned = JSON.parse(savedBlob()) as Record<string, unknown>;
    poisoned.token = 'device-token-secret';
    poisoned.observations = [{ text: 'model text' }];
    store.set(key, JSON.stringify(poisoned));
    forgetVideoAnalyzeSessionMemoryForTests();

    const hydrated = await hydrateVideoAnalyzeSession();
    const blob = JSON.stringify(hydrated);
    expect(hydrated?.videoId).toBe('dQw4w9WgXcQ');
    expect(hydrated?.durationSec).toBeNull();
    expect(hydrated?.warning).toBe('duration_unknown');
    expect(hydrated?.description).toBeUndefined();
    expect(hydrated?.clips[0]?.status).toBe('in_progress');
    expect(hydrated?.clips[0]?.handle === secretHandle).toBe(true);
    expect(blob.includes('device-token-secret')).toBe(false);
    expect(blob.includes('observations')).toBe(false);
    expect(blob.includes('model text')).toBe(false);

    let leaked = false;
    for (const spy of spies) {
      for (const args of spy.mock.calls) {
        const text = args.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
        if (text.includes(secretHandle) || text.includes('device-token-secret')) leaked = true;
      }
    }
    expect(leaked).toBe(false);
  });

  it('deletes an expired record and does not resume it', async () => {
    const created = Date.now() - 60_000;
    putVideoAnalyzeSession(fresh({ createdAtIso: new Date(created).toISOString() }));
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();

    const still = await hydrateVideoAnalyzeSession(created + SESSION_TTL_MS);
    expect(still?.videoId).toBe('dQw4w9WgXcQ');
    forgetVideoAnalyzeSessionMemoryForTests();

    const expired = await hydrateVideoAnalyzeSession(created + SESSION_TTL_MS + 1);
    expect(expired).toBeNull();
    expect(readVideoAnalyzeSession()).toBeNull();
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('clears storage on clear, replacement, and a never-resumable failure', async () => {
    putVideoAnalyzeSession(fresh());
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(1);

    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    expect(await hydrateVideoAnalyzeSession()).toBeNull();
    expect(store.size).toBe(0);

    putVideoAnalyzeSession(fresh({ videoId: 'abcdefghijk' }));
    await flushVideoAnalyzeSessionStore();
    putVideoAnalyzeSession(
      fresh({
        videoId: 'bcdefghijkl',
        clips: [{ start: 4, end: 20, handle: 'replacement-handle', status: 'unpolled' }],
      }),
    );
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    expect((await hydrateVideoAnalyzeSession())?.videoId).toBe('bcdefghijkl');

    putVideoAnalyzeSession(
      fresh({
        clips: [{ start: 0, end: 30, handle: secretHandle, status: 'failed' }],
      }),
    );
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
    expect(savedBlob().includes(secretHandle)).toBe(false);
  });

  it('keeps memory when the store fails and does not hydrate a record that failed to clear', async () => {
    secureSetMock.mockImplementation(async () => {
      throw new Error('store-full');
    });
    putVideoAnalyzeSession(fresh({ videoId: 'abcdefghijk' }));
    await flushVideoAnalyzeSessionStore();
    expect(readVideoAnalyzeSession()?.videoId).toBe('abcdefghijk');

    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    putVideoAnalyzeSession(fresh());
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(1);

    secureDeleteMock.mockImplementation(async () => {
      throw new Error('store-locked');
    });
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    expect(readVideoAnalyzeSession()).toBeNull();
    expect(store.size).toBe(1);
    expect(await hydrateVideoAnalyzeSession()).toBeNull();

    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    expect(store.size).toBe(0);
  });

  it('stores eight clips under a 2048-byte cap and keeps description in memory', async () => {
    const handle = 'h'.repeat(200);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      if (value.length > 2048) throw new Error('over-cap');
      store.set(key, value);
    });
    const createdAtIso = new Date().toISOString();
    putVideoAnalyzeSession(
      fresh({
        createdAtIso,
        durationSec: 1440,
        warning: 'duration_unknown',
        description: {
          lines: [{ name: 'description-line-not-stored', amountText: 'x'.repeat(400), group: null }],
          meta: { retrievedAt: createdAtIso, expiresAt: null },
        },
        clips: Array.from({ length: 8 }, (_, index) => ({
          start: index * 180,
          end: index * 180 + 170,
          handle,
          status: 'in_progress' as const,
        })),
      }),
    );
    await flushVideoAnalyzeSessionStore();
    expect(readVideoAnalyzePersistNotice()).toBeNull();
    expect(readVideoAnalyzeSession()?.description?.lines[0]?.name).toBe('description-line-not-stored');
    expect(store.size).toBeGreaterThan(0);
    for (const value of store.values()) {
      expect(value.length).toBeLessThanOrEqual(2048);
      expect(value.includes('description-line-not-stored')).toBe(false);
    }
    forgetVideoAnalyzeSessionMemoryForTests();
    const hydrated = await hydrateVideoAnalyzeSession();
    expect(hydrated?.clips).toHaveLength(8);
    expect(hydrated?.clips.every((clip) => clip.handle === handle && clip.status === 'in_progress')).toBe(true);
    expect(hydrated?.durationSec).toBe(1440);
    expect(hydrated?.warning).toBe('duration_unknown');
    expect(hydrated?.description).toBeUndefined();
    expect(hydrated?.sourceUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  it('round-trips an allowlisted clip reason and drops any other reason', async () => {
    const createdAtIso = new Date().toISOString();
    putVideoAnalyzeSession(
      fresh({
        createdAtIso,
        clips: [
          { start: 0, end: 30, handle: secretHandle, status: 'failed', reason: 'gemini_failed' },
          { start: 30, end: 60, handle: 'open-handle', status: 'in_progress' },
        ],
      }),
    );
    await flushVideoAnalyzeSessionStore();
    const stored = savedBlob();
    expect(stored.length).toBeLessThanOrEqual(2048);
    expect(stored.includes('gemini_failed')).toBe(true);
    forgetVideoAnalyzeSessionMemoryForTests();
    const hydrated = await hydrateVideoAnalyzeSession();
    expect(hydrated?.clips[0]).toMatchObject({ status: 'failed', reason: 'gemini_failed', handle: secretHandle });
    expect(hydrated?.clips[1]?.reason).toBeUndefined();

    const key = [...store.keys()][0];
    const parsed = JSON.parse(store.get(key ?? '') ?? '{}') as { clips: Record<string, unknown>[] };
    parsed.clips[0]!.reason = 'see https://leak.example/secret message';
    parsed.clips[1]!.reason = 'please_retry';
    store.set(key ?? '', JSON.stringify(parsed));
    forgetVideoAnalyzeSessionMemoryForTests();
    const rejected = await hydrateVideoAnalyzeSession();
    expect(rejected?.clips[0]).toMatchObject({ status: 'failed', handle: secretHandle });
    expect(rejected?.clips[0]?.reason).toBeUndefined();
    expect(rejected?.clips[1]?.reason).toBeUndefined();
    expect(JSON.stringify(rejected).includes('leak.example')).toBe(false);
    expect(JSON.stringify(rejected).includes('please_retry')).toBe(false);
  });

  it('keeps a user-visible notice when the store rejects the session', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => undefined),
    );
    const secret = 'persist-rejected-value';
    secureSetMock.mockImplementation(async () => {
      throw new Error(secret);
    });
    putVideoAnalyzeSession(fresh({ videoId: 'abcdefghijk' }));
    await flushVideoAnalyzeSessionStore();
    expect(readVideoAnalyzeSession()?.videoId).toBe('abcdefghijk');
    expect(readVideoAnalyzePersistNotice()).toBe(VIDEO_ANALYZE_PERSIST_NOTICE);
    expect(VIDEO_ANALYZE_PERSIST_NOTICE.includes(secret)).toBe(false);
    let leaked = false;
    for (const spy of spies) {
      for (const args of spy.mock.calls) {
        const text = args.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
        if (text.includes(secret)) leaked = true;
      }
    }
    expect(leaked).toBe(false);
  });

  it('round-trips a start notice as a short code and drops free text', async () => {
    const createdAtIso = new Date().toISOString();
    const notice = startFailureNotice('rate_limited', 1, 4, true);
    const handle = 'h'.repeat(400);
    putVideoAnalyzeSession(
      fresh({
        createdAtIso,
        durationSec: 80,
        notice,
        clips: [0, 1, 2, 3].map((index) => ({
          start: index * 20,
          end: index * 20 + 20,
          handle,
          status: 'in_progress' as const,
        })),
      }),
    );
    await flushVideoAnalyzeSessionStore();
    const values = [...store.values()];
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value.length).toBeLessThanOrEqual(2048);
      expect(value.includes('解析回数の上限')).toBe(false);
    }
    const blob = values.join('\n');
    expect(blob.includes('"k":"rl"')).toBe(true);
    expect(blob.includes(handle)).toBe(true);
    expect(blob.includes('解析回数の上限')).toBe(false);
    forgetVideoAnalyzeSessionMemoryForTests();
    const hydrated = await hydrateVideoAnalyzeSession();
    expect(hydrated?.notice).toBe(notice);
    expect(hydrated?.clips.every((clip) => clip.handle === handle)).toBe(true);

    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    store.clear();
    putVideoAnalyzeSession(
      fresh({
        createdAtIso: new Date().toISOString(),
        notice: 'free text https://leak.example/secret',
      }),
    );
    await flushVideoAnalyzeSessionStore();
    expect([...store.values()].join('\n').includes('leak.example')).toBe(false);
    forgetVideoAnalyzeSessionMemoryForTests();
    const dropped = await hydrateVideoAnalyzeSession();
    expect(dropped?.notice).toBeUndefined();
    expect(dropped?.clips[0]?.handle).toBe(secretHandle);
  });

  it('drops the notice before a four-clip record exceeds 2048 bytes', async () => {
    const handle = 'h'.repeat(500);
    const notice = startFailureNotice('quota_exhausted', 3, 4, true);
    let droppedAt: number | null = null;
    for (let extra = 1400; extra <= 2200; extra += 10) {
      clearVideoAnalyzeSession();
      await flushVideoAnalyzeSessionStore();
      store.clear();
      putVideoAnalyzeSession({
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: `https://www.youtube.com/watch?v=dQw4w9WgXcQ&x=${'a'.repeat(extra)}`,
        createdAtIso: new Date().toISOString(),
        notice,
        durationSec: 80,
        clips: [0, 1, 2, 3].map((index) => ({
          start: index * 20,
          end: index * 20 + 20,
          handle,
          status: 'in_progress' as const,
        })),
      });
      await flushVideoAnalyzeSessionStore();
      const values = [...store.values()];
      for (const value of values) expect(value.length).toBeLessThanOrEqual(2048);
      forgetVideoAnalyzeSessionMemoryForTests();
      const hydrated = await hydrateVideoAnalyzeSession();
      const keptHandles = hydrated?.clips.every((clip) => clip.handle === handle) === true;
      if (keptHandles && hydrated?.notice == null && values.length > 0) {
        droppedAt = extra;
        expect(values.join('\n').includes('Gemini')).toBe(false);
        break;
      }
    }
    expect(droppedAt).not.toBeNull();
  });

  it('round-trips a YouTube title and still reads a stored session that has no title', async () => {
    const createdAtIso = new Date().toISOString();
    putVideoAnalyzeSession(fresh({ createdAtIso, title: '  星空シチュー  ' }));
    await flushVideoAnalyzeSessionStore();
    expect(savedBlob()).toContain('星空シチュー');
    forgetVideoAnalyzeSessionMemoryForTests();
    const hydrated = await hydrateVideoAnalyzeSession();
    expect(hydrated?.title).toBe('星空シチュー');
    expect(hydrated?.clips[0]?.handle).toBe(secretHandle);

    const key = [...store.keys()][0];
    expect(key).toBeTruthy();
    const old = JSON.parse(savedBlob()) as Record<string, unknown>;
    delete old.title;
    store.set(key!, JSON.stringify(old));
    forgetVideoAnalyzeSessionMemoryForTests();
    const legacy = await hydrateVideoAnalyzeSession();
    expect(legacy?.title).toBeUndefined();
    expect(legacy?.videoId).toBe('dQw4w9WgXcQ');
    expect(legacy?.clips[0]?.status).toBe('in_progress');
  });
});

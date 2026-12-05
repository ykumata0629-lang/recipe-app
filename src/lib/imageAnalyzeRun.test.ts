import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';

import {
  resetImageAnalysisForTests,
  startImageAnalysis,
  type ImageAnalyzeCaller,
} from './imageAnalyzeRun';
import {
  flushImageAnalyzeSessionStore,
  IMAGE_ANALYZE_SESSION_KEY,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  resetImageAnalyzeSessionMemoryForTests,
} from './imageAnalyzeSession';
import { IMAGE_PHOTOS_AGAIN_MESSAGE, IMAGE_RESULT_GONE_MESSAGE, PHOTO_DAILY_LIMIT_MESSAGE } from './imageImport/messages';
import type { ImageJpegPayload } from './imageImport/types';
import { clearImageReviewSession, readImageReviewSession } from './imageReviewStore';

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

const secureGetMock = jest.mocked(secureGet);
const secureSetMock = jest.mocked(secureSet);
const secureDeleteMock = jest.mocked(secureDelete);
const store = new Map<string, string>();

const HANDLE = 'aaa.bbb.ccc';
const FALLBACK = 'ddd.eee.fff';
const SECRET = 'ZZIMAGEBYTESZZ';
const NOW = () => Date.now();

function jpeg(): ImageJpegPayload[] {
  return [{ mimeType: 'image/jpeg', data: SECRET }];
}

function recipe() {
  return {
    title: '肉じゃが',
    servingsText: null,
    servings: null,
    ingredients: [{ name: '牛肉', amountText: null, group: null, note: null, imageIndex: 0 }],
    steps: [{ heading: '下ごしらえ', text: '切る', imageIndex: 0 }],
    uncertain: ['肉の種類'],
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

describe('startImageAnalysis', () => {
  const sleeps: (() => void)[] = [];

  beforeEach(async () => {
    store.clear();
    sleeps.splice(0, sleeps.length);
    resetImageAnalysisForTests();
    resetImageAnalyzeSessionMemoryForTests();
    clearImageReviewSession();
    await flushImageAnalyzeSessionStore();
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
    for (const release of sleeps.splice(0, sleeps.length)) release();
    resetImageAnalysisForTests();
    await flushImageAnalyzeSessionStore();
  });

  function harness(client: ImageAnalyzeCaller, images: ImageJpegPayload[] | null, mode: 'fresh' | 'resume' = 'fresh') {
    return startImageAnalysis({
      token: 'device-token',
      images,
      client,
      mode,
      nowMs: NOW,
      pollIntervalMs: 8_000,
      sleep: () =>
        new Promise<void>((resolve) => {
          sleeps.push(resolve);
        }),
    });
  }

  it('keeps completed recipes before any further poll and stores no image bytes', async () => {
    const images = jpeg();
    let statusCalls = 0;
    const client: ImageAnalyzeCaller = {
      start: async () => ({ ok: true, handle: HANDLE, model: 'primary' }),
      status: async () => {
        statusCalls += 1;
        if (statusCalls > 1) throw new Error('polled after completed');
        return { ok: true, status: 'completed', recipes: [recipe()], model: 'primary', modelId: 'magazine-model-id' };
      },
    };
    const result = await harness(client, images);
    expect(result).toMatchObject({ type: 'review', recipeCount: 1 });
    expect(statusCalls).toBe(1);
    expect(images[0]!.data).toBe('');
    if (result.type !== 'review') return;
    expect(readImageReviewSession(result.reviewId)?.recipes[0]?.title).toBe('肉じゃが');
    await flushImageAnalyzeSessionStore();
    const raw = store.get(IMAGE_ANALYZE_SESSION_KEY) ?? '';
    expect(raw).toContain('肉じゃが');
    expect(raw).not.toContain(SECRET);
  });

  it('calls fallbackOf once when fallback is available and keeps polling after 409', async () => {
    const images = jpeg();
    const starts: { fallbackOf?: string }[] = [];
    const statuses = [
      { ok: true as const, status: 'in_progress' as const, fallbackAvailable: true },
      { ok: true as const, status: 'in_progress' as const, fallbackAvailable: true },
      { ok: true as const, status: 'completed' as const, recipes: [recipe()], model: 'primary' as const, modelId: 'm' },
    ];
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        starts.push({ ...(input.fallbackOf ? { fallbackOf: input.fallbackOf } : {}) });
        if (input.fallbackOf) return { ok: false, code: 'fallback_used', message: 'https://secret.example' };
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async () => {
        const next = statuses.shift();
        if (!next) throw new Error('extra status');
        return next;
      },
    };
    const pending = harness(client, images);
    await until(() => starts.length === 2 && sleeps.length >= 1);
    expect(starts[1]?.fallbackOf).toBe(HANDLE);
    sleeps.shift()?.();
    await until(() => sleeps.length >= 1);
    expect(starts).toHaveLength(2);
    sleeps.shift()?.();
    const result = await pending;
    expect(result.type).toBe('review');
    expect(starts).toHaveLength(2);
  });

  it('switches to the fallback handle once', async () => {
    const images = jpeg();
    const seen: string[] = [];
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (input.fallbackOf) return { ok: true, handle: FALLBACK, model: 'fallback' };
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async (input) => {
        seen.push(input.handle);
        if (input.handle === HANDLE) return { ok: true, status: 'in_progress', fallbackAvailable: true };
        return { ok: true, status: 'completed', recipes: [recipe()], model: 'fallback', modelId: 'fallback-model' };
      },
    };
    const pending = harness(client, images);
    await until(() => sleeps.length >= 1 && seen.includes(FALLBACK) === false && seen.length >= 1);
    sleeps.shift()?.();
    const result = await pending;
    expect(seen[0]).toBe(HANDLE);
    expect(seen).toContain(FALLBACK);
    expect(result).toMatchObject({ type: 'review' });
    const session = readImageAnalyzeSession();
    expect(session?.handle).toBe(FALLBACK);
    expect(session?.fallbackUsed).toBe(true);
  });

  it('uses the separate photo limit when fallback start is rate limited', async () => {
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (input.fallbackOf) return { ok: false, code: 'rate_limited', message: 'https://secret.example/tok' };
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async () => ({ ok: true, status: 'in_progress', fallbackAvailable: true }),
    };
    const result = await harness(client, jpeg());
    expect(result).toEqual({ type: 'error', message: PHOTO_DAILY_LIMIT_MESSAGE, canResume: true });
    expect(result.type === 'error' && result.message.includes('http')).toBe(false);
    expect(readImageAnalyzeSession()?.fallbackUsed).toBe(true);
  });

  it('returns the fixed 410 message and does not keep polling', async () => {
    let calls = 0;
    const client: ImageAnalyzeCaller = {
      start: async () => ({ ok: true, handle: HANDLE, model: 'primary' }),
      status: async () => {
        calls += 1;
        return { ok: false, code: 'result_gone', message: 'https://secret.example' };
      },
    };
    const result = await harness(client, jpeg());
    expect(result).toEqual({ type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false });
    expect(calls).toBe(1);
    expect(readImageAnalyzeSession()).toBeNull();
  });

  it('does not start a fallback when the photos are gone', async () => {
    putImageAnalyzeSession({
      handle: HANDLE,
      issuedAtIso: new Date().toISOString(),
      role: 'primary',
      modelId: '',
      pageCount: 1,
      fallbackUsed: false,
      status: 'in_progress',
    });
    const starts: unknown[] = [];
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        starts.push(input);
        return { ok: true, handle: FALLBACK, model: 'fallback' };
      },
      status: async () => ({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true }),
    };
    const result = await harness(client, null, 'resume');
    expect(starts).toEqual([]);
    expect(result).toEqual({ type: 'failed', message: IMAGE_PHOTOS_AGAIN_MESSAGE, canResume: false });
  });

  it('opens a stored completed result without another status call', async () => {
    putImageAnalyzeSession({
      handle: HANDLE,
      issuedAtIso: new Date().toISOString(),
      role: 'primary',
      modelId: 'magazine-model-id',
      pageCount: 1,
      fallbackUsed: false,
      status: 'completed',
      recipes: [recipe()],
    });
    let calls = 0;
    const client: ImageAnalyzeCaller = {
      start: async () => ({ ok: false, code: 'gemini_failed', message: 'no' }),
      status: async () => {
        calls += 1;
        return { ok: false, code: 'result_gone', message: 'gone' };
      },
    };
    const result = await harness(client, null, 'resume');
    expect(calls).toBe(0);
    expect(result.type).toBe('review');
  });
});

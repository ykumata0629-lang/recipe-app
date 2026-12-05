import { createHash } from 'crypto';

import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';

import {
  discardImageAnalysisResult,
  registerImageAnalysisListener,
  resetImageAnalysisForTests,
  retainImageAnalysisResult,
  revokeImageAnalysisConsent,
  startImageAnalysis,
  type ImageAnalysisResult,
  type ImageAnalyzeCaller,
  type ImageConsentValue,
} from './imageAnalyzeRun';
import {
  flushImageAnalyzeSessionStore,
  forgetImageAnalyzeSessionMemoryForTests,
  hydrateImageAnalyzeSession,
  IMAGE_ANALYZE_SESSION_KEY,
  isUnopenedImageResult,
  markImageResultOpened,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  resetImageAnalyzeSessionMemoryForTests,
} from './imageAnalyzeSession';
import {
  IMAGE_CONSENT_DECLINED_MESSAGE,
  IMAGE_NO_RECIPE_MESSAGE,
  IMAGE_PHOTOS_AGAIN_MESSAGE,
  IMAGE_RESULT_GONE_MESSAGE,
  IMAGE_UNOPENED_RESULT_MESSAGE,
  PHOTO_DAILY_LIMIT_MESSAGE,
} from './imageImport/messages';
import { hashExtractorToken } from './imageImport/tokenHash';
import type { ImageJpegPayload } from './imageImport/types';
import { clearImageReviewSession, readImageReviewSession } from './imageReviewStore';

jest.mock('expo-crypto', () => {
  const { createHash: sha256 } = require('crypto') as typeof import('crypto');
  return {
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    digestStringAsync: async (_algorithm: string, data: string) =>
      sha256('sha256').update(data, 'utf8').digest('hex'),
  };
});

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

  function harness(
    client: ImageAnalyzeCaller,
    images: ImageJpegPayload[] | null,
    mode: 'fresh' | 'resume' = 'fresh',
    readConsent: () => Promise<ImageConsentValue> = async () => 'granted',
    token = 'device-token',
  ) {
    return startImageAnalysis({
      token,
      images,
      client,
      mode,
      readConsent,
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
    expect(raw).not.toContain('device-token');
    expect(raw).toContain(createHash('sha256').update('device-token', 'utf8').digest('hex'));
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
      tokenHash: await hashExtractorToken('device-token'),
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

  it('does not start a fallback after consent is revoked mid-run', async () => {
    const images = jpeg();
    const starts: { fallbackOf?: string }[] = [];
    let statuses = 0;
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        starts.push({ ...(input.fallbackOf ? { fallbackOf: input.fallbackOf } : {}) });
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async () => {
        statuses += 1;
        if (statuses === 1) return { ok: true, status: 'in_progress', fallbackAvailable: false };
        if (statuses === 2) return { ok: true, status: 'in_progress', fallbackAvailable: true };
        return { ok: true, status: 'completed', recipes: [recipe()], model: 'primary', modelId: 'm' };
      },
    };
    const pending = harness(client, images, 'fresh', async () => 'granted');
    await until(() => sleeps.length >= 1 && statuses >= 1);
    revokeImageAnalysisConsent();
    expect(images[0]!.data).toBe('');
    sleeps.shift()?.();
    await until(() => statuses >= 2 && sleeps.length >= 1);
    expect(starts).toEqual([{}]);
    sleeps.shift()?.();
    const result = await pending;
    expect(result.type).toBe('review');
    expect(starts.some((item) => item.fallbackOf)).toBe(false);
  });

  it('does not start when consent is withdrawn before a fallback, even if bytes remain', async () => {
    const images = jpeg();
    let consent: ImageConsentValue = 'granted';
    const starts: { fallbackOf?: string }[] = [];
    let statuses = 0;
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        starts.push({ ...(input.fallbackOf ? { fallbackOf: input.fallbackOf } : {}) });
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async () => {
        statuses += 1;
        if (statuses === 1) return { ok: true, status: 'in_progress', fallbackAvailable: false };
        if (statuses === 2) return { ok: true, status: 'in_progress', fallbackAvailable: true };
        return { ok: true, status: 'completed', recipes: [recipe()], model: 'primary', modelId: 'm' };
      },
    };
    const pending = harness(client, images, 'fresh', async () => consent);
    await until(() => sleeps.length >= 1 && statuses >= 1);
    consent = null;
    sleeps.shift()?.();
    await until(() => statuses >= 2 && sleeps.length >= 1);
    expect(starts.map((item) => item.fallbackOf)).toEqual([undefined]);
    sleeps.shift()?.();
    const result = await pending;
    expect(result.type).toBe('review');
    expect(images[0]!.data).toBe('');
  });

  it('does not start after revoke and then resume', async () => {
    const images = jpeg();
    const client: ImageAnalyzeCaller = {
      start: async () => ({ ok: true, handle: HANDLE, model: 'primary' }),
      status: async () => ({ ok: false, code: 'timeout', message: '写真の解析がタイムアウトしました' }),
    };
    const first = await harness(client, images);
    expect(first).toMatchObject({ type: 'error', canResume: true });
    expect(images[0]!.data).toBe(SECRET);
    revokeImageAnalysisConsent();
    const resumeStarts: string[] = [];
    const resumeClient: ImageAnalyzeCaller = {
      start: async () => {
        resumeStarts.push('start');
        return { ok: true, handle: FALLBACK, model: 'fallback' };
      },
      status: async () => ({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true }),
    };
    const second = await harness(resumeClient, null, 'resume', async () => null);
    expect(resumeStarts).toEqual([]);
    expect(second).toEqual({ type: 'error', message: IMAGE_CONSENT_DECLINED_MESSAGE, canResume: false });
    expect(readImageAnalyzeSession()).toBeNull();
  });

  it('keeps jpeg bytes for a same-process resume after a timeout', async () => {
    const images = jpeg();
    let phase: 'first' | 'resume' = 'first';
    const fallbackPayloads: string[] = [];
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (input.fallbackOf) {
          fallbackPayloads.push(input.images[0]?.data ?? '');
          return { ok: true, handle: FALLBACK, model: 'fallback' };
        }
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async (input) => {
        if (phase === 'first') return { ok: false, code: 'timeout', message: '写真の解析がタイムアウトしました' };
        if (input.handle === FALLBACK) {
          return { ok: true, status: 'completed', recipes: [recipe()], model: 'fallback', modelId: 'm' };
        }
        return { ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true };
      },
    };
    const first = await harness(client, images);
    expect(first).toMatchObject({ type: 'error', canResume: true });
    expect(images[0]!.data).toBe(SECRET);
    expect(readImageAnalyzeSession()?.handle).toBe(HANDLE);
    phase = 'resume';
    const pending = harness(client, null, 'resume');
    await until(() => fallbackPayloads.length === 1 && sleeps.length >= 1);
    expect(fallbackPayloads).toEqual([SECRET]);
    sleeps.shift()?.();
    const result = await pending;
    expect(result.type).toBe('review');
    expect(images[0]!.data).toBe('');
  });

  it.each(['timeout', 'extractor_unreachable', 'extractor_bad_response'])(
    'keeps the handle and bytes when fallbackOf fails with %s',
    async (code) => {
      const images = jpeg();
      const client: ImageAnalyzeCaller = {
        start: async (input) => {
          if (input.fallbackOf) return { ok: false, code, message: 'https://secret.example' };
          return { ok: true, handle: HANDLE, model: 'primary' };
        },
        status: async () => ({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true }),
      };
      secureDeleteMock.mockClear();
      const result = await harness(client, images);
      expect(result).toMatchObject({ type: 'error', canResume: true });
      expect(result.type === 'error' && result.message.includes('http')).toBe(false);
      const session = readImageAnalyzeSession();
      expect(session?.handle).toBe(HANDLE);
      expect(session?.fallbackUsed).toBe(false);
      expect(images[0]!.data).toBe(SECRET);
      expect(secureDeleteMock).not.toHaveBeenCalled();
    },
  );

  it('clears only after a later fallbackOf returns fallback_used', async () => {
    const images = jpeg();
    let fallbacks = 0;
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (!input.fallbackOf) return { ok: true, handle: HANDLE, model: 'primary' };
        fallbacks += 1;
        if (fallbacks === 1) return { ok: false, code: 'timeout', message: 'https://secret.example' };
        return { ok: false, code: 'fallback_used', message: 'https://secret.example/again' };
      },
      status: async () => ({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true }),
    };
    const first = await harness(client, images);
    expect(first).toMatchObject({ canResume: true });
    expect(readImageAnalyzeSession()?.handle).toBe(HANDLE);
    expect(readImageAnalyzeSession()?.fallbackUsed).toBe(false);
    expect(images[0]!.data).toBe(SECRET);
    const second = await harness(client, null, 'resume');
    expect(second).toEqual({ type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false });
    expect(readImageAnalyzeSession()).toBeNull();
    expect(images[0]!.data).toBe('');
    expect(fallbacks).toBe(2);
  });

  it('clears after a definitive fallback start failure', async () => {
    const images = jpeg();
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (input.fallbackOf) return { ok: false, code: 'gemini_failed', message: 'https://secret.example' };
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async () => ({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true }),
    };
    const result = await harness(client, images);
    expect(result).toEqual({ type: 'failed', message: '写真の解析に失敗しました', canResume: false });
    expect(readImageAnalyzeSession()).toBeNull();
    expect(images[0]!.data).toBe('');
  });

  it('stores the fallback handle before the primary handle is dropped', async () => {
    const order: string[] = [];
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
      order.push(`set:${JSON.parse(value).handle as string}`);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      order.push('delete');
      store.delete(key);
    });
    const images = jpeg();
    const client: ImageAnalyzeCaller = {
      start: async (input) => {
        if (input.fallbackOf) return { ok: true, handle: FALLBACK, model: 'fallback' };
        return { ok: true, handle: HANDLE, model: 'primary' };
      },
      status: async (input) => {
        if (input.handle === HANDLE) return { ok: true, status: 'in_progress', fallbackAvailable: true };
        return { ok: true, status: 'completed', recipes: [recipe()], model: 'fallback', modelId: 'm' };
      },
    };
    const pending = harness(client, images);
    await until(() => sleeps.length >= 1);
    sleeps.shift()?.();
    const result = await pending;
    expect(result.type).toBe('review');
    expect(order).toEqual([`set:${HANDLE}`, `set:${FALLBACK}`, `set:${FALLBACK}`]);
    expect(order).not.toContain('delete');
    expect(readImageAnalyzeSession()?.handle).toBe(FALLBACK);
  });

  it('refuses a fresh start while a completed result is unopened', async () => {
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
    const images = jpeg();
    const start = jest.fn(async () => ({ ok: true as const, handle: FALLBACK, model: 'primary' as const }));
    const blocked = await harness(
      { start, status: async () => ({ ok: false, code: 'gemini_failed', message: 'no' }) },
      images,
    );
    expect(start).not.toHaveBeenCalled();
    expect(blocked).toEqual({ type: 'unopened', message: IMAGE_UNOPENED_RESULT_MESSAGE });
    expect(readImageAnalyzeSession()?.handle).toBe(HANDLE);
    expect(readImageAnalyzeSession()?.recipes?.[0]?.title).toBe('肉じゃが');
    expect(images[0]!.data).toBe('');

    markImageResultOpened();
    expect(readImageAnalyzeSession()?.opened).toBe(true);
    await flushImageAnalyzeSessionStore();
    const raw = store.get(IMAGE_ANALYZE_SESSION_KEY) ?? '';
    expect(raw).not.toContain('opened');
    const started = await harness(
      {
        start: async () => ({ ok: true, handle: FALLBACK, model: 'primary' }),
        status: async () => ({ ok: true, status: 'completed', recipes: [recipe()], model: 'primary', modelId: 'm' }),
      },
      jpeg(),
    );
    expect(started.type).toBe('review');
    expect(readImageAnalyzeSession()?.handle).toBe(FALLBACK);
  });

  it('discards an unopened result and then allows a fresh start', async () => {
    putImageAnalyzeSession({
      handle: HANDLE,
      issuedAtIso: new Date().toISOString(),
      role: 'fallback',
      modelId: 'magazine-model-id',
      pageCount: 1,
      fallbackUsed: true,
      status: 'completed',
      recipes: [recipe()],
    });
    expect(isUnopenedImageResult(readImageAnalyzeSession()!, Date.now())).toBe(true);
    discardImageAnalysisResult();
    await flushImageAnalyzeSessionStore();
    expect(readImageAnalyzeSession()).toBeNull();
    const result = await harness(
      {
        start: async () => ({ ok: true, handle: FALLBACK, model: 'primary' }),
        status: async () => ({ ok: true, status: 'completed', recipes: [recipe()], model: 'primary', modelId: 'm' }),
      },
      jpeg(),
    );
    expect(result.type).toBe('review');
  });

  it('treats a process restart as unopened even after this process had opened the result', async () => {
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
    markImageResultOpened();
    await flushImageAnalyzeSessionStore();
    forgetImageAnalyzeSessionMemoryForTests();
    const restored = await hydrateImageAnalyzeSession(Date.now());
    expect(restored?.opened).toBeUndefined();
    expect(isUnopenedImageResult(restored!, Date.now())).toBe(true);
  });

  it('clears a token mismatch and invalid_handle without resuming', async () => {
    putImageAnalyzeSession({
      handle: HANDLE,
      issuedAtIso: new Date().toISOString(),
      role: 'primary',
      modelId: '',
      pageCount: 1,
      fallbackUsed: false,
      tokenHash: await hashExtractorToken('other-token'),
      status: 'in_progress',
    });
    const mismatchedStatus = jest.fn();
    const mismatched = await harness(
      {
        start: async () => ({ ok: true, handle: FALLBACK, model: 'primary' }),
        status: mismatchedStatus,
      },
      jpeg(),
      'resume',
    );
    expect(mismatchedStatus).not.toHaveBeenCalled();
    expect(mismatched).toEqual({ type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false });
    expect(readImageAnalyzeSession()).toBeNull();

    putImageAnalyzeSession({
      handle: HANDLE,
      issuedAtIso: new Date().toISOString(),
      role: 'primary',
      modelId: '',
      pageCount: 1,
      fallbackUsed: false,
      tokenHash: await hashExtractorToken('device-token'),
      status: 'in_progress',
    });
    let calls = 0;
    const invalid = await harness(
      {
        start: async () => ({ ok: true, handle: FALLBACK, model: 'primary' }),
        status: async () => {
          calls += 1;
          return { ok: false, code: 'invalid_handle', message: 'https://secret.example' };
        },
      },
      null,
      'resume',
    );
    expect(calls).toBe(1);
    expect(invalid).toEqual({ type: 'error', message: IMAGE_RESULT_GONE_MESSAGE, canResume: false });
    expect(invalid.type === 'error' && invalid.message.includes('http')).toBe(false);
    expect(readImageAnalyzeSession()).toBeNull();
  });

  it('shows the empty message once and does not keep a zero-recipe result', async () => {
    const client: ImageAnalyzeCaller = {
      start: async () => ({ ok: true, handle: HANDLE, model: 'primary' }),
      status: async () => ({ ok: true, status: 'completed', recipes: [], model: 'primary', modelId: 'm' }),
    };
    const result = await harness(client, jpeg());
    expect(result).toEqual({ type: 'empty', message: IMAGE_NO_RECIPE_MESSAGE });
    await flushImageAnalyzeSessionStore();
    expect(readImageAnalyzeSession()).toBeNull();
    expect(store.has(IMAGE_ANALYZE_SESSION_KEY)).toBe(false);
  });

  it('does not start when consent was never granted', async () => {
    const start = jest.fn();
    const result = await harness(
      { start, status: async () => ({ ok: false, code: 'gemini_failed', message: 'no' }) },
      jpeg(),
      'fresh',
      async () => 'declined',
    );
    expect(start).not.toHaveBeenCalled();
    expect(result).toEqual({ type: 'error', message: IMAGE_CONSENT_DECLINED_MESSAGE, canResume: false });
  });

  it('keeps a result that the listener retained after unmount', () => {
    const retained: ImageAnalysisResult = { type: 'empty', message: IMAGE_NO_RECIPE_MESSAGE };
    retainImageAnalysisResult(retained);
    let seen: ImageAnalysisResult | null = null;
    const unsubscribe = registerImageAnalysisListener({
      onSession() {
        throw new Error('no session');
      },
      onComplete(result) {
        seen = result;
      },
    });
    expect(seen).toEqual(retained);
    unsubscribe();
  });
});

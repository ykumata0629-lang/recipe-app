import { createHash } from 'node:crypto';
import http from 'node:http';

import { resetExtractorLimiterForTests, setImageBodyReadTimeoutForTests } from './handler';
import type { FetchLike } from './httpUtil';
import {
  IMAGE_FALLBACK_MODEL_DEFAULT,
  IMAGE_HANDLE_TTL_MS,
  IMAGE_MAX_BODY_BYTES,
  IMAGE_MAX_DECODED_BYTES,
  IMAGE_MAX_TOTAL_DECODED_BYTES,
  IMAGE_MODEL_DEFAULT,
  IMAGE_PROMPT,
  IMAGE_RESPONSE_SCHEMA,
  IMAGE_START_CAP_GLOBAL,
  IMAGE_START_CAP_PER_TOKEN,
  IMAGE_STATUS_DEADLINE_MS,
  consumeImageStartCap,
  imageAnalyzeRetentionCountsForTests,
  issueImageHandle,
  normalizeImageModelSource,
  parseImageStartBody,
  pollImage,
  refundImageStartCap,
  resetImageAnalyzeForTests,
  resolveImageModel,
  runImageStart,
  setImageAnalyzeTimingsForTests,
  verifyImageHandle,
  type ImageClock,
  type ImageRecipeDraft,
  type ValidatedImage,
} from './imageAnalyze';
import { failure, imageFailure } from './messages';
import { createExtractorServer } from './server';
import {
  GEMINI_API_REVISION,
  START_CAP_GLOBAL,
  START_CAP_PER_TOKEN,
  consumeStartCap,
  issueHandle,
  resetVideoAnalyzeCapsForTests,
} from './videoAnalyze';

const TOKEN = 'device-token-for-tests';
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
const OTHER_TOKEN = 'second-device-token-for-tests';
const KEY = 'test-gemini-key';
const INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';

type Seen = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
  redirect: string | undefined;
};

function jpegImage(seed = 1, size = 32): ValidatedImage {
  const buf = Buffer.alloc(size, 0x11);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  if (size > 4) buf[4] = seed & 0xff;
  if (size > 5) buf[5] = (seed >> 8) & 0xff;
  return { mimeType: 'image/jpeg', data: buf.toString('base64'), decodedBytes: buf.length };
}

function parsedCode(body: Record<string, unknown>): string {
  const parsed = parseImageStartBody(body);
  return parsed.ok ? 'ok' : parsed.code;
}

function startRecord(images: ValidatedImage[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    geminiConsent: true,
    images: images.map((image) => ({ mimeType: image.mimeType, data: image.data })),
    ...extra,
  };
}

function fakeClock(start = 0): ImageClock & { advance: (ms: number) => void } {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

function timeoutError(): Error {
  const error = new Error('timeout');
  error.name = 'TimeoutError';
  return error;
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (!signal) return;
    if (signal.aborted) {
      clearTimeout(timer);
      reject(abortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hang(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (!signal) return;
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function fakeResponse(status: number, payload: unknown): Response {
  const text = JSON.stringify(payload);
  return {
    status,
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-length' ? String(Buffer.byteLength(text)) : null;
      },
    },
    text: async () => text,
  } as unknown as Response;
}

function headerMap(headers: RequestInit['headers']): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  if (typeof headers === 'object' && 'forEach' in headers && typeof headers.forEach === 'function') {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  return { ...(headers as Record<string, string>) };
}

function recordingFetch(handler: (seen: Seen) => Response | Error): { fetchImpl: FetchLike; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const seen: Seen = {
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      headers: headerMap(init?.headers),
      redirect: init?.redirect,
    };
    calls.push(seen);
    const result = handler(seen);
    if (result instanceof Error) throw result;
    return result;
  };
  return { fetchImpl, calls };
}

function modelText(recipes: unknown): string {
  return JSON.stringify({ recipes });
}

function completedPayload(text: string): Record<string, unknown> {
  return {
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text }] }],
  };
}

function recipeDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '肉じゃが',
    servingsText: '2人分',
    ingredients: [
      { group: '', name: '牛肉', amountText: '大さじ1〜2', note: '', imageIndex: 0 },
      { group: 'たれ', name: '醤油', amountText: '', note: '（少々）', imageIndex: 1 },
    ],
    steps: [{ heading: '下ごしらえ', text: '切る', imageIndex: 0 }],
    uncertain: ['右端が切れている'],
    ...overrides,
  };
}

async function startWith(
  fetchImpl: FetchLike,
  images: ValidatedImage[],
  extra: Partial<Parameters<typeof runImageStart>[0]> = {},
) {
  const clock = extra.clock ?? fakeClock(0);
  return runImageStart({
    token: TOKEN,
    tokenHash: TOKEN_HASH,
    images,
    apiKey: KEY,
    primaryModel: IMAGE_MODEL_DEFAULT,
    fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    fetchImpl,
    startedAtMs: 0,
    earlyCheckMs: 0,
    earlyPollIntervalMs: 2_000,
    startDeadlineMs: 25_000,
    fallbackMinRemainingMs: 4_000,
    clock,
    ...extra,
  });
}

describe('image analyze', () => {
  const previousImageModel = process.env.GEMINI_IMAGE_MODEL;
  const previousImageFallback = process.env.GEMINI_IMAGE_FALLBACK_MODEL;

  afterEach(() => {
    if (previousImageModel === undefined) delete process.env.GEMINI_IMAGE_MODEL;
    else process.env.GEMINI_IMAGE_MODEL = previousImageModel;
    if (previousImageFallback === undefined) delete process.env.GEMINI_IMAGE_FALLBACK_MODEL;
    else process.env.GEMINI_IMAGE_FALLBACK_MODEL = previousImageFallback;
    resetImageAnalyzeForTests();
    resetVideoAnalyzeCapsForTests();
    jest.restoreAllMocks();
  });

  it('builds a background image request with explicit store and without generation_config or resolution', async () => {
    const images = [jpegImage(1), jpegImage(2)];
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse(200, { id: 'interactionOk1', status: 'in_progress' }));
    const outcome = await startWith(fetchImpl, images);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.model).toBe('primary');
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('missing call');
    expect(call.url).toBe(INTERACTIONS);
    expect(call.url.includes(KEY)).toBe(false);
    expect(call.url.includes('key=')).toBe(false);
    expect(call.method).toBe('POST');
    expect(call.redirect).toBe('manual');
    expect(call.headers['x-goog-api-key']).toBe(KEY);
    expect(call.headers['Api-Revision']).toBe(GEMINI_API_REVISION);
    expect(call.headers['content-type']).toBe('application/json');
    const body = call.body ?? {};
    expect(body.model).toBe(IMAGE_MODEL_DEFAULT);
    expect(body.background).toBe(true);
    expect(body.store).toBe(true);
    expect(body.generation_config).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('resolution');
    const input = body.input as Record<string, string>[];
    expect(input.map((part) => part.type)).toEqual(['image', 'image', 'text']);
    expect(input[0]).toEqual({ type: 'image', mime_type: 'image/jpeg', data: images[0]?.data });
    expect(input[1]).toEqual({ type: 'image', mime_type: 'image/jpeg', data: images[1]?.data });
    expect(input[2]?.text).toBe(IMAGE_PROMPT);
    expect(body.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema: IMAGE_RESPONSE_SCHEMA,
    });
    expect(IMAGE_PROMPT).toContain('縦書き');
    expect(IMAGE_PROMPT).toContain('段組み');
    expect(IMAGE_PROMPT).toContain('amountText');
    expect(IMAGE_PROMPT).toContain('servingsText');
    expect(IMAGE_PROMPT).toContain('雑誌');
    expect(IMAGE_PROMPT).toContain('広告');
  });

  it('rejects bad image bodies and ignores unknown fields', () => {
    const good = jpegImage(3);
    expect(parsedCode(startRecord([good], { extra: true }))).toBe('ok');
    expect(parsedCode({ images: [good] })).toBe('consent_required');
    expect(parsedCode({ geminiConsent: 'true', images: [] })).toBe('consent_required');
    expect(parsedCode(startRecord([]))).toBe('invalid_images');
    const five = [1, 2, 3, 4, 5].map((seed) => jpegImage(seed));
    expect(parsedCode(startRecord(five))).toBe('invalid_images');
    expect(parsedCode({ geminiConsent: true, images: [{ mimeType: 'image/png', data: good.data }] })).toBe('invalid_images');
    expect(parsedCode({ geminiConsent: true, images: [{ mimeType: 'image/JPEG', data: good.data }] })).toBe('invalid_images');
    expect(parsedCode({ geminiConsent: true, images: [{ mimeType: 'image/jpeg', data: 'not base64!!!' }] })).toBe('invalid_images');
    const raw = Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77]);
    expect(parsedCode({ geminiConsent: true, images: [{ mimeType: 'image/jpeg', data: raw.toString('base64') }] })).toBe('invalid_images');
    const huge = jpegImage(4, IMAGE_MAX_DECODED_BYTES + 1);
    expect(parsedCode(startRecord([huge]))).toBe('invalid_images');
    const left = jpegImage(5, 1_450_001);
    const right = jpegImage(6, 1_450_001);
    expect(left.decodedBytes + right.decodedBytes).toBeGreaterThan(IMAGE_MAX_TOTAL_DECODED_BYTES);
    expect(parsedCode(startRecord([left, right]))).toBe('invalid_images');
    expect(parsedCode({ geminiConsent: true, images: [good], fallbackOf: '' })).toBe('invalid_handle');
  });

  it('keeps image daily caps separate from video caps and refunds a clear create failure', async () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      expect(consumeImageStartCap(TOKEN_HASH, now).ok).toBe(true);
    }
    expect(consumeImageStartCap(TOKEN_HASH, now).ok).toBe(false);
    expect(consumeStartCap(TOKEN_HASH, now).ok).toBe(true);
    resetImageAnalyzeForTests();
    resetVideoAnalyzeCapsForTests();
    expect(IMAGE_START_CAP_PER_TOKEN).toBe(6);
    expect(START_CAP_PER_TOKEN).toBe(16);
    expect(START_CAP_GLOBAL).toBe(30);
    for (let i = 0; i < START_CAP_PER_TOKEN; i += 1) {
      expect(consumeStartCap(TOKEN_HASH, now).ok).toBe(true);
    }
    expect(consumeStartCap(TOKEN_HASH, now).ok).toBe(false);
    expect(consumeImageStartCap(TOKEN_HASH, now).ok).toBe(true);
    resetImageAnalyzeForTests();
    for (let i = 0; i < IMAGE_START_CAP_GLOBAL; i += 1) {
      expect(consumeImageStartCap(`hash-${i}`, now).ok).toBe(true);
    }
    expect(consumeImageStartCap('one-more', now).ok).toBe(false);
    resetImageAnalyzeForTests();

    const failed = recordingFetch((seen) => {
      if (seen.method === 'POST' && seen.body?.model === IMAGE_MODEL_DEFAULT) return fakeResponse(503, { error: { code: 'UNAVAILABLE' } });
      return fakeResponse(500, { error: { message: 'fallback down' } });
    });
    const first = await startWith(failed.fetchImpl, [jpegImage(7)]);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.code).toBe('gemini_error');
    let ok = 0;
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN + 1; i += 1) {
      const created = recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' }));
      const outcome = await startWith(created.fetchImpl, [jpegImage(20 + i)]);
      if (outcome.ok) ok += 1;
    }
    expect(ok).toBe(IMAGE_START_CAP_PER_TOKEN);
  });

  it('refunds one slot at the cap and does not refund a timeout', async () => {
    const now = Date.parse('2026-06-02T12:00:00.000Z');
    const clock = fakeClock(now);
    const success = () => recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' }));
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      const outcome = await startWith(success().fetchImpl, [jpegImage(200 + i)], { clock, startedAtMs: now });
      expect(outcome.ok).toBe(true);
    }
    const blocked = await startWith(success().fetchImpl, [jpegImage(220)], { clock, startedAtMs: now });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('rate_limited');
    refundImageStartCap(TOKEN_HASH, now);
    const again = await startWith(success().fetchImpl, [jpegImage(221)], { clock, startedAtMs: now });
    expect(again.ok).toBe(true);
    const after = await startWith(success().fetchImpl, [jpegImage(222)], { clock, startedAtMs: now });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.code).toBe('rate_limited');

    resetImageAnalyzeForTests();
    const timed = recordingFetch(() => timeoutError());
    const timeout = await startWith(timed.fetchImpl, [jpegImage(223)], { clock, startedAtMs: now });
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.code).toBe('timeout');
    let ok = 0;
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      const outcome = await startWith(success().fetchImpl, [jpegImage(230 + i)], { clock, startedAtMs: now });
      if (outcome.ok) ok += 1;
    }
    expect(ok).toBe(IMAGE_START_CAP_PER_TOKEN - 1);
  });

  it('returns the same handle for an identical start and does not call Gemini again', async () => {
    let posts = 0;
    const { fetchImpl } = recordingFetch(() => {
      posts += 1;
      return fakeResponse(200, { id: 'interactionOk1' });
    });
    const clock = fakeClock(5_000);
    const images = [jpegImage(8)];
    const first = await startWith(fetchImpl, images, { clock, startedAtMs: 5_000 });
    const second = await startWith(fetchImpl, images, { clock, startedAtMs: 5_000 });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) expect(second.handle).toBe(first.handle);
    expect(posts).toBe(1);
  });

  it('creates the fallback immediately when the primary create returns 503', async () => {
    const { fetchImpl, calls } = recordingFetch((seen) => {
      const model = seen.body?.model;
      if (model === IMAGE_MODEL_DEFAULT) return fakeResponse(503, { error: { status: 'UNAVAILABLE' } });
      return fakeResponse(200, { id: 'fallbackInteract1' });
    });
    const outcome = await startWith(fetchImpl, [jpegImage(9)]);
    expect(outcome).toMatchObject({ ok: true, model: 'fallback', earlyFallback: false, fallbackStarted: true });
    expect(calls.map((call) => call.body?.model)).toEqual([IMAGE_MODEL_DEFAULT, IMAGE_FALLBACK_MODEL_DEFAULT]);
    expect(calls.every((call) => call.body?.store === true)).toBe(true);
  });

  it('maps quota on both creates to quota_exhausted and both timeouts to timeout', async () => {
    const quota = recordingFetch(() => fakeResponse(429, { error: { code: 'RESOURCE_EXHAUSTED', message: 'secret-quota-text' } }));
    const blocked = await startWith(quota.fetchImpl, [jpegImage(10)]);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('quota_exhausted');
    expect(JSON.stringify(blocked)).not.toContain('secret-quota-text');
    expect(quota.calls).toHaveLength(2);

    const timed = recordingFetch(() => timeoutError());
    const timeout = await startWith(timed.fetchImpl, [jpegImage(11)]);
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.code).toBe('timeout');
    expect(timed.calls).toHaveLength(2);
    let ok = 0;
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      const created = recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' }));
      const outcome = await startWith(created.fetchImpl, [jpegImage(40 + i)]);
      if (outcome.ok) ok += 1;
    }
    expect(ok).toBe(IMAGE_START_CAP_PER_TOKEN - 1);
  });

  it('deletes a primary that fails on the second early poll and creates the fallback', async () => {
    let gets = 0;
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') {
        const id = seen.body?.model === IMAGE_FALLBACK_MODEL_DEFAULT ? 'fallbackInteract1' : 'primaryInteract1';
        return fakeResponse(200, { id, status: 'in_progress' });
      }
      if (seen.method === 'GET') {
        gets += 1;
        if (gets === 1) return fakeResponse(200, { status: 'in_progress' });
        return fakeResponse(200, {
          status: 'failed',
          errors: [{ code: 'RESOURCE_EXHAUSTED', message: 'secret-overload-text' }],
        });
      }
      return fakeResponse(200, {});
    });
    const outcome = await startWith(fetchImpl, [jpegImage(12)], {
      clock: fakeClock(0),
      startedAtMs: 0,
      earlyCheckMs: 12_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: 'fallback', earlyFallback: true, fallbackStarted: true });
    expect(JSON.stringify(outcome)).not.toContain('secret-overload-text');
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'GET', 'DELETE', 'POST']);
    expect(calls[3]?.url).toBe(`${INTERACTIONS}/primaryInteract1`);
    expect(calls[3]?.method).toBe('DELETE');
    expect(calls[4]?.body?.model).toBe(IMAGE_FALLBACK_MODEL_DEFAULT);
  });

  it('does not create a fallback when the early failure leaves too little time', async () => {
    const clock = fakeClock(0);
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'primaryInteract1' });
      if (seen.method === 'GET') {
        return fakeResponse(200, { status: 'failed', errors: [{ code: 'RESOURCE_EXHAUSTED' }] });
      }
      clock.advance(20_000);
      return fakeResponse(200, {});
    });
    const outcome = await startWith(fetchImpl, [jpegImage(13)], {
      clock,
      startedAtMs: 0,
      earlyCheckMs: 12_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('quota_exhausted');
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('returns the primary handle when an early GET finishes after the fallback reserve', async () => {
    const clock = fakeClock(0);
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'primaryInteract1' });
      if (seen.method === 'GET') {
        clock.advance(20_000);
        return fakeResponse(200, { status: 'failed', errors: [{ code: 'RESOURCE_EXHAUSTED' }] });
      }
      return fakeResponse(200, { id: 'shouldNotCreate1' });
    });
    const outcome = await startWith(fetchImpl, [jpegImage(130)], {
      clock,
      startedAtMs: 0,
      earlyCheckMs: 12_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: 'primary', deleted: false, fallbackStarted: false });
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET']);
  });

  it('treats an early 404 as a dead primary and does not mint that handle', async () => {
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') {
        const id = seen.body?.model === IMAGE_FALLBACK_MODEL_DEFAULT ? 'fallbackInteract1' : 'primaryInteract1';
        expect(seen.body?.store).toBe(true);
        return fakeResponse(200, { id, status: 'in_progress' });
      }
      if (seen.method === 'GET') return fakeResponse(404, {});
      return fakeResponse(200, {});
    });
    const outcome = await startWith(fetchImpl, [jpegImage(131)], {
      clock: fakeClock(0),
      startedAtMs: 0,
      earlyCheckMs: 12_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: 'fallback', earlyFallback: true });
    if (outcome.ok) {
      const verified = verifyImageHandle(outcome.handle, TOKEN, KEY, 3_000);
      expect(verified.ok).toBe(true);
      if (verified.ok) expect(verified.interactionId).toBe('fallbackInteract1');
    }
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'DELETE', 'POST']);
    expect(calls[3]?.body?.store).toBe(true);
  });

  it('returns the primary handle while the early check is still in progress', async () => {
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'primaryInteract1' });
      return fakeResponse(200, { status: 'in_progress' });
    });
    const outcome = await startWith(fetchImpl, [jpegImage(14)], {
      clock: fakeClock(0),
      earlyCheckMs: 6_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: 'primary', earlyFallback: false });
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it('skips the fallback create when the deadline is already too short', async () => {
    const clock = fakeClock(0);
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') {
        clock.advance(22_000);
        return fakeResponse(503, {});
      }
      return fakeResponse(200, { id: 'fallbackInteract1' });
    });
    const outcome = await startWith(fetchImpl, [jpegImage(15)], {
      clock,
      startedAtMs: 0,
      startDeadlineMs: 25_000,
      fallbackMinRemainingMs: 4_000,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('gemini_error');
    expect(calls).toHaveLength(1);
  });

  it('returns timeout before a create when the upload already used the start budget', async () => {
    const now = Date.parse('2026-06-03T00:00:00.000Z');
    const clock = fakeClock(now);
    const success = () => recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' }));
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN - 1; i += 1) {
      const outcome = await startWith(success().fetchImpl, [jpegImage(240 + i)], { clock, startedAtMs: now });
      expect(outcome.ok).toBe(true);
    }
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse(200, { id: 'shouldNotCreate1' }));
    const late = await startWith(fetchImpl, [jpegImage(250)], {
      clock,
      startedAtMs: now - 22_000,
      startDeadlineMs: 25_000,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe('timeout');
    expect(calls).toHaveLength(0);
    const last = await startWith(success().fetchImpl, [jpegImage(251)], { clock, startedAtMs: now });
    expect(last.ok).toBe(true);
    const denied = await startWith(success().fetchImpl, [jpegImage(252)], { clock, startedAtMs: now });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('rate_limited');
  });

  it('starts fallbackOf once, without a daily count, and rejects reuse, other tokens, and a fallback handle', async () => {
    const primaryFetch = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract1' }));
    const clock = fakeClock(8_000);
    const primary = await startWith(primaryFetch.fetchImpl, [jpegImage(16)], { clock, startedAtMs: 8_000 });
    if (!primary.ok) throw new Error('primary');

    const fallbackFetch = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'fallbackInteract1' });
      return fakeResponse(200, {});
    });
    const started = await startWith(fallbackFetch.fetchImpl, [jpegImage(17)], {
      clock,
      startedAtMs: 8_000,
      fallbackOf: primary.handle,
    });
    expect(started).toMatchObject({ ok: true, model: 'fallback', fallbackStarted: true });
    expect(fallbackFetch.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
    expect(fallbackFetch.calls[0]?.body?.model).toBe(IMAGE_FALLBACK_MODEL_DEFAULT);
    expect(fallbackFetch.calls[1]?.url).toBe(`${INTERACTIONS}/primaryInteract1`);

    const reused = await startWith(recordingFetch(() => fakeResponse(200, { id: 'shouldNotCreate1' })).fetchImpl, [jpegImage(18)], {
      clock,
      startedAtMs: 8_000,
      fallbackOf: primary.handle,
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.code).toBe('fallback_used');

    let extra = 0;
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      const outcome = await startWith(recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' })).fetchImpl, [jpegImage(60 + i)], {
        clock,
        startedAtMs: 8_000,
      });
      if (outcome.ok) extra += 1;
    }
    expect(extra).toBe(IMAGE_START_CAP_PER_TOKEN - 1);

    resetImageAnalyzeForTests();
    const foreign = issueImageHandle({
      token: OTHER_TOKEN,
      interactionId: 'foreignInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 8_000,
    });
    const foreignResult = await startWith(recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' })).fetchImpl, [jpegImage(19)], {
      clock,
      startedAtMs: 8_000,
      fallbackOf: foreign ?? '',
    });
    expect(foreignResult.ok).toBe(false);
    if (!foreignResult.ok) expect(foreignResult.code).toBe('invalid_handle');

    const fallbackHandle = issueImageHandle({
      token: TOKEN,
      interactionId: 'fallbackInteract1',
      role: 'fallback',
      modelId: IMAGE_FALLBACK_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 8_000,
    });
    const roleResult = await startWith(recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' })).fetchImpl, [jpegImage(21)], {
      clock,
      startedAtMs: 8_000,
      fallbackOf: fallbackHandle ?? '',
    });
    expect(roleResult.ok).toBe(false);
    if (!roleResult.ok) expect(roleResult.code).toBe('invalid_handle');

    const expired = issueImageHandle({
      token: TOKEN,
      interactionId: 'expiredInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 1_000,
    });
    const expiredClock = fakeClock(1_000 + IMAGE_HANDLE_TTL_MS + 5_000);
    const expiredResult = await startWith(recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' })).fetchImpl, [jpegImage(22)], {
      clock: expiredClock,
      startedAtMs: expiredClock.now(),
      fallbackOf: expired ?? '',
    });
    expect(expiredResult.ok).toBe(false);
    if (!expiredResult.ok) expect(expiredResult.code).toBe('invalid_handle');

    const fresh = issueImageHandle({
      token: TOKEN,
      interactionId: 'freshInteract01',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 9_000,
    });
    const noFallback = await startWith(recordingFetch(() => fakeResponse(200, { id: 'interactionOk1' })).fetchImpl, [jpegImage(23)], {
      clock: fakeClock(9_000),
      startedAtMs: 9_000,
      fallbackOf: fresh ?? '',
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_MODEL_DEFAULT,
    });
    expect(noFallback.ok).toBe(false);
    if (!noFallback.ok) expect(noFallback.code).toBe('no_fallback');
    const after = await startWith(recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'fallbackInteract2' });
      return fakeResponse(200, {});
    }).fetchImpl, [jpegImage(24)], {
      clock: fakeClock(9_000),
      startedAtMs: 9_000,
      fallbackOf: fresh ?? '',
    });
    expect(after.ok).toBe(true);
  });

  it('reports fallbackAvailable only for a primary handle after 60 seconds, or immediately on failure', async () => {
    const quiet = recordingFetch(() => fakeResponse(200, { status: 'in_progress' }));
    const before = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 2,
      issuedAtMs: 1_000,
      fetchImpl: quiet.fetchImpl,
      apiKey: KEY,
      nowMs: 1_000 + 59_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(before).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: false });
    const after = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 2,
      issuedAtMs: 1_000,
      fetchImpl: quiet.fetchImpl,
      apiKey: KEY,
      nowMs: 1_000 + 60_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(after).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: true });
    const fallbackRole = await pollImage({
      interactionId: 'interactionOk1',
      role: 'fallback',
      modelId: IMAGE_FALLBACK_MODEL_DEFAULT,
      imageCount: 2,
      issuedAtMs: 1_000,
      fetchImpl: quiet.fetchImpl,
      apiKey: KEY,
      nowMs: 1_000 + 120_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(fallbackRole).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: false });
  });

  it('normalizes a completed payload, deletes it, and still returns recipes when delete fails', async () => {
    const text = modelText([recipeDraft(), recipeDraft({ title: '', servingsText: '', ingredients: [], steps: [] })]);
    const okDelete = recordingFetch((seen) => {
      if (seen.method === 'DELETE') return fakeResponse(200, {});
      return fakeResponse(200, completedPayload(text));
    });
    const completed = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 2,
      issuedAtMs: 1_000,
      fetchImpl: okDelete.fetchImpl,
      apiKey: KEY,
      nowMs: 2_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(completed.ok).toBe(true);
    if (completed.ok && completed.status === 'completed') {
      expect(completed.deleted).toBe(true);
      expect(completed.model).toBe('primary');
      expect(completed.modelId).toBe(IMAGE_MODEL_DEFAULT);
      expect(completed.recipes).toHaveLength(1);
      const recipe = completed.recipes[0] as ImageRecipeDraft;
      expect(recipe.servingsText).toBe('2人分');
      expect(recipe.servings).toBe(2);
      expect(recipe.ingredients[0]).toMatchObject({ name: '牛肉', amountText: '大さじ1〜2', group: null, note: null, imageIndex: 0 });
      expect(recipe.ingredients[1]).toMatchObject({ name: '醤油', amountText: null, group: 'たれ', note: '（少々）', imageIndex: 1 });
    }
    expect(okDelete.calls.map((call) => call.method)).toEqual(['GET', 'DELETE']);

    const badDelete = recordingFetch((seen) => {
      if (seen.method === 'DELETE') return fakeResponse(500, { error: { message: 'nope' } });
      return fakeResponse(200, completedPayload(modelText([recipeDraft()])));
    });
    const kept = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 2,
      issuedAtMs: 1_000,
      fetchImpl: badDelete.fetchImpl,
      apiKey: KEY,
      nowMs: 2_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(kept).toMatchObject({ ok: true, status: 'completed', deleted: false });
  });

  it('normalizes fenced JSON, bounds, caps, and an empty recipe list', () => {
    const fenced = '```json\n' + modelText([recipeDraft({ servingsText: '2〜3人分', ingredients: [{ group: '', name: '塩', amountText: '少々', note: '', imageIndex: 9 }] })]) + '\n```';
    const parsed = normalizeImageModelSource(fenced, 2);
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]?.servingsText).toBe('2〜3人分');
    expect(parsed?.[0]?.servings).toBeNull();
    expect(parsed?.[0]?.ingredients[0]?.amountText).toBe('少々');
    expect(parsed?.[0]?.ingredients[0]?.imageIndex).toBeNull();

    expect(normalizeImageModelSource(modelText([{ title: '', servingsText: '4個分', ingredients: [], steps: [], uncertain: [] }]), 1)).toEqual([]);
    expect(normalizeImageModelSource(modelText([{ title: '', servingsText: '', ingredients: [{ group: '', name: '水', amountText: '', note: '', imageIndex: 0 }], steps: [], uncertain: [] }]), 1)?.[0]?.title).toBe('');
    expect(normalizeImageModelSource(modelText([recipeDraft({ servingsText: '02人分' })]), 2)?.[0]?.servings).toBeNull();
    expect(normalizeImageModelSource(modelText([recipeDraft({ servingsText: '2人前' })]), 2)?.[0]?.servings).toBe(2);

    const longTitle = 'あ'.repeat(250);
    const many = Array.from({ length: 81 }, () => ({ group: '', name: '塩', amountText: '1', note: '', imageIndex: 0 }));
    const capped = normalizeImageModelSource(modelText([recipeDraft({ title: ` \u0000${longTitle}`, ingredients: many })]), 1);
    expect(capped?.[0]?.title.length).toBe(200);
    expect(capped?.[0]?.ingredients).toHaveLength(80);
    expect(normalizeImageModelSource('not-json', 1)).toBeNull();
    expect(resolveImageModel(' custom-image-1 ', 'fallback-model')).toBe('custom-image-1');
    expect(resolveImageModel('Has Space', IMAGE_MODEL_DEFAULT)).toBe(IMAGE_MODEL_DEFAULT);
    expect(resolveImageModel(undefined, IMAGE_FALLBACK_MODEL_DEFAULT)).toBe(IMAGE_FALLBACK_MODEL_DEFAULT);
  });

  it('maps invalid model output and quota errors, and treats 404 as result_gone', async () => {
    const invalid = recordingFetch((seen) => (seen.method === 'DELETE' ? fakeResponse(200, {}) : fakeResponse(200, completedPayload('not-json'))));
    const failed = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: 1_000,
      fetchImpl: invalid.fetchImpl,
      apiKey: KEY,
      nowMs: 2_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(failed).toMatchObject({ ok: true, status: 'failed', errorCode: 'gemini_failed', fallbackAvailable: true });
    expect(invalid.calls.map((call) => call.method)).toEqual(['GET', 'DELETE']);

    const quota = recordingFetch((seen) => {
      if (seen.method === 'DELETE') return fakeResponse(200, {});
      return fakeResponse(200, { status: 'failed', errors: [{ code: 'RESOURCE_EXHAUSTED', message: 'secret-overload-text' }] });
    });
    const exhausted = await pollImage({
      interactionId: 'interactionOk1',
      role: 'fallback',
      modelId: IMAGE_FALLBACK_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: 1_000,
      fetchImpl: quota.fetchImpl,
      apiKey: KEY,
      nowMs: 90_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(exhausted).toMatchObject({ ok: true, status: 'failed', errorCode: 'quota_exhausted', fallbackAvailable: false });
    expect(JSON.stringify(exhausted)).not.toContain('secret-overload-text');

    const missing = recordingFetch(() => fakeResponse(404, {}));
    const gone = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: 1_000,
      fetchImpl: missing.fetchImpl,
      apiKey: KEY,
      nowMs: 2_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(gone).toEqual({ ok: false, code: 'result_gone', deleted: false });
    expect(missing.calls.map((call) => call.method)).toEqual(['GET']);

    const empty = recordingFetch((seen) => (seen.method === 'DELETE' ? fakeResponse(200, {}) : fakeResponse(200, completedPayload(modelText([])))));
    const zero = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: 1_000,
      fetchImpl: empty.fetchImpl,
      apiKey: KEY,
      nowMs: 2_000,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
    });
    expect(zero).toMatchObject({ ok: true, status: 'completed', recipes: [] });
  });

  it('returns gemini_error when an early 404 has no fallback model', async () => {
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'primaryInteract1' });
      if (seen.method === 'GET') return fakeResponse(404, {});
      return fakeResponse(200, {});
    });
    const outcome = await startWith(fetchImpl, [jpegImage(132)], {
      clock: fakeClock(0),
      startedAtMs: 0,
      earlyCheckMs: 12_000,
      earlyPollIntervalMs: 2_000,
      fallbackModel: IMAGE_MODEL_DEFAULT,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('gemini_error');
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('returns the primary handle when an early GET times out', async () => {
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'primaryInteract1' });
      return timeoutError();
    });
    const outcome = await startWith(fetchImpl, [jpegImage(133)], {
      clock: fakeClock(0),
      earlyCheckMs: 4_000,
      earlyPollIntervalMs: 2_000,
    });
    expect(outcome).toMatchObject({ ok: true, model: 'primary', deleted: false });
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET']);
  });

  it('does not start fallbackOf when the deadline cannot hold the create', async () => {
    const primary = issueImageHandle({
      token: TOKEN,
      interactionId: 'primaryInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 0,
    });
    const blocked = recordingFetch(() => fakeResponse(200, { id: 'fallbackInteract1' }));
    const outcome = await startWith(blocked.fetchImpl, [jpegImage(320)], {
      clock: fakeClock(22_000),
      startedAtMs: 0,
      fallbackOf: primary ?? '',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('timeout');
    expect(blocked.calls).toHaveLength(0);
    const created = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'fallbackInteract1' });
      return fakeResponse(200, {});
    });
    const retry = await startWith(created.fetchImpl, [jpegImage(321)], {
      clock: fakeClock(22_000),
      startedAtMs: 22_000,
      fallbackOf: primary ?? '',
    });
    expect(retry).toMatchObject({ ok: true, model: 'fallback' });
    expect(created.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
  });

  it('releases the fallback claim when create times out or returns no interaction id', async () => {
    const clock = fakeClock(1_000);
    const primary = issueImageHandle({
      token: TOKEN,
      interactionId: 'primaryInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 1_000,
    });
    const timed = recordingFetch(() => timeoutError());
    const first = await startWith(timed.fetchImpl, [jpegImage(310)], {
      clock,
      startedAtMs: 1_000,
      fallbackOf: primary ?? '',
    });
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.code).toBe('timeout');
    expect(timed.calls).toHaveLength(1);

    const invalid = recordingFetch(() => fakeResponse(200, { status: 'in_progress' }));
    const second = await startWith(invalid.fetchImpl, [jpegImage(311)], {
      clock,
      startedAtMs: 1_000,
      fallbackOf: primary ?? '',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('gemini_error');
    expect(invalid.calls).toHaveLength(1);

    const created = recordingFetch((seen) => {
      if (seen.method === 'POST') {
        expect(seen.body?.store).toBe(true);
        return fakeResponse(200, { id: 'fallbackInteract1' });
      }
      return fakeResponse(200, {});
    });
    const third = await startWith(created.fetchImpl, [jpegImage(312)], {
      clock,
      startedAtMs: 1_000,
      fallbackOf: primary ?? '',
    });
    expect(third).toMatchObject({ ok: true, model: 'fallback', deleted: true });
    expect(created.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
  });

  it('returns the fallback handle and skips the primary delete when little time remains', async () => {
    const clock = fakeClock(0);
    const primary = issueImageHandle({
      token: TOKEN,
      interactionId: 'primaryInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: 0,
    });
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'POST') {
        clock.advance(24_500);
        return fakeResponse(200, { id: 'fallbackInteract1' });
      }
      return fakeResponse(200, {});
    });
    const started = await startWith(fetchImpl, [jpegImage(330)], {
      clock,
      startedAtMs: 0,
      fallbackOf: primary ?? '',
    });
    expect(started).toMatchObject({ ok: true, model: 'fallback', deleted: false });
    expect(calls.map((call) => call.method)).toEqual(['POST']);
    const reused = recordingFetch(() => fakeResponse(200, { id: 'shouldNotCreate1' }));
    const again = await startWith(reused.fetchImpl, [jpegImage(331)], {
      clock,
      startedAtMs: clock.now(),
      fallbackOf: primary ?? '',
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('fallback_used');
    expect(reused.calls).toHaveLength(0);
  });

  it('does not replay a handle whose interaction was deleted', async () => {
    const clock = fakeClock(5_000);
    const images = [jpegImage(340)];
    const firstFetch = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract1' }));
    const first = await startWith(firstFetch.fetchImpl, images, { clock, startedAtMs: 5_000 });
    if (!first.ok) throw new Error('primary');
    const fallbackFetch = recordingFetch((seen) => {
      if (seen.method === 'POST') return fakeResponse(200, { id: 'fallbackInteract1' });
      return fakeResponse(200, {});
    });
    const swapped = await startWith(fallbackFetch.fetchImpl, [jpegImage(341)], {
      clock,
      startedAtMs: 5_000,
      fallbackOf: first.handle,
    });
    expect(swapped).toMatchObject({ ok: true, deleted: true });
    const againFetch = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract2' }));
    const again = await startWith(againFetch.fetchImpl, images, { clock, startedAtMs: 5_000 });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.handle).not.toBe(first.handle);
    expect(againFetch.calls.filter((call) => call.method === 'POST')).toHaveLength(1);

    const keptImages = [jpegImage(342)];
    const keptStart = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract3' }));
    const kept = await startWith(keptStart.fetchImpl, keptImages, { clock, startedAtMs: 5_000 });
    if (!kept.ok) throw new Error('kept');
    const verified = verifyImageHandle(kept.handle, TOKEN, KEY, clock.now());
    if (!verified.ok) throw new Error('verify');
    const keptPoll = await pollImage({
      interactionId: verified.interactionId,
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: verified.issuedAtMs,
      fetchImpl: recordingFetch((seen) =>
        seen.method === 'DELETE' ? fakeResponse(500, {}) : fakeResponse(200, completedPayload(modelText([recipeDraft()]))),
      ).fetchImpl,
      apiKey: KEY,
      nowMs: clock.now(),
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
      invocationStartedAtMs: clock.now(),
      clock,
      handle: kept.handle,
    });
    expect(keptPoll).toMatchObject({ ok: true, status: 'completed', deleted: false });
    const replayFetch = recordingFetch(() => fakeResponse(200, { id: 'shouldNotCreate1' }));
    const replay = await startWith(replayFetch.fetchImpl, keptImages, { clock, startedAtMs: clock.now() });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.handle).toBe(kept.handle);
    expect(replayFetch.calls).toHaveLength(0);

    const doneImages = [jpegImage(343)];
    const doneStart = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract4' }));
    const done = await startWith(doneStart.fetchImpl, doneImages, { clock, startedAtMs: clock.now() });
    if (!done.ok) throw new Error('done');
    const doneVerified = verifyImageHandle(done.handle, TOKEN, KEY, clock.now());
    if (!doneVerified.ok) throw new Error('done verify');
    const donePoll = await pollImage({
      interactionId: doneVerified.interactionId,
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: doneVerified.issuedAtMs,
      fetchImpl: recordingFetch((seen) =>
        seen.method === 'DELETE' ? fakeResponse(200, {}) : fakeResponse(200, completedPayload(modelText([recipeDraft()]))),
      ).fetchImpl,
      apiKey: KEY,
      nowMs: clock.now(),
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
      invocationStartedAtMs: clock.now(),
      clock,
      handle: done.handle,
    });
    expect(donePoll).toMatchObject({ ok: true, status: 'completed', deleted: true });
    const freshFetch = recordingFetch(() => fakeResponse(200, { id: 'primaryInteract5' }));
    const fresh = await startWith(freshFetch.fetchImpl, doneImages, { clock, startedAtMs: clock.now() });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect(fresh.handle).not.toBe(done.handle);
    expect(freshFetch.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('sweeps expired rows, previous-day caps, and stale fallback claims when the maps are touched', async () => {
    const day1 = Date.parse('2026-06-01T00:00:00.000Z');
    const day2 = Date.parse('2026-06-02T00:00:00.000Z');
    expect(consumeImageStartCap('old-token', day1).ok).toBe(true);
    expect(imageAnalyzeRetentionCountsForTests().startsByToken).toBe(1);
    expect(consumeImageStartCap('new-token', day2).ok).toBe(true);
    expect(imageAnalyzeRetentionCountsForTests().startsByToken).toBe(1);

    const clock = fakeClock(day2);
    const primary = issueImageHandle({
      token: TOKEN,
      interactionId: 'primaryInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: day2,
    });
    const started = await startWith(
      recordingFetch((seen) => {
        if (seen.method === 'POST') return fakeResponse(200, { id: 'fallbackInteract1' });
        return fakeResponse(200, {});
      }).fetchImpl,
      [jpegImage(350)],
      { clock, startedAtMs: day2, fallbackOf: primary ?? '' },
    );
    expect(started.ok).toBe(true);
    const before = imageAnalyzeRetentionCountsForTests();
    expect(before.recentStarts).toBeGreaterThan(0);
    expect(before.fallbackClaims).toBe(1);
    expect(before.handleKeys).toBeGreaterThan(0);

    const later = day2 + IMAGE_HANDLE_TTL_MS + 1_000;
    expect(consumeImageStartCap('later-token', later).ok).toBe(true);
    expect(imageAnalyzeRetentionCountsForTests()).toEqual({
      recentStarts: 0,
      handleKeys: 0,
      startsByToken: 1,
      fallbackClaims: 0,
    });
  });

  it('returns completed recipes inside the status deadline when GET is slow and DELETE hangs', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'hrtime', 'performance'],
    });
    try {
      const started = Date.now();
      const clock: ImageClock = {
        now: () => Date.now(),
        sleep: (ms) => wait(ms),
      };
      const fetchImpl: FetchLike = async (_url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          await wait(14_000, init?.signal ?? undefined);
          return fakeResponse(200, completedPayload(modelText([recipeDraft()])));
        }
        if (method === 'DELETE') {
          await hang(init?.signal ?? undefined);
        }
        return fakeResponse(200, {});
      };
      const pending = pollImage({
        interactionId: 'interactionOk1',
        role: 'primary',
        modelId: IMAGE_MODEL_DEFAULT,
        imageCount: 1,
        issuedAtMs: started,
        fetchImpl,
        apiKey: KEY,
        nowMs: started,
        primaryModel: IMAGE_MODEL_DEFAULT,
        fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
        invocationStartedAtMs: started,
        clock,
        handle: 'ignored-handle',
      });
      await jest.advanceTimersByTimeAsync(19_000);
      const outcome = await pending;
      expect(outcome).toMatchObject({ ok: true, status: 'completed', deleted: false });
      if (outcome.ok && outcome.status === 'completed') expect(outcome.recipes).toHaveLength(1);
      expect(Date.now() - started).toBeLessThanOrEqual(IMAGE_STATUS_DEADLINE_MS);
      expect(Date.now() - started).toBe(19_000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns the completed body and skips DELETE when less than a second remains', async () => {
    const clock = fakeClock(0);
    const { fetchImpl, calls } = recordingFetch((seen) => {
      if (seen.method === 'GET') {
        clock.advance(24_500);
        return fakeResponse(200, completedPayload(modelText([recipeDraft()])));
      }
      return fakeResponse(200, {});
    });
    const outcome = await pollImage({
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      issuedAtMs: 0,
      fetchImpl,
      apiKey: KEY,
      nowMs: 0,
      primaryModel: IMAGE_MODEL_DEFAULT,
      fallbackModel: IMAGE_FALLBACK_MODEL_DEFAULT,
      invocationStartedAtMs: 0,
      clock,
    });
    expect(outcome).toMatchObject({ ok: true, status: 'completed', deleted: false });
    if (outcome.ok && outcome.status === 'completed') expect(outcome.recipes[0]?.title).toBe('肉じゃが');
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it('uses photo wording for image failures and keeps the video wording', () => {
    expect(imageFailure('consent_required')).toEqual({
      ok: false,
      code: 'consent_required',
      message: '写真の解析には、このリクエストでの同意が必要です',
    });
    expect(imageFailure('quota_exhausted')).toEqual({
      ok: false,
      code: 'quota_exhausted',
      message: '写真の解析の利用枠に達しました',
    });
    expect(imageFailure('gemini_error')).toEqual({
      ok: false,
      code: 'gemini_error',
      message: '写真の解析に失敗しました',
    });
    expect(failure('consent_required').message).toBe('動画解析には、このリクエストでの同意が必要です');
    expect(failure('quota_exhausted').message).toBe('動画解析の利用枠に達しました');
    expect(failure('gemini_error').message).toBe('動画解析に失敗しました');
    expect(imageFailure('gemini_not_configured').message).toBe('動画解析が未設定です');
    expect(imageFailure('consent_required').code).toBe(failure('consent_required').code);
  });

  it('does not verify a video handle as an image handle or the reverse', () => {
    const now = Date.now();
    const video = issueHandle({
      token: TOKEN,
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      interactionId: 'interactionOk1',
      apiKey: KEY,
      issuedAtMs: now,
    });
    const image = issueImageHandle({
      token: TOKEN,
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now,
    });
    expect(video && image).toBeTruthy();
    expect(verifyImageHandle(video ?? '', TOKEN, KEY, now).ok).toBe(false);
    const imageVerified = verifyImageHandle(image ?? '', TOKEN, KEY, now);
    expect(imageVerified.ok).toBe(true);
    const expired = verifyImageHandle(image ?? '', TOKEN, KEY, now + IMAGE_HANDLE_TTL_MS + 5_000);
    expect(expired).toMatchObject({ ok: false, code: 'expired_handle' });
  });
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no port'));
    });
  });
}

async function close(server: http.Server): Promise<void> {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function request(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('image analyze HTTP', () => {
  let server: http.Server;
  let port = 0;
  const previousEnabled = process.env.EXTRACTOR_ENABLED;
  const previousHashes = process.env.EXTRACTOR_TOKEN_SHA256_LIST;
  const previousGemini = process.env.RECIPE_GEMINI_API_KEY;
  const previousImageModel = process.env.GEMINI_IMAGE_MODEL;
  const previousImageFallback = process.env.GEMINI_IMAGE_FALLBACK_MODEL;

  beforeAll(async () => {
    server = createExtractorServer();
    port = await listen(server);
  });

  afterAll(async () => {
    await close(server);
  });

  beforeEach(() => {
    resetExtractorLimiterForTests();
    setImageAnalyzeTimingsForTests({ earlyCheckMs: 0 });
    delete process.env.GEMINI_IMAGE_MODEL;
    delete process.env.GEMINI_IMAGE_FALLBACK_MODEL;
  });

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.EXTRACTOR_ENABLED;
    else process.env.EXTRACTOR_ENABLED = previousEnabled;
    if (previousHashes === undefined) delete process.env.EXTRACTOR_TOKEN_SHA256_LIST;
    else process.env.EXTRACTOR_TOKEN_SHA256_LIST = previousHashes;
    if (previousGemini === undefined) delete process.env.RECIPE_GEMINI_API_KEY;
    else process.env.RECIPE_GEMINI_API_KEY = previousGemini;
    if (previousImageModel === undefined) delete process.env.GEMINI_IMAGE_MODEL;
    else process.env.GEMINI_IMAGE_MODEL = previousImageModel;
    if (previousImageFallback === undefined) delete process.env.GEMINI_IMAGE_FALLBACK_MODEL;
    else process.env.GEMINI_IMAGE_FALLBACK_MODEL = previousImageFallback;
    resetExtractorLimiterForTests();
    resetVideoAnalyzeCapsForTests();
    jest.restoreAllMocks();
  });

  function enable(): void {
    process.env.EXTRACTOR_ENABLED = '1';
    process.env.EXTRACTOR_TOKEN_SHA256_LIST = TOKEN_HASH;
    process.env.RECIPE_GEMINI_API_KEY = KEY;
  }

  function authHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
    };
  }

  it('rejects consent, image shape, and an oversized body before Gemini', async () => {
    enable();
    const headers = authHeaders();
    const missingConsent = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify({ images: [{ mimeType: 'image/jpeg', data: jpegImage(1).data }] }),
    });
    expect(missingConsent.status).toBe(403);
    expect(JSON.parse(missingConsent.body)).toEqual({
      ok: false,
      code: 'consent_required',
      message: '写真の解析には、このリクエストでの同意が必要です',
    });

    const none = await request({
      port,
      method: 'POST',
      path: '/api/image-analyze/start',
      headers,
      body: JSON.stringify(startRecord([])),
    });
    expect(JSON.parse(none.body).code).toBe('invalid_images');
    const five = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify(startRecord([1, 2, 3, 4, 5].map((seed) => jpegImage(seed)))),
    });
    expect(five.status).toBe(400);
    const png = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify({ geminiConsent: true, images: [{ mimeType: 'image/png', data: jpegImage(1).data }] }),
    });
    expect(JSON.parse(png.body).code).toBe('invalid_images');
    const bad = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify({ geminiConsent: true, images: [{ mimeType: 'image/jpeg', data: '@@@@' }] }),
    });
    expect(JSON.parse(bad.body).code).toBe('invalid_images');
    const magic = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64');
    const notJpeg = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify({ geminiConsent: true, images: [{ mimeType: 'image/jpeg', data: magic }] }),
    });
    expect(JSON.parse(notJpeg.body).code).toBe('invalid_images');

    const bulky = JSON.stringify({ geminiConsent: true, images: [], pad: 'a'.repeat(IMAGE_MAX_BODY_BYTES) });
    expect(Buffer.byteLength(bulky)).toBeGreaterThan(IMAGE_MAX_BODY_BYTES);
    const tooBig = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: bulky,
    });
    expect(tooBig.status).toBe(413);
    expect(JSON.parse(tooBig.body)).toMatchObject({ ok: false, code: 'request_too_large' });

    setImageBodyReadTimeoutForTests(80);
    try {
      const stalled = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: '/image-analyze/start',
            headers: { ...headers, 'content-length': '80' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.write('{"geminiConsent":true');
      });
      expect(stalled.status).toBe(408);
      expect(JSON.parse(stalled.body)).toMatchObject({ ok: false, code: 'request_timeout' });
    } finally {
      setImageBodyReadTimeoutForTests();
    }
  });

  it('keeps image caps apart from video caps and logs no image, handle, or model text', async () => {
    enable();
    const logs: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => fakeResponse(200, { id: 'interactionOk1', status: 'in_progress' }));
    const headers = authHeaders();
    for (let i = 0; i < IMAGE_START_CAP_PER_TOKEN; i += 1) {
      const res = await request({
        port,
        method: 'POST',
        path: '/image-analyze/start',
        headers,
        body: JSON.stringify(startRecord([jpegImage(i + 1)])),
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).model).toBe('primary');
    }
    const video = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body: JSON.stringify({ videoId: 'dQw4w9WgXcQ', start: 0, end: 30, youtubeConsent: true, geminiConsent: true }),
    });
    expect(video.status).toBe(200);
    const seventh = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers,
      body: JSON.stringify(startRecord([jpegImage(99)])),
    });
    expect(seventh.status).toBe(429);
    expect(JSON.parse(seventh.body).code).toBe('rate_limited');
    expect(fetchMock).toHaveBeenCalledTimes(IMAGE_START_CAP_PER_TOKEN + 1);

    const image = jpegImage(3);
    const joined = logs.join('\n');
    expect(joined).toContain('"event":"image_start"');
    expect(joined).not.toContain(image.data);
    const handle = JSON.parse(
      (
        await request({
          port,
          method: 'POST',
          path: '/api/image-analyze/start',
          headers,
          body: JSON.stringify(startRecord([image])),
        })
      ).body,
    ).handle as string;
    expect(typeof handle).toBe('string');
    expect(logs.join('\n')).not.toContain(handle);
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('uses a valid image model override and ignores an invalid one', async () => {
    enable();
    const seen: string[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (body.model) seen.push(body.model);
      return fakeResponse(200, { id: 'interactionOk1' });
    });
    process.env.GEMINI_IMAGE_MODEL = 'custom-image-1';
    process.env.GEMINI_IMAGE_FALLBACK_MODEL = 'NOT VALID';
    const custom = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers: authHeaders(),
      body: JSON.stringify(startRecord([jpegImage(4)])),
    });
    expect(custom.status).toBe(200);
    expect(seen).toEqual(['custom-image-1']);
    process.env.GEMINI_IMAGE_MODEL = 'Has Space';
    const fallback = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers: authHeaders(),
      body: JSON.stringify(startRecord([jpegImage(5)])),
    });
    expect(fallback.status).toBe(200);
    expect(seen[1]).toBe(IMAGE_MODEL_DEFAULT);
  });

  it('shares one Gemini call between concurrent identical image starts', async () => {
    enable();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      await gate;
      return fakeResponse(200, { id: 'interactionOk1' });
    });
    const body = JSON.stringify(startRecord([jpegImage(6)]));
    const headers = authHeaders();
    const first = request({ port, method: 'POST', path: '/image-analyze/start', headers, body });
    const second = request({ port, method: 'POST', path: '/image-analyze/start', headers, body });
    await new Promise((resolve) => setTimeout(resolve, 40));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(JSON.parse(a.body).handle).toBe(JSON.parse(b.body).handle);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a video handle on image status and an image handle on video status', async () => {
    enable();
    const now = Date.now();
    const video = issueHandle({
      token: TOKEN,
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      interactionId: 'interactionOk1',
      apiKey: KEY,
      issuedAtMs: now,
    });
    const image = issueImageHandle({
      token: TOKEN,
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now,
    });
    const imageStatus = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(video ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(imageStatus.status).toBe(400);
    expect(JSON.parse(imageStatus.body).code).toBe('invalid_handle');
    const videoStatus = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(image ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(videoStatus.status).toBe(403);
    expect(JSON.parse(videoStatus.body).code).toBe('invalid_handle');
    const expired = issueImageHandle({
      token: TOKEN,
      interactionId: 'expiredInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now - IMAGE_HANDLE_TTL_MS - 5_000,
    });
    const expiredStatus = await request({
      port,
      method: 'GET',
      path: `/api/image-analyze/status?handle=${encodeURIComponent(expired ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(expiredStatus.status).toBe(410);
    expect(JSON.parse(expiredStatus.body).code).toBe('expired_handle');
  });

  it('returns normalized recipes without a deleted field, and 410 after the interaction is gone', async () => {
    enable();
    const logs: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    const title = '雑誌限定肉じゃがABC';
    let deleted = false;
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') {
        deleted = true;
        return fakeResponse(500, {});
      }
      return fakeResponse(
        200,
        completedPayload(modelText([recipeDraft({ title, servingsText: '2人分' })])),
      );
    });
    const now = Date.now();
    const handle = issueImageHandle({
      token: TOKEN,
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 2,
      apiKey: KEY,
      issuedAtMs: now - 61_000,
    });
    const res = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(handle ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { status: string; recipes: ImageRecipeDraft[]; deleted?: boolean; model: string };
    expect(body.status).toBe('completed');
    expect(body.model).toBe('primary');
    expect(body.recipes[0]?.title).toBe(title);
    expect(body.recipes[0]?.servings).toBe(2);
    expect(body.deleted).toBeUndefined();
    expect(deleted).toBe(true);
    const joined = logs.join('\n');
    expect(joined).toContain('"event":"image_status"');
    expect(joined).toContain('"deleted":false');
    expect(joined).not.toContain(title);
    expect(joined).not.toContain(handle ?? 'missing-handle');

    jest.spyOn(global, 'fetch').mockImplementation(async () => fakeResponse(404, {}));
    const gone = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(handle ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(gone.status).toBe(410);
    expect(JSON.parse(gone.body).code).toBe('result_gone');
  });

  it('returns fallbackAvailable false before 60 seconds and true after, and never for a fallback handle', async () => {
    enable();
    jest.spyOn(global, 'fetch').mockImplementation(async () => fakeResponse(200, { status: 'in_progress' }));
    const now = Date.now();
    const fresh = issueImageHandle({
      token: TOKEN,
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now - 1_000,
    });
    const early = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(fresh ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(JSON.parse(early.body)).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: false });
    const aged = issueImageHandle({
      token: TOKEN,
      interactionId: 'interactionOk1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now - 60_000,
    });
    const later = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(aged ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(JSON.parse(later.body)).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: true });
    const fallback = issueImageHandle({
      token: TOKEN,
      interactionId: 'fallbackInteract1',
      role: 'fallback',
      modelId: IMAGE_FALLBACK_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: now - 120_000,
    });
    const role = await request({
      port,
      method: 'GET',
      path: `/image-analyze/status?handle=${encodeURIComponent(fallback ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(JSON.parse(role.body)).toMatchObject({ ok: true, status: 'in_progress', fallbackAvailable: false });
  });

  it('maps a primary 503 to a fallback handle and a repeated fallbackOf to 409', async () => {
    enable();
    let posts = 0;
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return fakeResponse(200, {});
      posts += 1;
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (body.model === IMAGE_MODEL_DEFAULT) return fakeResponse(503, { error: { code: 'UNAVAILABLE' } });
      return fakeResponse(200, { id: 'fallbackInteract1' });
    });
    const first = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers: authHeaders(),
      body: JSON.stringify(startRecord([jpegImage(7)])),
    });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body).model).toBe('fallback');
    expect(posts).toBe(2);
    const primary = issueImageHandle({
      token: TOKEN,
      interactionId: 'primaryInteract1',
      role: 'primary',
      modelId: IMAGE_MODEL_DEFAULT,
      imageCount: 1,
      apiKey: KEY,
      issuedAtMs: Date.now(),
    });
    const started = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers: authHeaders(),
      body: JSON.stringify(startRecord([jpegImage(8)], { fallbackOf: primary })),
    });
    expect(started.status).toBe(200);
    expect(JSON.parse(started.body).model).toBe('fallback');
    const again = await request({
      port,
      method: 'POST',
      path: '/image-analyze/start',
      headers: authHeaders(),
      body: JSON.stringify(startRecord([jpegImage(8)], { fallbackOf: primary })),
    });
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).code).toBe('fallback_used');
  });
});

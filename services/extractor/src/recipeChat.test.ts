import { createHash } from 'node:crypto';
import http from 'node:http';

import { resetExtractorLimiterForTests } from './handler';
import {
  buildChatInput,
  CHAT_FALLBACK_AFTER_MS,
  CHAT_GEMINI_TIMEOUT_MS,
  CHAT_THINKING_LEVEL,
  GEMINI_CHAT_FALLBACK_MODEL,
  GEMINI_CHAT_MODEL,
  parseChatBody,
  parseModelReply,
  runRecipeChat,
} from './recipeChat';
import { createExtractorServer } from './server';

const TOKEN = 'device-token-for-chat-tests';
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

const RECIPE = {
  title: '肉じゃが',
  description: null,
  servings: 2,
  totalMinutes: 30,
  ingredients: [
    { name: 'じゃがいも', quantity: 2, unit: '個', note: null },
    { name: '塩', quantity: null, unit: null, note: '少々' },
  ],
  steps: ['切る', '煮る'],
};

function geminiResponse(status: number, payload: unknown): Response {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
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

function completed(modelJson: unknown): unknown {
  return {
    id: 'v1_x',
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(modelJson) }] }],
  };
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

function hang(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = () => reject(abortError());
    if (!signal) return;
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function requestModel(init?: RequestInit): string {
  const model = requestBody(init).model;
  return typeof model === 'string' ? model : '';
}

const HEDGE = { fallbackAfterMs: 50, deadlineMs: 400, minFallbackRemainingMs: 20 };

function useChatFakeTimers(): void {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'hrtime', 'performance'],
  });
}

describe('parseChatBody', () => {
  it('requires a boolean true consent', () => {
    expect(parseChatBody({ recipe: RECIPE, messages: [{ role: 'user', text: 'hi' }] })).toEqual({
      ok: false,
      code: 'consent_required',
    });
    expect(
      parseChatBody({ geminiConsent: 'true', recipe: RECIPE, messages: [{ role: 'user', text: 'hi' }] }),
    ).toMatchObject({ ok: false, code: 'consent_required' });
  });

  it('rejects a conversation that does not end with the user', () => {
    expect(
      parseChatBody({
        geminiConsent: true,
        recipe: RECIPE,
        messages: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'hello' },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'invalid_messages' });
  });

  it('rejects an oversized recipe', () => {
    const steps = Array.from({ length: 41 }, () => 'x');
    expect(
      parseChatBody({ geminiConsent: true, recipe: { ...RECIPE, steps }, messages: [{ role: 'user', text: 'a' }] }),
    ).toMatchObject({ ok: false, code: 'invalid_recipe' });
  });

  it('rejects negative quantities and fractional minutes', () => {
    const bad1 = { ...RECIPE, ingredients: [{ name: 'a', quantity: -1, unit: null, note: null }] };
    const bad2 = { ...RECIPE, totalMinutes: 1.5 };
    for (const recipe of [bad1, bad2]) {
      expect(
        parseChatBody({ geminiConsent: true, recipe, messages: [{ role: 'user', text: 'a' }] }),
      ).toMatchObject({ ok: false, code: 'invalid_recipe' });
    }
  });
});

describe('buildChatInput', () => {
  it('puts the recipe in the first user turn and maps roles to step types', () => {
    const input = buildChatInput(RECIPE, [
      { role: 'user', text: '減塩にして' },
      { role: 'assistant', text: '了解です' },
      { role: 'user', text: 'もっと' },
    ]);
    expect(input.map((step) => step.type)).toEqual(['user_input', 'model_output', 'user_input']);
    expect(input[0]?.content[0]?.text).toContain('"title":"肉じゃが"');
    expect(input[0]?.content[0]?.text).toContain('減塩にして');
    expect(input[2]?.content[0]?.text).toBe('もっと');
  });
});

describe('parseModelReply', () => {
  it('keeps the reply and drops a malformed proposal', () => {
    expect(parseModelReply(JSON.stringify({ reply: 'はい', recipe: { title: '' } }))).toEqual({
      reply: 'はい',
      proposal: null,
    });
  });

  it('rejects non-JSON and a blank reply', () => {
    expect(parseModelReply('not json')).toBeNull();
    expect(parseModelReply(JSON.stringify({ reply: '  ', recipe: null }))).toBeNull();
  });
});

describe('runRecipeChat', () => {
  beforeEach(() => {
    useChatFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends a stateless structured request and returns the validated proposal', async () => {
    const proposal = { ...RECIPE, servings: 4, ingredients: [{ name: 'じゃがいも', quantity: 4, unit: '個', note: null }] };
    const fetchImpl = jest.fn(async () => geminiResponse(200, completed({ reply: '4人分にしました', recipe: proposal })));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: '4人分に' }],
      fetchImpl,
      apiKey: 'test-key',
    });
    expect(result).toEqual({
      ok: true,
      reply: '4人分にしました',
      proposal,
      model: 'primary',
      fallbackTried: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(url).not.toContain('test-key');
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.store).toBe(false);
    expect(sent.background).toBeUndefined();
    expect(sent.model).toBe(GEMINI_CHAT_MODEL);
    expect(GEMINI_CHAT_MODEL).toBe('gemini-4-hydrogen');
    expect(GEMINI_CHAT_FALLBACK_MODEL).toBe('gemini-3.5-flash-lite');
    expect(CHAT_FALLBACK_AFTER_MS).toBe(12_000);
    expect(CHAT_GEMINI_TIMEOUT_MS).toBe(30_000);
    expect(sent.generation_config).toEqual({ thinking_level: CHAT_THINKING_LEVEL });
    expect(CHAT_THINKING_LEVEL).toBe('low');
    expect(sent.response_format).toMatchObject({ type: 'text', mime_type: 'application/json' });
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
  });

  it('does not request the fallback when the primary answers quickly', async () => {
    const fetchImpl = jest.fn(async () => geminiResponse(200, completed({ reply: '速い', recipe: null })));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({ ok: true, reply: '速い', proposal: null, model: 'primary', fallbackTried: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(HEDGE.fallbackAfterMs);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, fastInit] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(requestModel(fastInit)).toBe(GEMINI_CHAT_MODEL);
  });

  it('uses the fallback when the primary is slow, and aborts the primary fetch', async () => {
    let primarySignal: AbortSignal | undefined;
    let primaryAbortedInFlight = false;
    const started = Date.now();
    const fetchImpl = jest.fn(async (_url, init) => {
      const model = requestModel(init);
      if (model === GEMINI_CHAT_MODEL) {
        primarySignal = init?.signal;
        try {
          await wait(200, init?.signal);
        } catch (error) {
          primaryAbortedInFlight = true;
          throw error;
        }
        return geminiResponse(200, completed({ reply: '遅い主系', recipe: null }));
      }
      return geminiResponse(200, completed({ reply: 'フォールバック', recipe: null }));
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    await jest.advanceTimersByTimeAsync(HEDGE.fallbackAfterMs);
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      reply: 'フォールバック',
      proposal: null,
      model: 'fallback',
      fallbackTried: true,
    });
    expect(Date.now() - started).toBe(HEDGE.fallbackAfterMs);
    expect(primaryAbortedInFlight).toBe(true);
    expect(primarySignal?.aborted).toBe(true);
  });

  it('keeps a late primary win and aborts the in-flight fallback', async () => {
    let fallbackSignal: AbortSignal | undefined;
    let fallbackAbortedInFlight = false;
    const started = Date.now();
    const fetchImpl = jest.fn(async (_url, init) => {
      const model = requestModel(init);
      if (model === GEMINI_CHAT_MODEL) {
        await wait(80, init?.signal);
        return geminiResponse(200, completed({ reply: '主系が勝った', recipe: null }));
      }
      fallbackSignal = init?.signal;
      try {
        await wait(200, init?.signal);
      } catch (error) {
        fallbackAbortedInFlight = true;
        throw error;
      }
      return geminiResponse(200, completed({ reply: 'フォールバック', recipe: null }));
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    await jest.advanceTimersByTimeAsync(80);
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      reply: '主系が勝った',
      proposal: null,
      model: 'primary',
      fallbackTried: true,
    });
    expect(Date.now() - started).toBe(80);
    expect(fallbackAbortedInFlight).toBe(true);
    expect(fallbackSignal?.aborted).toBe(true);
  });

  it('starts the fallback immediately when the primary returns 503', async () => {
    const started = Date.now();
    const fetchImpl = jest.fn(async (_url, init) => {
      const model = requestModel(init);
      if (model === GEMINI_CHAT_MODEL) return geminiResponse(503, { error: { status: 'UNAVAILABLE' } });
      return geminiResponse(200, completed({ reply: '即フォールバック', recipe: null }));
    });
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 80,
      deadlineMs: 400,
      minFallbackRemainingMs: 20,
    });
    expect(result).toMatchObject({ ok: true, reply: '即フォールバック', model: 'fallback', fallbackTried: true });
    expect(Date.now()).toBe(started);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('clears the hedge timer when the fallback starts early', async () => {
    let releaseFallback: (value: Response) => void = () => undefined;
    const fallbackGate = new Promise<Response>((resolve) => {
      releaseFallback = resolve;
    });
    const fetchImpl = jest.fn((_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return Promise.resolve(geminiResponse(503, { error: { status: 'UNAVAILABLE' } }));
      }
      return fallbackGate;
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 80,
      deadlineMs: 400,
      minFallbackRemainingMs: 20,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const armed = jest.getTimerCount();
    expect(armed).toBeGreaterThan(0);
    await jest.advanceTimersByTimeAsync(80);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(armed);
    releaseFallback(geminiResponse(200, completed({ reply: '即', recipe: null })));
    await expect(pending).resolves.toMatchObject({ ok: true, model: 'fallback', fallbackTried: true });
  });

  it('returns quota_exhausted when both attempts are 429', async () => {
    const fetchImpl = jest.fn(async () => geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } }));
    const quota = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(quota).toEqual({ ok: false, code: 'quota_exhausted', fallbackTried: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('returns ok when the primary is 429 and the fallback answers', async () => {
    const fetchImpl = jest.fn(async (_url, init) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
      }
      return geminiResponse(200, completed({ reply: '枠はフォールバック', recipe: null }));
    });
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({
      ok: true,
      reply: '枠はフォールバック',
      proposal: null,
      model: 'fallback',
      fallbackTried: true,
    });
  });

  it('times out once at the overall deadline when both hang', async () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
    const fallbackAfterMs = 40;
    const deadlineMs = 200;
    const started = Date.now();
    let fallbackSignal: AbortSignal | undefined;
    let fallbackAbortedAt: number | undefined;
    const fetchImpl = jest.fn((_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_FALLBACK_MODEL && init?.signal) {
        fallbackSignal = init.signal;
        init.signal.addEventListener('abort', () => {
          fallbackAbortedAt = Date.now();
        });
      }
      return hang(init?.signal);
    });
    let settled = false;
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs,
      deadlineMs,
      minFallbackRemainingMs: 20,
    }).then((result) => {
      settled = true;
      return result;
    });

    await jest.advanceTimersByTimeAsync(fallbackAfterMs - 1);
    const timersBeforeFallback = setTimeoutSpy.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The fallback fetch must be armed with the time still left, not a fresh
    // full deadline. A fresh deadline would schedule `deadlineMs` again and
    // would still be pending at `deadlineMs` if that fetch ignored abort.
    expect(setTimeoutSpy.mock.calls.slice(timersBeforeFallback).map((call) => Number(call[1]))).toEqual([
      deadlineMs - fallbackAfterMs,
    ]);

    await jest.advanceTimersByTimeAsync(deadlineMs - fallbackAfterMs - 1);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(Date.now() - started).toBe(deadlineMs - 1);

    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, code: 'timeout', fallbackTried: true });
    expect(Date.now() - started).toBe(deadlineMs);
    expect(fallbackSignal?.aborted).toBe(true);
    expect(fallbackAbortedAt).toBeLessThanOrEqual(started + deadlineMs);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('finishes at the deadline when fetch ignores abort', async () => {
    const fallbackAfterMs = 40;
    const deadlineMs = 200;
    const started = Date.now();
    const fetchImpl = jest.fn(() => new Promise<Response>(() => undefined));
    let settled = false;
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs,
      deadlineMs,
      minFallbackRemainingMs: 20,
    }).then((result) => {
      settled = true;
      return result;
    });
    await jest.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, code: 'timeout', fallbackTried: true });
    expect(Date.now() - started).toBe(deadlineMs);
    // A fallback given a fresh full deadline would still have its fetch timer armed.
    expect(jest.getTimerCount()).toBe(0);
  });

  it('returns timeout when the primary reply is invalid and the fallback hangs', async () => {
    const deadlineMs = 200;
    const started = Date.now();
    let settled = false;
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return geminiResponse(200, { status: 'completed', steps: [] });
      }
      return hang(init?.signal);
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 50,
      deadlineMs,
      minFallbackRemainingMs: 20,
    }).then((result) => {
      settled = true;
      return result;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, code: 'timeout', fallbackTried: true });
    expect(Date.now() - started).toBe(deadlineMs);
  });

  it('returns quota_exhausted when the primary is 429 and the fallback times out', async () => {
    const deadlineMs = 200;
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
      }
      return hang(init?.signal);
    });
    let settled = false;
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 50,
      deadlineMs,
      minFallbackRemainingMs: 20,
    }).then((result) => {
      settled = true;
      return result;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, code: 'quota_exhausted', fallbackTried: true });
  });

  it('returns quota_exhausted when the primary times out and the fallback is 429', async () => {
    const fallbackAfterMs = 40;
    const deadlineMs = 200;
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) return hang(init?.signal);
      return geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
    });
    let settled = false;
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs,
      deadlineMs,
      minFallbackRemainingMs: 20,
    }).then((result) => {
      settled = true;
      return result;
    });
    await jest.advanceTimersByTimeAsync(fallbackAfterMs);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(deadlineMs - fallbackAfterMs);
    await expect(pending).resolves.toEqual({ ok: false, code: 'quota_exhausted', fallbackTried: true });
  });

  it('returns quota_exhausted when the primary is a gemini error and the fallback is 429', async () => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) return geminiResponse(500, { error: { status: 'INTERNAL' } });
      return geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } });
    });
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({ ok: false, code: 'quota_exhausted', fallbackTried: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('uses a valid fallback when the primary response is invalid', async () => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return geminiResponse(200, { status: 'completed', steps: [] });
      }
      return geminiResponse(200, completed({ reply: '直せました', recipe: null }));
    });
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({
      ok: true,
      reply: '直せました',
      proposal: null,
      model: 'fallback',
      fallbackTried: true,
    });
  });

  it('returns invalid_response when both attempts are invalid', async () => {
    const fetchImpl = jest.fn(async () => geminiResponse(200, { status: 'completed', steps: [] }));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({ ok: false, code: 'invalid_response', fallbackTried: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('cancels an in-progress body read when that attempt loses', async () => {
    let readerCancelled = false;
    let markPull: () => void = () => undefined;
    const pulled = new Promise<void>((resolve) => {
      markPull = resolve;
    });
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        // A raw body, not `new Response(stream)`: that constructor can pull the
        // source itself, which is not the read this race is meant to stop.
        const stream = new ReadableStream<Uint8Array>({
          pull() {
            markPull();
            return new Promise(() => undefined);
          },
          cancel() {
            readerCancelled = true;
          },
        });
        return {
          status: 200,
          headers: { get: () => null },
          body: stream,
          text: () => new Promise<string>(() => undefined),
        } as unknown as Response;
      }
      return geminiResponse(200, completed({ reply: 'フォールバック', recipe: null }));
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 50,
      deadlineMs: 400,
      minFallbackRemainingMs: 20,
    });
    await pulled;
    expect(readerCancelled).toBe(false);
    await jest.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toEqual({
      ok: true,
      reply: 'フォールバック',
      proposal: null,
      model: 'fallback',
      fallbackTried: true,
    });
    expect(readerCancelled).toBe(true);
  });

  it('does not read the body when the attempt is already cancelled', async () => {
    let pulled = false;
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        await wait(80);
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled = true;
            controller.enqueue(new TextEncoder().encode('{}'));
            controller.close();
          },
        }, { highWaterMark: 0 }); // no eager pull: only a real read pulls
        return {
          status: 200,
          headers: { get: () => null },
          body: stream,
          text: async () => {
            pulled = true;
            return '{}';
          },
        } as unknown as Response;
      }
      return geminiResponse(200, completed({ reply: 'lite', recipe: null }));
    });
    const pending = runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 20,
      deadlineMs: 400,
      minFallbackRemainingMs: 10,
    });
    await jest.advanceTimersByTimeAsync(20);
    await expect(pending).resolves.toMatchObject({ ok: true, model: 'fallback', reply: 'lite' });
    await jest.advanceTimersByTimeAsync(80);
    expect(pulled).toBe(false);
  });

  it('returns the primary gemini_error when both attempts are 502', async () => {
    const fetchImpl = jest.fn(async () => geminiResponse(502, { error: { status: 'INTERNAL' } }));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      ...HEDGE,
    });
    expect(result).toEqual({ ok: false, code: 'gemini_error', fallbackTried: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends the fallback without generation_config and keeps thinking_level on the primary', async () => {
    const bodies: Record<string, unknown>[] = [];
    const headers: Record<string, string>[] = [];
    const fetchImpl = jest.fn(async (_url, init) => {
      bodies.push(requestBody(init));
      headers.push(init?.headers as Record<string, string>);
      if (requestModel(init) === GEMINI_CHAT_MODEL) {
        return geminiResponse(503, { error: { status: 'UNAVAILABLE' } });
      }
      return geminiResponse(200, completed({ reply: 'lite', recipe: null }));
    });
    await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: '減塩にして' }],
      fetchImpl,
      apiKey: 'test-key',
      ...HEDGE,
    });
    expect(bodies).toHaveLength(2);
    const primary = bodies[0]!;
    const fallback = bodies[1]!;
    expect(primary.model).toBe(GEMINI_CHAT_MODEL);
    expect(primary.generation_config).toEqual({ thinking_level: 'low' });
    expect(primary.store).toBe(false);
    expect(fallback.model).toBe(GEMINI_CHAT_FALLBACK_MODEL);
    expect(fallback).not.toHaveProperty('generation_config');
    expect(fallback.store).toBe(false);
    expect(fallback.background).toBeUndefined();
    expect(fallback.system_instruction).toBe(primary.system_instruction);
    expect(fallback.input).toEqual(primary.input);
    expect(fallback.response_format).toEqual(primary.response_format);
    expect(headers[0]?.['x-goog-api-key']).toBe('test-key');
    expect(headers[1]?.['x-goog-api-key']).toBe('test-key');
    expect(headers[0]?.['Api-Revision']).toBe(headers[1]?.['Api-Revision']);
  });

  it('does not start the fallback when the primary fails with too little time left', async () => {
    const fetchImpl = jest.fn(async () => geminiResponse(503, { error: { status: 'UNAVAILABLE' } }));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl,
      apiKey: 'k',
      fallbackAfterMs: 50,
      deadlineMs: 400,
      minFallbackRemainingMs: 1_000,
    });
    expect(result).toEqual({ ok: false, code: 'gemini_error', fallbackTried: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, onlyInit] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(requestModel(onlyInit)).toBe(GEMINI_CHAT_MODEL);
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

function post(port: number, path: string, body: unknown, token = TOKEN): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('POST /recipe-chat', () => {
  let server: http.Server;
  let port = 0;
  const saved = {
    enabled: process.env.EXTRACTOR_ENABLED,
    hashes: process.env.EXTRACTOR_TOKEN_SHA256_LIST,
    gemini: process.env.RECIPE_GEMINI_API_KEY,
  };

  beforeAll(async () => {
    server = createExtractorServer();
    port = await listen(server);
  });

  afterAll(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    resetExtractorLimiterForTests();
    process.env.EXTRACTOR_ENABLED = '1';
    process.env.EXTRACTOR_TOKEN_SHA256_LIST = TOKEN_HASH;
    process.env.RECIPE_GEMINI_API_KEY = 'server-key';
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [name, value] of [
      ['EXTRACTOR_ENABLED', saved.enabled],
      ['EXTRACTOR_TOKEN_SHA256_LIST', saved.hashes],
      ['RECIPE_GEMINI_API_KEY', saved.gemini],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const body = { geminiConsent: true, recipe: RECIPE, messages: [{ role: 'user', text: '減塩にして' }] };

  it('returns the reply and proposal, and logs no recipe text', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => geminiResponse(200, completed({ reply: '塩を減らしました', recipe: RECIPE })));
    const res = await post(port, '/api/recipe-chat', body);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, reply: '塩を減らしました', proposal: RECIPE });
    expect(JSON.parse(res.body).model).toBeUndefined();
    expect(JSON.parse(res.body).fallbackTried).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const logged = jest.mocked(console.log).mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('"event":"recipe_chat"');
    expect(logged).toContain('"model":"primary"');
    expect(logged).toContain('"fallback":false');
    expect(logged).not.toContain('肉じゃが');
    expect(logged).not.toContain('減塩');
    expect(logged).not.toContain('塩を減らしました');
    expect(logged).not.toContain('server-key');
  });

  it('keeps the HTTP body unchanged when the fallback answers, and logs model/fallback', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      if (requestModel(init as RequestInit) === GEMINI_CHAT_MODEL) {
        return geminiResponse(503, { error: { status: 'UNAVAILABLE' } });
      }
      return geminiResponse(200, completed({ reply: 'フォールバック返事', recipe: null }));
    });
    const res = await post(port, '/api/recipe-chat', body);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, reply: 'フォールバック返事', proposal: null });
    const logged = jest.mocked(console.log).mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('"model":"fallback"');
    expect(logged).toContain('"fallback":true');
    expect(logged).not.toContain('肉じゃが');
    expect(logged).not.toContain('フォールバック返事');
    expect(logged).not.toContain('減塩');
  });

  it('accepts a body larger than the 4KB extract limit', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => geminiResponse(200, completed({ reply: 'ok', recipe: null })));
    const steps = Array.from({ length: 30 }, (_, index) => `手順${index}`.padEnd(200, 'あ'));
    const res = await post(port, '/recipe-chat', { ...body, recipe: { ...RECIPE, steps } });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, reply: 'ok', proposal: null });
  });

  it('refuses without consent before calling Gemini', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const res = await post(port, '/recipe-chat', { ...body, geminiConsent: false });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'consent_required' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 401 for a wrong token and 503 when Gemini is not configured', async () => {
    expect((await post(port, '/recipe-chat', body, 'wrong')).status).toBe(401);
    delete process.env.RECIPE_GEMINI_API_KEY;
    const res = await post(port, '/recipe-chat', body);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'gemini_not_configured' });
  });

  it('rate limits per token after 40 turns in the window', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => geminiResponse(200, completed({ reply: 'ok', recipe: null })));
    for (let i = 0; i < 40; i += 1) {
      expect((await post(port, '/recipe-chat', body)).status).toBe(200);
    }
    const res = await post(port, '/recipe-chat', body);
    expect(res.status).toBe(429);
  });

  it('maps a Gemini failure to 502 gemini_error', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => geminiResponse(500, { error: { status: 'INTERNAL' } }));
    const res = await post(port, '/recipe-chat', body);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'gemini_error' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const models = fetchMock.mock.calls.map((call) => requestModel(call[1]));
    expect(models).toEqual([GEMINI_CHAT_MODEL, GEMINI_CHAT_FALLBACK_MODEL]);
  });

  it('returns 429 quota_exhausted when both models are rate limited', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } }));
    const res = await post(port, '/api/recipe-chat', body);
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toEqual({
      ok: false,
      code: 'quota_exhausted',
      message: '動画解析の利用枠に達しました',
    });
  });

  it('returns 504 timeout when both hedged calls hang', async () => {
    useChatFakeTimers();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation((_url, init) => {
      markStarted();
      return hang(init?.signal);
    });
    const pending = post(port, '/api/recipe-chat', body);
    await started;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(CHAT_FALLBACK_AFTER_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const models = fetchMock.mock.calls.map((call) => requestModel(call[1]));
    expect(models).toEqual([GEMINI_CHAT_MODEL, GEMINI_CHAT_FALLBACK_MODEL]);
    await jest.advanceTimersByTimeAsync(CHAT_GEMINI_TIMEOUT_MS - CHAT_FALLBACK_AFTER_MS);
    const res = await pending;
    expect(res.status).toBe(504);
    expect(JSON.parse(res.body)).toEqual({
      ok: false,
      code: 'timeout',
      message: '取得がタイムアウトしました',
    });
  });
});

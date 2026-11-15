import { createHash } from 'node:crypto';
import http from 'node:http';

import { resetExtractorLimiterForTests } from './handler';
import { buildChatInput, CHAT_THINKING_LEVEL, GEMINI_CHAT_MODEL, parseChatBody, parseModelReply, runRecipeChat } from './recipeChat';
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
  it('sends a stateless structured request and returns the validated proposal', async () => {
    const proposal = { ...RECIPE, servings: 4, ingredients: [{ name: 'じゃがいも', quantity: 4, unit: '個', note: null }] };
    const fetchImpl = jest.fn(async () => geminiResponse(200, completed({ reply: '4人分にしました', recipe: proposal })));
    const result = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: '4人分に' }],
      fetchImpl,
      apiKey: 'test-key',
    });
    expect(result).toEqual({ ok: true, reply: '4人分にしました', proposal });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(url).not.toContain('test-key');
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.store).toBe(false);
    expect(sent.background).toBeUndefined();
    expect(sent.model).toBe(GEMINI_CHAT_MODEL);
    expect(GEMINI_CHAT_MODEL).toBe('gemini-4-hydrogen');
    expect(sent.generation_config).toEqual({ thinking_level: CHAT_THINKING_LEVEL });
    expect(CHAT_THINKING_LEVEL).toBe('low');
    expect(sent.response_format).toMatchObject({ type: 'text', mime_type: 'application/json' });
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
  });

  it('maps a 429 to quota_exhausted and a broken body to invalid_response', async () => {
    const quota = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl: async () => geminiResponse(429, { error: { status: 'RESOURCE_EXHAUSTED' } }),
      apiKey: 'k',
    });
    expect(quota).toEqual({ ok: false, code: 'quota_exhausted' });
    const broken = await runRecipeChat({
      recipe: RECIPE,
      messages: [{ role: 'user', text: 'a' }],
      fetchImpl: async () => geminiResponse(200, { status: 'completed', steps: [] }),
      apiKey: 'k',
    });
    expect(broken).toEqual({ ok: false, code: 'invalid_response' });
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
  });

  const body = { geminiConsent: true, recipe: RECIPE, messages: [{ role: 'user', text: '減塩にして' }] };

  it('returns the reply and proposal, and logs no recipe text', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => geminiResponse(200, completed({ reply: '塩を減らしました', recipe: RECIPE })));
    const res = await post(port, '/api/recipe-chat', body);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, reply: '塩を減らしました', proposal: RECIPE });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const logged = jest.mocked(console.log).mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('"event":"recipe_chat"');
    expect(logged).not.toContain('肉じゃが');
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
    jest.spyOn(global, 'fetch').mockImplementation(async () => geminiResponse(500, { error: { status: 'INTERNAL' } }));
    const res = await post(port, '/recipe-chat', body);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'gemini_error' });
  });
});

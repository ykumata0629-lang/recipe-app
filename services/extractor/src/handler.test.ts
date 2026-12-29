import { createHash } from 'node:crypto';
import http from 'node:http';

import { resetExtractorLimiterForTests, setBodyReadTimeoutForTests } from './handler';
import { createExtractorServer } from './server';
import { START_CAP_PER_TOKEN, issueHandle, resetVideoAnalyzeCapsForTests } from './videoAnalyze';

const TOKEN = 'device-token-for-tests';
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
const OTHER_TOKEN = 'second-device-token-for-tests';
const OTHER_TOKEN_HASH = createHash('sha256').update(OTHER_TOKEN, 'utf8').digest('hex');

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
}): Promise<{ status: number; cacheControl: string; body: string }> {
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
          const cache = res.headers['cache-control'];
          resolve({
            status: res.statusCode ?? 0,
            cacheControl: Array.isArray(cache) ? (cache[0] ?? '') : (cache ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('extractor HTTP handler', () => {
  let server: http.Server;
  let port = 0;
  const previousEnabled = process.env.EXTRACTOR_ENABLED;
  const previousHashes = process.env.EXTRACTOR_TOKEN_SHA256_LIST;
  const previousGemini = process.env.RECIPE_GEMINI_API_KEY;
  const previousYoutube = process.env.YOUTUBE_API_KEY;

  beforeAll(async () => {
    server = createExtractorServer();
    port = await listen(server);
  });

  afterAll(async () => {
    await close(server);
  });

  beforeEach(() => {
    resetExtractorLimiterForTests();
  });

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.EXTRACTOR_ENABLED;
    else process.env.EXTRACTOR_ENABLED = previousEnabled;
    if (previousHashes === undefined) delete process.env.EXTRACTOR_TOKEN_SHA256_LIST;
    else process.env.EXTRACTOR_TOKEN_SHA256_LIST = previousHashes;
    if (previousGemini === undefined) delete process.env.RECIPE_GEMINI_API_KEY;
    else process.env.RECIPE_GEMINI_API_KEY = previousGemini;
    if (previousYoutube === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = previousYoutube;
    resetVideoAnalyzeCapsForTests();
    jest.restoreAllMocks();
  });

  function enable(): void {
    process.env.EXTRACTOR_ENABLED = '1';
    process.env.EXTRACTOR_TOKEN_SHA256_LIST = TOKEN_HASH;
  }

  it('returns 405 and no-store for a non-POST', async () => {
    enable();
    const res = await request({ port, method: 'GET', path: '/extract' });
    expect(res.status).toBe(405);
    expect(res.cacheControl).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'method_not_allowed' });
  });

  it('returns 415 and no-store when the body is not JSON', async () => {
    enable();
    const res = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: {
        'content-type': 'text/plain',
        authorization: `Bearer ${TOKEN}`,
      },
      body: 'hello',
    });
    expect(res.status).toBe(415);
    expect(res.cacheControl).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'unsupported_media_type' });
  });

  it('returns 413 and no-store when the body exceeds 4KB', async () => {
    enable();
    const body = JSON.stringify({ url: `https://example.com/${'a'.repeat(5000)}` });
    const res = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        authorization: `Bearer ${TOKEN}`,
      },
      body,
    });
    expect(res.status).toBe(413);
    expect(res.cacheControl).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'request_too_large' });
  });

  it('returns 503 and no-store when the service is not configured', async () => {
    delete process.env.EXTRACTOR_ENABLED;
    delete process.env.EXTRACTOR_TOKEN_SHA256_LIST;
    const missing = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: '{"url":"https://example.com/a"}',
    });
    expect(missing.status).toBe(503);
    expect(missing.cacheControl).toBe('no-store');
    expect(JSON.parse(missing.body)).toMatchObject({ ok: false, code: 'not_configured' });

    process.env.EXTRACTOR_ENABLED = '1';
    delete process.env.EXTRACTOR_TOKEN_SHA256_LIST;
    const noList = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: '{"url":"https://example.com/a"}',
    });
    expect(noList.status).toBe(503);
    expect(noList.cacheControl).toBe('no-store');

    process.env.EXTRACTOR_ENABLED = '0';
    process.env.EXTRACTOR_TOKEN_SHA256_LIST = TOKEN_HASH;
    const disabled = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: '{"url":"https://example.com/a"}',
    });
    expect(disabled.status).toBe(503);
    expect(disabled.cacheControl).toBe('no-store');
  });

  it('returns 401 and no-store for a missing or wrong token', async () => {
    enable();
    const missing = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: { 'content-type': 'application/json' },
      body: '{"url":"http://127.0.0.1/secret"}',
    });
    expect(missing.status).toBe(401);
    expect(missing.cacheControl).toBe('no-store');
    expect(missing.body).not.toContain('127.0.0.1');
    expect(JSON.parse(missing.body)).toMatchObject({ ok: false, code: 'unauthorized' });

    const wrong = await request({
      port,
      method: 'POST',
      path: '/extract',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer not-the-token',
      },
      body: '{"url":"http://127.0.0.1/secret"}',
    });
    expect(wrong.status).toBe(401);
    expect(wrong.cacheControl).toBe('no-store');
  });

  it('does not log the URL, query, or token', async () => {
    enable();
    const secret = 'query-secret-value';
    const logs: string[] = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((message?: unknown) => {
      logs.push(String(message));
    });
    try {
      const res = await request({
        port,
        method: 'POST',
        path: '/extract',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({ url: `http://127.0.0.1/path?token=${secret}` }),
      });
      expect(res.cacheControl).toBe('no-store');
      const packed = `${logs.join('\n')}\n${res.body}`;
      expect(packed).not.toContain(secret);
      expect(packed).not.toContain(TOKEN);
      expect(packed).not.toContain('127.0.0.1');
    } finally {
      spy.mockRestore();
    }
  });

  it('calls the YouTube API only when the body consent flag is true', async () => {
    enable();
    const previousKey = process.env.YOUTUBE_API_KEY;
    delete process.env.YOUTUBE_API_KEY;
    const watch = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    try {
      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      };
      const missing = await request({
        port,
        method: 'POST',
        path: '/extract',
        headers,
        body: JSON.stringify({ url: watch }),
      });
      expect(JSON.parse(missing.body)).toMatchObject({ ok: false, code: 'youtube_consent_required' });

      const textFlag = await request({
        port,
        method: 'POST',
        path: '/extract',
        headers,
        body: JSON.stringify({ url: watch, youtubeConsent: 'true' }),
      });
      expect(JSON.parse(textFlag.body)).toMatchObject({ ok: false, code: 'youtube_consent_required' });

      const granted = await request({
        port,
        method: 'POST',
        path: '/extract',
        headers,
        body: JSON.stringify({ url: watch, youtubeConsent: true }),
      });
      expect(JSON.parse(granted.body)).toMatchObject({ ok: false, code: 'youtube_not_configured' });
    } finally {
      if (previousKey === undefined) delete process.env.YOUTUBE_API_KEY;
      else process.env.YOUTUBE_API_KEY = previousKey;
    }
  });

  function authHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
    };
  }

  function geminiJson(status: number, payload: unknown): Response {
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

  it('requires both consent flags on plan and plans clips from duration', async () => {
    enable();
    delete process.env.YOUTUBE_API_KEY;
    const watch = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const headers = authHeaders();

    const missing = await request({
      port,
      method: 'POST',
      path: '/video-analyze/plan',
      headers,
      body: JSON.stringify({ url: watch, youtubeConsent: true }),
    });
    expect(missing.status).toBe(403);
    expect(JSON.parse(missing.body)).toMatchObject({ ok: false, code: 'consent_required' });

    const textFlag = await request({
      port,
      method: 'POST',
      path: '/api/video-analyze/plan',
      headers,
      body: JSON.stringify({ url: watch, youtubeConsent: true, geminiConsent: 'true' }),
    });
    expect(textFlag.status).toBe(403);
    expect(JSON.parse(textFlag.body)).toMatchObject({ ok: false, code: 'consent_required' });

    const badUrl = await request({
      port,
      method: 'POST',
      path: '/video-analyze/plan',
      headers,
      body: JSON.stringify({ url: 'https://example.com/nope', youtubeConsent: true, geminiConsent: true }),
    });
    expect(badUrl.status).toBe(400);
    expect(JSON.parse(badUrl.body)).toMatchObject({ ok: false, code: 'invalid_url' });

    const planned = await request({
      port,
      method: 'POST',
      path: '/video-analyze/plan',
      headers,
      body: JSON.stringify({ url: watch, durationSec: 200, youtubeConsent: true, geminiConsent: true }),
    });
    expect(planned.status).toBe(200);
    expect(JSON.parse(planned.body)).toEqual({
      ok: true,
      videoId: 'dQw4w9WgXcQ',
      durationSec: 200,
      clips: [
        { start: 0, end: 180 },
        { start: 170, end: 200 },
      ],
    });

    const unknown = await request({
      port,
      method: 'POST',
      path: '/api/video-analyze/plan',
      headers,
      body: JSON.stringify({ url: watch, youtubeConsent: true, geminiConsent: true }),
    });
    expect(unknown.status).toBe(200);
    expect(JSON.parse(unknown.body)).toEqual({
      ok: true,
      videoId: 'dQw4w9WgXcQ',
      durationSec: null,
      clips: [{ start: 0, end: 180 }],
      warning: 'duration_unknown',
    });
  });

  it('rejects start when Gemini is unset and rate-limits the start after the per-token daily cap', async () => {
    enable();
    delete process.env.RECIPE_GEMINI_API_KEY;
    resetVideoAnalyzeCapsForTests();
    const headers = authHeaders();
    const body = JSON.stringify({
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      youtubeConsent: true,
      geminiConsent: true,
    });
    const missing = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body,
    });
    expect(missing.status).toBe(503);
    const missingBody = JSON.parse(missing.body) as { message?: string; code?: string };
    expect(missingBody).toEqual({ ok: false, code: 'gemini_not_configured', message: '動画解析が未設定です' });
    expect(missing.body.includes('RECIPE_GEMINI_API_KEY')).toBe(false);

    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => geminiJson(200, { id: 'interactionOk1' }));

    const first = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    expect(first.status).toBe(200);
    const firstBody = JSON.parse(first.body) as { handle?: string; interactionId?: string };
    expect(firstBody).toMatchObject({
      ok: true,
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
    });
    expect(typeof firstBody.handle).toBe('string');
    expect(firstBody.interactionId).toBeUndefined();
    expect(first.body.includes('interactionOk1')).toBe(false);

    for (let i = 0; i < START_CAP_PER_TOKEN - 1; i += 1) {
      const again = await request({
        port,
        method: 'POST',
        path: '/video-analyze/start',
        headers,
        body: JSON.stringify({
          videoId: 'dQw4w9WgXcQ',
          start: i + 1,
          end: 40 + i,
          youtubeConsent: true,
          geminiConsent: true,
        }),
      });
      expect(again.status).toBe(200);
      expect(again.body.includes('interactionOk1')).toBe(false);
    }
    const blocked = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        start: 20,
        end: 50,
        youtubeConsent: true,
        geminiConsent: true,
      }),
    });
    expect(blocked.status).toBe(429);
    expect(JSON.parse(blocked.body)).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(JSON.parse(blocked.body).handle).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(START_CAP_PER_TOKEN);
    fetchMock.mockRestore();
  });

  it('replays the same handle inside the idempotency window without another Gemini call or cap', async () => {
    enable();
    resetVideoAnalyzeCapsForTests();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const headers = authHeaders();
    const body = JSON.stringify({
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      youtubeConsent: true,
      geminiConsent: true,
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => geminiJson(200, { id: 'interactionOk1' }));
    const first = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    const second = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    expect(first.status).toBe(200);
    expect(JSON.parse(second.body).handle).toBe(JSON.parse(first.body).handle);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (let i = 0; i < START_CAP_PER_TOKEN - 1; i += 1) {
      const other = await request({
        port,
        method: 'POST',
        path: '/video-analyze/start',
        headers,
        body: JSON.stringify({
          videoId: 'dQw4w9WgXcQ',
          start: i + 1,
          end: 31 + i,
          youtubeConsent: true,
          geminiConsent: true,
        }),
      });
      expect(other.status).toBe(200);
    }
    const capped = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        start: 90,
        end: 120,
        youtubeConsent: true,
        geminiConsent: true,
      }),
    });
    expect(capped.status).toBe(429);
    const replay = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    expect(replay.status).toBe(200);
    expect(JSON.parse(replay.body).handle).toBe(JSON.parse(first.body).handle);
    expect(fetchMock).toHaveBeenCalledTimes(START_CAP_PER_TOKEN);
    fetchMock.mockRestore();
  });

  it('refunds the start cap when Gemini fails and still returns the id when Gemini succeeds', async () => {
    enable();
    resetVideoAnalyzeCapsForTests();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const headers = authHeaders();
    const body = JSON.stringify({
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      youtubeConsent: true,
      geminiConsent: true,
    });
    let calls = 0;
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return geminiJson(500, { error: { message: 'temporary' } });
      return geminiJson(200, { id: 'interactionOk2' });
    });
    const failed = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    expect(failed.status).toBe(502);
    expect(JSON.parse(failed.body)).toMatchObject({ ok: false, code: 'gemini_error' });
    expect(failed.body.includes('interactionOk2')).toBe(false);

    for (let i = 0; i < START_CAP_PER_TOKEN; i += 1) {
      const again = await request({
        port,
        method: 'POST',
        path: '/video-analyze/start',
        headers,
        body: JSON.stringify({
          videoId: 'dQw4w9WgXcQ',
          start: i,
          end: 30 + i,
          youtubeConsent: true,
          geminiConsent: true,
        }),
      });
      expect(again.status).toBe(200);
      expect(again.body.includes('interactionOk2')).toBe(false);
      expect(JSON.parse(again.body).interactionId).toBeUndefined();
      expect(typeof JSON.parse(again.body).handle).toBe('string');
    }
    expect(calls).toBe(START_CAP_PER_TOKEN + 1);
    const blocked = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        start: 80,
        end: 100,
        youtubeConsent: true,
        geminiConsent: true,
      }),
    });
    expect(blocked.status).toBe(429);
    expect(calls).toBe(START_CAP_PER_TOKEN + 1);
    fetchMock.mockRestore();
  });

  it('keeps the cap on timeout and invalid_response, and refunds a definite HTTP error', async () => {
    enable();
    resetVideoAnalyzeCapsForTests();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const headers = authHeaders();
    const clip = (start: number) =>
      JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        start,
        end: start + 20,
        youtubeConsent: true,
        geminiConsent: true,
      });
    let calls = 0;
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('timeout');
        error.name = 'TimeoutError';
        throw error;
      }
      if (calls === 2) return geminiJson(200, { status: 'completed' });
      if (calls === 3) return geminiJson(500, { error: { message: 'temporary' } });
      return geminiJson(200, { id: 'interactionOk3' });
    });
    const timedOut = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body: clip(0) });
    expect(timedOut.status).toBe(504);
    expect(JSON.parse(timedOut.body)).toMatchObject({ ok: false, code: 'timeout' });
    const malformed = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body: clip(1) });
    expect(malformed.status).toBe(502);
    expect(JSON.parse(malformed.body)).toMatchObject({ ok: false, code: 'gemini_error' });
    const httpError = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body: clip(2) });
    expect(httpError.status).toBe(502);
    const kept = 2;
    for (let i = 0; i < START_CAP_PER_TOKEN - kept; i += 1) {
      const ok = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body: clip(10 + i) });
      expect(ok.status).toBe(200);
    }
    const blocked = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body: clip(40) });
    expect(blocked.status).toBe(429);
    expect(calls).toBe(START_CAP_PER_TOKEN + 1);
    fetchMock.mockRestore();
  });

  it('polls status only for an authenticated caller and omits the raw model payload', async () => {
    enable();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const sentinel = 'RAW_MODEL_SENTINEL_7f3a';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const href = String(url);
      if (href.endsWith('/interactionOk1')) {
        return geminiJson(200, {
          status: 'completed',
          debugNote: sentinel,
          model_output: JSON.stringify({
            observations: [
              {
                kind: 'material',
                name: '塩',
                amountText: '少々',
                group: null,
                text: null,
                timeSec: 4,
                evidence: 'audio',
                provenance: 'in_process',
              },
            ],
          }),
        });
      }
      return geminiJson(200, { status: 'in_progress', model_output: sentinel });
    });

    const handleFor = (interactionId: string, start: number, end: number, issuedAtMs = Date.now()) => {
      const handle = issueHandle({
        token: TOKEN,
        videoId: 'dQw4w9WgXcQ',
        start,
        end,
        interactionId,
        apiKey: 'test-gemini-key',
        issuedAtMs,
      });
      if (!handle) throw new Error('handle');
      return handle;
    };
    const doneHandle = handleFor('interactionOk1', 0, 30);
    const pendingHandle = handleFor('interactionPending1', 0, 30);

    const unauth = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(doneHandle)}&start=0&end=30`,
    });
    expect(unauth.status).toBe(401);
    expect(JSON.parse(unauth.body)).toMatchObject({ ok: false, code: 'unauthorized' });

    const rawId = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?id=interactionOk1&start=0&end=30',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(rawId.status).toBe(400);
    expect(JSON.parse(rawId.body)).toMatchObject({ ok: false, code: 'invalid_handle', message: '解析の再開情報が不正です' });
    expect(rawId.body.includes('interactionOk1')).toBe(false);

    const done = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(doneHandle)}&start=0&end=30`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(done.status).toBe(200);
    const doneBody = JSON.parse(done.body) as { observations?: unknown };
    expect(doneBody).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '塩',
          amountText: '少々',
          group: null,
          absSec: 4,
          evidence: 'audio',
          clipId: '0-30',
          clipStartSec: 0,
          clipEndSec: 30,
          provenance: 'in_process',
        },
      ],
    });
    expect(done.body.includes(sentinel)).toBe(false);
    expect(done.body.includes('model_output')).toBe(false);
    expect(done.body.includes('interactionOk1')).toBe(false);
    expect(done.body.includes(doneHandle)).toBe(false);

    const pending = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(pendingHandle)}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(pending.status).toBe(200);
    const pendingBody = JSON.parse(pending.body) as { observations?: unknown; status?: string };
    expect(pendingBody).toEqual({ ok: true, status: 'in_progress' });
    expect(pendingBody.observations).toBeUndefined();

    const bad = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?handle=not-a-handle&start=0&end=30',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body)).toMatchObject({ ok: false, code: 'invalid_handle' });

    const mismatch = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(doneHandle)}&start=1&end=30`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(mismatch.status).toBe(400);
    expect(JSON.parse(mismatch.body)).toMatchObject({ ok: false, code: 'invalid_clip' });

    const otherDevice = issueHandle({
      token: 'other-device-token',
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      interactionId: 'interactionOk1',
      apiKey: 'test-gemini-key',
      issuedAtMs: Date.now(),
    });
    const foreign = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(otherDevice ?? '')}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(foreign.status).toBe(403);
    expect(JSON.parse(foreign.body)).toMatchObject({ ok: false, code: 'invalid_handle' });

    const parts = doneHandle.split('.');
    const mac = Buffer.from(parts[2] ?? '', 'base64url');
    mac[0] = mac[0]! ^ 0xff;
    parts[2] = mac.toString('base64url');
    const flipped = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(parts.join('.'))}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(flipped.status).toBe(403);
    expect(JSON.parse(flipped.body)).toMatchObject({ ok: false, code: 'invalid_handle' });

    const expiredHandle = handleFor('interactionOk1', 0, 30, Date.now() - 25 * 60 * 60 * 1000);
    const expired = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(expiredHandle)}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(expired.status).toBe(403);
    expect(JSON.parse(expired.body)).toMatchObject({
      ok: false,
      code: 'expired_handle',
      message: '解析の再開期限が切れています',
    });
    expect(expired.body.includes('interactionOk1')).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockRestore();
  });

  it('returns 502 gemini_error when a completed interaction has no model text', async () => {
    enable();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      geminiJson(200, {
        id: 'v1_TESTONLY_INTERACTION',
        status: 'completed',
        object: 'interaction',
        steps: [
          {
            type: 'user_input',
            content: [{ type: 'text', text: 'placeholder prompt, not production' }],
          },
          { type: 'thought', signature: 'test-signature-not-real' },
        ],
      }),
    );
    const handle = issueHandle({
      token: TOKEN,
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      interactionId: 'interactionOk1',
      apiKey: 'test-gemini-key',
      issuedAtMs: Date.now(),
    });
    if (!handle) throw new Error('handle');
    const res = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(handle)}&start=0&end=30`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({
      ok: false,
      code: 'gemini_error',
      message: '動画解析に失敗しました',
    });
    expect(res.body.includes('v1_TESTONLY_INTERACTION')).toBe(false);
    expect(res.body.includes('test-signature-not-real')).toBe(false);
    expect(res.body.includes('model_output')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns 404 not_found for an unknown route', async () => {
    enable();
    const res = await request({ port, method: 'GET', path: '/nope' });
    expect(res.status).toBe(404);
    expect(res.cacheControl).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('limits failed auth per address and then refuses even a valid token', async () => {
    enable();
    const body = JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', durationSec: 60, youtubeConsent: true, geminiConsent: true });
    const bad = { 'content-type': 'application/json', authorization: 'Bearer wrong-token' };
    for (let i = 0; i < 20; i += 1) {
      const res = await request({ port, method: 'POST', path: '/video-analyze/plan', headers: bad, body });
      expect(res.status).toBe(401);
    }
    const limited = await request({ port, method: 'POST', path: '/video-analyze/plan', headers: bad, body });
    expect(limited.status).toBe(429);
    const valid = await request({ port, method: 'POST', path: '/video-analyze/plan', headers: authHeaders(), body });
    expect(valid.status).toBe(429);
    expect(JSON.parse(valid.body)).toMatchObject({ ok: false, code: 'rate_limited' });
  });

  it('keys the request limiter on the token hash, not the socket address', async () => {
    process.env.EXTRACTOR_ENABLED = '1';
    process.env.EXTRACTOR_TOKEN_SHA256_LIST = `${TOKEN_HASH},${OTHER_TOKEN_HASH}`;
    const body = JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', durationSec: 60, youtubeConsent: true, geminiConsent: true });
    for (let i = 0; i < 30; i += 1) {
      const res = await request({ port, method: 'POST', path: '/video-analyze/plan', headers: authHeaders(), body });
      expect(res.status).toBe(200);
    }
    const capped = await request({ port, method: 'POST', path: '/video-analyze/plan', headers: authHeaders(), body });
    expect(capped.status).toBe(429);
    const other = await request({
      port,
      method: 'POST',
      path: '/video-analyze/plan',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${OTHER_TOKEN}` },
      body,
    });
    expect(other.status).toBe(200);
  });

  it('gives status polls their own larger limit, separate from start and plan', async () => {
    enable();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    jest.spyOn(global, 'fetch').mockImplementation(async () => geminiJson(200, { status: 'in_progress' }));
    const body = JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', durationSec: 60, youtubeConsent: true, geminiConsent: true });
    for (let i = 0; i < 30; i += 1) {
      await request({ port, method: 'POST', path: '/video-analyze/plan', headers: authHeaders(), body });
    }
    const handle = issueHandle({
      token: TOKEN,
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      interactionId: 'interactionPending1',
      apiKey: 'test-gemini-key',
      issuedAtMs: Date.now(),
    });
    if (!handle) throw new Error('handle');
    for (let i = 0; i < 100; i += 1) {
      const res = await request({
        port,
        method: 'GET',
        path: `/video-analyze/status?handle=${encodeURIComponent(handle)}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
    }
  });

  it('shares one Gemini call between concurrent identical starts', async () => {
    enable();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      await gate;
      return geminiJson(200, { id: 'interactionOk1' });
    });
    const body = JSON.stringify({ videoId: 'dQw4w9WgXcQ', start: 0, end: 30, youtubeConsent: true, geminiConsent: true });
    const first = request({ port, method: 'POST', path: '/video-analyze/start', headers: authHeaders(), body });
    const second = request({ port, method: 'POST', path: '/video-analyze/start', headers: authHeaders(), body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(JSON.parse(b.body).handle).toBe(JSON.parse(a.body).handle);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns 408 when the request body does not arrive before the deadline', async () => {
    enable();
    setBodyReadTimeoutForTests(100);
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: '/extract',
            headers: { ...authHeaders(), 'content-length': '100' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.write('{"url":');
      });
      expect(result.status).toBe(408);
      expect(JSON.parse(result.body)).toMatchObject({ ok: false, code: 'request_timeout' });
    } finally {
      setBodyReadTimeoutForTests();
    }
  });

  it('logs only allowlisted fields for plan, start, and status', async () => {
    enable();
    delete process.env.YOUTUBE_API_KEY;
    delete process.env.RECIPE_GEMINI_API_KEY;
    const info = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const handle = 'opaque-handle-do-not-log';
    const headers = authHeaders();
    const planned = await request({
      port,
      method: 'POST',
      path: '/video-analyze/plan',
      headers,
      body: JSON.stringify({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        durationSec: 30,
        youtubeConsent: true,
        geminiConsent: true,
        note: handle,
      }),
    });
    expect(planned.status).toBe(200);

    const started = await request({
      port,
      method: 'POST',
      path: '/video-analyze/start',
      headers,
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        start: 0,
        end: 30,
        youtubeConsent: true,
        geminiConsent: true,
      }),
    });
    expect(started.status).toBe(503);

    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const polled = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(handle)}&start=0&end=30`,
      headers,
    });
    expect(polled.status).toBe(400);

    const allowed = new Set([
      'event',
      'videoId',
      'start',
      'end',
      'status',
      'error',
      'durationMs',
      'outcome',
      'errorCode',
      'detail',
      'observations',
    ]);
    const lines = info.mock.calls
      .map((args) => args.map((part) => (typeof part === 'string' ? part : '')).join(''))
      .filter((line) => line.startsWith('{') && line.includes('"event":"video_'));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    let leaked = false;
    const parsed: Record<string, unknown>[] = [];
    for (const line of lines) {
      if (
        line.includes(TOKEN) ||
        line.includes(handle) ||
        line.includes('Bearer') ||
        line.includes('test-gemini-key') ||
        line.includes('Authorization')
      ) {
        leaked = true;
      }
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        parsed.push(row);
        for (const key of Object.keys(row)) {
          expect(allowed.has(key)).toBe(true);
        }
      } catch {
        leaked = true;
      }
    }
    expect(leaked).toBe(false);
    const planLog = parsed.find((row) => row.event === 'video_plan' && row.status === 200);
    const startLog = parsed.find((row) => row.event === 'video_start');
    const statusLog = parsed.find((row) => row.event === 'video_status');
    expect(planLog?.videoId).toBe('dQw4w9WgXcQ');
    expect(typeof planLog?.durationMs).toBe('number');
    expect(planLog != null && !('error' in planLog)).toBe(true);
    expect(startLog).toMatchObject({ status: 503, error: 'gemini_not_configured', start: 0, end: 30 });
    expect(statusLog).toMatchObject({ status: 400, error: 'invalid_handle', start: 0, end: 30 });
  });

  it('logs outcome, errorCode, and detail for a failed poll and never the message or ids', async () => {
    enable();
    process.env.RECIPE_GEMINI_API_KEY = 'test-gemini-key';
    const lines: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((message?: unknown) => {
      if (typeof message === 'string') lines.push(message);
    });
    const interactionId = 'v1_SECRET_INTERACTION';
    const secretMessage = 'end_offset past duration https://leak.example/secret';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      geminiJson(200, {
        id: interactionId,
        status: 'failed',
        error: { code: 400, status: 'INVALID_ARGUMENT', message: secretMessage },
      }),
    );
    const handle = issueHandle({
      token: TOKEN,
      videoId: 'dQw4w9WgXcQ',
      start: 510,
      end: 608,
      interactionId: 'interactionOk1',
      apiKey: 'test-gemini-key',
      issuedAtMs: Date.now(),
    });
    if (!handle) throw new Error('handle');
    const failed = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(handle)}&start=510&end=608`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(failed.status).toBe(200);
    expect(JSON.parse(failed.body)).toEqual({
      ok: true,
      status: 'failed',
      errorCode: 'gemini_failed',
      errorDetail: '400_INVALID_ARGUMENT',
    });
    expect(failed.body.includes(secretMessage)).toBe(false);
    expect(failed.body.includes(interactionId)).toBe(false);
    expect(failed.body.includes(handle)).toBe(false);
    expect(failed.body.includes('interactionOk1')).toBe(false);

    fetchMock.mockImplementation(async () =>
      geminiJson(200, {
        id: interactionId,
        status: 'completed',
        model_output: {
          observations: [
            {
              kind: 'step',
              name: null,
              amountText: null,
              group: null,
              text: '切る',
              timeSec: 1,
              evidence: 'audio',
              provenance: 'in_process',
            },
          ],
        },
      }),
    );
    const done = await request({
      port,
      method: 'GET',
      path: `/video-analyze/status?handle=${encodeURIComponent(handle)}&start=510&end=608`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(done.status).toBe(200);

    const parsed = lines
      .filter((line) => line.startsWith('{') && line.includes('"event":"video_status"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const failedLog = parsed.find((row) => row.outcome === 'failed');
    const doneLog = parsed.find((row) => row.outcome === 'completed');
    expect(failedLog).toMatchObject({
      event: 'video_status',
      status: 200,
      outcome: 'failed',
      errorCode: 'gemini_failed',
      error: 'gemini_failed',
      detail: '400_INVALID_ARGUMENT',
      videoId: 'dQw4w9WgXcQ',
      start: 510,
      end: 608,
    });
    expect(failedLog).not.toHaveProperty('observations');
    expect(doneLog).toMatchObject({ event: 'video_status', status: 200, outcome: 'completed', observations: 1 });
    const joined = lines.join('\n');
    expect(joined.includes(handle)).toBe(false);
    expect(joined.includes(interactionId)).toBe(false);
    expect(joined.includes('interactionOk1')).toBe(false);
    expect(joined.includes('test-gemini-key')).toBe(false);
    expect(joined.includes(secretMessage)).toBe(false);
    expect(joined.includes('https://')).toBe(false);
    expect(joined.includes(TOKEN)).toBe(false);
    fetchMock.mockRestore();
  });
});

import { createHash } from 'node:crypto';
import http from 'node:http';

import { createExtractorServer } from './server';
import { resetVideoAnalyzeCapsForTests } from './videoAnalyze';

const TOKEN = 'device-token-for-tests';
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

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

  it('rejects start when Gemini is unset and rate-limits the 7th start for one token', async () => {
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
    expect(JSON.parse(first.body)).toMatchObject({
      ok: true,
      interactionId: 'interactionOk1',
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
    });

    for (let i = 0; i < 5; i += 1) {
      const again = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
      expect(again.status).toBe(200);
    }
    const seventh = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
    expect(seventh.status).toBe(429);
    expect(JSON.parse(seventh.body)).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(JSON.parse(seventh.body).interactionId).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(6);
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

    for (let i = 0; i < 6; i += 1) {
      const again = await request({ port, method: 'POST', path: '/video-analyze/start', headers, body });
      expect(again.status).toBe(200);
      expect(JSON.parse(again.body).interactionId).toBe('interactionOk2');
    }
    expect(calls).toBe(7);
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

    const unauth = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?id=interactionOk1&start=0&end=30',
    });
    expect(unauth.status).toBe(401);
    expect(JSON.parse(unauth.body)).toMatchObject({ ok: false, code: 'unauthorized' });

    const done = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?id=interactionOk1&start=0&end=30',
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

    const pending = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?id=interactionPending1&start=0&end=30',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(pending.status).toBe(200);
    const pendingBody = JSON.parse(pending.body) as { observations?: unknown; status?: string };
    expect(pendingBody).toEqual({ ok: true, status: 'in_progress' });
    expect(pendingBody.observations).toBeUndefined();

    const bad = await request({
      port,
      method: 'GET',
      path: '/video-analyze/status?id=short&start=0&end=30',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body)).toMatchObject({ ok: false, code: 'invalid_interaction' });
    fetchMock.mockRestore();
  });
});

import { createHash } from 'node:crypto';
import http from 'node:http';

import { createExtractorServer } from './server';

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
});

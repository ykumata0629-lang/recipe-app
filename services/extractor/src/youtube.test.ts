import http from 'node:http';

import { extractRecipeFromUrl } from './extract';
import { fetchYoutubeSnippet } from './youtube';

const ID = 'dQw4w9WgXcQ';
const API_KEY = 'SUPER_SECRET_KEY_123';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchYoutubeSnippet', () => {
  it('returns youtube_not_configured and does not call fetch when the key is missing', async () => {
    let called = false;
    const result = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: '   ',
      fetchImpl: async () => {
        called = true;
        throw new Error('should not fetch');
      },
    });
    expect(called).toBe(false);
    expect(result).toEqual({
      ok: false,
      code: 'youtube_not_configured',
      message: 'YouTube APIキーが設定されていません',
    });
  });

  it('calls only the fixed googleapis videos.list endpoint', async () => {
    const urls: string[] = [];
    const result = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: API_KEY,
      fetchImpl: async (url) => {
        urls.push(url);
        return jsonResponse({
          items: [
            {
              id: ID,
              snippet: {
                title: '唐揚げ（2人分）',
                description: '【材料】（2人分）\n鶏もも肉 300g\n塩 少々\n\n【作り方】\n1. 切る\n',
                channelTitle: '料理ちゃん',
              },
            },
          ],
        });
      },
    });

    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('www.googleapis.com');
    expect(url.pathname).toBe('/youtube/v3/videos');
    expect(url.searchParams.get('part')).toBe('snippet');
    expect(url.searchParams.get('id')).toBe(ID);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.title).toBe('唐揚げ（2人分）');
      expect(result.servings).toBe(2);
      expect(result.ingredients.map((item) => item.quantity)).toEqual([300, null]);
      expect(result.steps).toEqual([{ text: '切る' }]);
    }
  });

  it('returns a controlled error for an API error and for empty items', async () => {
    const logs: string[] = [];
    const errorResult = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: API_KEY,
      log: (event) => logs.push(event),
      fetchImpl: async () => jsonResponse({ error: { message: `The key ${API_KEY} is bad` } }, 403),
    });
    expect(errorResult).toMatchObject({ ok: false, code: 'youtube_api_error' });

    const empty = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: API_KEY,
      log: (event) => logs.push(event),
      fetchImpl: async () => jsonResponse({ items: [] }),
    });
    expect(empty).toMatchObject({ ok: false, code: 'youtube_not_found' });
    expect(JSON.stringify({ errorResult, empty, logs })).not.toContain(API_KEY);
    expect(logs.join(' ')).not.toContain('http');
  });

  it('does not copy the key or request URL into errors when fetch throws', async () => {
    const logs: string[] = [];
    const result = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: API_KEY,
      log: (event) => logs.push(event),
      fetchImpl: async (url) => {
        throw new Error(`network down ${url}`);
      },
    });
    expect(result.ok).toBe(false);
    const packed = JSON.stringify({ result, logs });
    expect(packed).not.toContain(API_KEY);
    expect(packed).not.toContain('googleapis');
    expect(logs).toEqual(['youtube_api_error']);
  });

  it('does not follow redirects', async () => {
    let calls = 0;
    const result = await fetchYoutubeSnippet({
      videoId: ID,
      apiKey: API_KEY,
      fetchImpl: async () => {
        calls += 1;
        return new Response('', {
          status: 302,
          headers: { location: 'https://evil.example/steal?key=' + API_KEY },
        });
      },
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, code: 'youtube_api_error' });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });
});

describe('extractRecipeFromUrl youtube routing', () => {
  it('does not fetch a spoofed host through the YouTube API', async () => {
    const hosts: string[] = [];
    const server = http.createServer((req, res) => {
      hosts.push(String(req.headers.host ?? ''));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html></html>');
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('no port'));
      });
    });
    try {
      let apiCalled = false;
      const result = await extractRecipeFromUrl(`http://youtube.com.evil.com:${port}/watch?v=${ID}`, {
        apiKey: API_KEY,
        lookup: async () => ['127.0.0.1'],
        fetchImpl: async () => {
          apiCalled = true;
          throw new Error('youtube api should not run');
        },
        testHooks: {
          allowPort: (value) => value === port,
          allowNonPublicAddress: (address) => address === '127.0.0.1',
        },
      });
      expect(apiCalled).toBe(false);
      expect(hosts[0]?.startsWith('youtube.com.evil.com')).toBe(true);
      expect(result).toMatchObject({ ok: false, code: 'no_recipe' });
      expect(JSON.stringify(result)).not.toContain(API_KEY);
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses the API for an official video URL and never resolves DNS for it', async () => {
    const urls: string[] = [];
    const result = await extractRecipeFromUrl(WATCH, {
      apiKey: API_KEY,
      youtubeConsent: true,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      lookup: async () => {
        throw new Error('lookup should not run');
      },
      fetchImpl: async (url) => {
        urls.push(url);
        return jsonResponse({
          items: [{ id: ID, snippet: { title: '汁', description: '', channelTitle: 'C' } }],
        });
      },
    });
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).hostname).toBe('www.googleapis.com');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.drafts).toHaveLength(1);
      expect(result.drafts[0]?.provenance).toMatchObject({
        origin: 'youtube_data_api',
        videoId: ID,
        channelTitle: 'C',
        fetchedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-31T00:00:00.000Z',
        attributionText: 'YouTube提供のデータ',
      });
      expect(result.drafts[0]?.sourceUrl).toBe(WATCH);
    }
  });

  it('does not fetch YouTube HTML when the key is missing or the path is not a video', async () => {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      throw new Error('no fetch');
    };
    const missing = await extractRecipeFromUrl(WATCH, {
      apiKey: undefined,
      youtubeConsent: true,
      lookup: async () => {
        throw new Error('no dns');
      },
      fetchImpl,
    });
    expect(missing).toMatchObject({ ok: false, code: 'youtube_not_configured' });

    const playlist = await extractRecipeFromUrl('https://www.youtube.com/playlist?list=PL123', {
      apiKey: API_KEY,
      lookup: async () => {
        throw new Error('no dns');
      },
      fetchImpl,
    });
    expect(playlist).toMatchObject({ ok: false, code: 'youtube_unsupported' });

    const subdomain = await extractRecipeFromUrl(`https://evil.youtube.com/watch?v=${ID}`, {
      apiKey: API_KEY,
      lookup: async () => {
        throw new Error('no dns');
      },
      fetchImpl,
    });
    expect(subdomain).toMatchObject({ ok: false, code: 'youtube_unsupported' });
    expect(called).toBe(false);
  });

  it('does not call the YouTube API for a video URL without consent', async () => {
    let called = false;
    const result = await extractRecipeFromUrl(WATCH, {
      apiKey: API_KEY,
      lookup: async () => {
        throw new Error('no dns');
      },
      fetchImpl: async () => {
        called = true;
        throw new Error('no api');
      },
    });
    expect(called).toBe(false);
    expect(result).toMatchObject({ ok: false, code: 'youtube_consent_required' });
  });

  it('does not call the API when a general URL redirects to YouTube', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { location: `https://www.youtube.com/watch?v=${ID}` });
      res.end();
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('no port'));
      });
    });
    let called = false;
    try {
      const run = (youtubeConsent: boolean) =>
        extractRecipeFromUrl(`http://short.test:${port}/x`, {
          apiKey: API_KEY,
          youtubeConsent,
          lookup: async () => ['127.0.0.1'],
          fetchImpl: async () => {
            called = true;
            throw new Error('no api');
          },
          testHooks: {
            allowPort: (value) => value === port,
            allowNonPublicAddress: (address) => address === '127.0.0.1',
          },
        });
      const denied = await run(false);
      expect(called).toBe(false);
      expect(denied).toMatchObject({
        ok: false,
        code: 'redirected_to_youtube',
        videoUrl: WATCH,
      });
      const consented = await run(true);
      expect(called).toBe(false);
      expect(consented).toMatchObject({
        ok: false,
        code: 'redirected_to_youtube',
        videoUrl: WATCH,
      });
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

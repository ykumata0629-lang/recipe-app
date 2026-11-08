import { requestExtraction } from './extractorClient';

const ENDPOINT = 'https://extractor.example/extract';
const TOKEN = 'local-device-token';

function okDraftResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      drafts: [
        {
          title: 'Soup',
          description: null,
          servings: null,
          sourceUrl: 'https://example.com/soup',
          totalMinutes: null,
          ingredients: [],
          steps: [],
          provenance: null,
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('requestExtraction', () => {
  it('does not fetch when the extractor URL or the device token is missing', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return okDraftResponse();
    };
    const noEndpoint = await requestExtraction('https://example.com/soup', {
      endpoint: null,
      token: TOKEN,
      fetchImpl,
    });
    expect(noEndpoint).toMatchObject({ ok: false, code: 'extractor_not_configured' });

    const noToken = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: '  ',
      fetchImpl,
    });
    expect(noToken).toMatchObject({ ok: false, code: 'not_configured' });
    expect(calls).toBe(0);
  });

  it('does not fetch a private URL', async () => {
    let calls = 0;
    const result = await requestExtraction('http://127.0.0.1/admin', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () => {
        calls += 1;
        return okDraftResponse();
      },
    });
    expect(calls).toBe(0);
    expect(result).toMatchObject({ ok: false, code: 'ssrf_blocked' });
  });

  it('reports offline separately from a timeout', async () => {
    const offline = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () => {
        throw new TypeError('network down');
      },
    });
    expect(offline).toMatchObject({ ok: false, code: 'extractor_unreachable' });

    const timedOut = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    });
    expect(timedOut).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('reports a malformed response and maps 401 and 503', async () => {
    const malformed = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    });
    expect(malformed).toMatchObject({ ok: false, code: 'extractor_bad_response' });

    const unauthorized = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () => new Response('no', { status: 401 }),
    });
    expect(unauthorized).toMatchObject({ ok: false, code: 'unauthorized' });

    const unavailable = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () => new Response('no', { status: 503 }),
    });
    expect(unavailable).toMatchObject({ ok: false, code: 'not_configured' });
  });

  it('sends youtubeConsent only when asked and rejects a malformed YouTube provenance', async () => {
    const bodies: string[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      return okDraftResponse();
    };
    await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      youtubeConsent: true,
      fetchImpl,
    });
    expect(JSON.parse(bodies[0] ?? '{}')).toEqual({
      url: 'https://example.com/soup',
      youtubeConsent: true,
    });

    bodies.length = 0;
    await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl,
    });
    expect(JSON.parse(bodies[0] ?? '{}')).toEqual({ url: 'https://example.com/soup' });

    const malformed = await requestExtraction('https://example.com/soup', {
      endpoint: ENDPOINT,
      token: TOKEN,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            drafts: [
              {
                title: 'T',
                description: null,
                servings: null,
                sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                totalMinutes: null,
                ingredients: [],
                steps: [],
                provenance: { origin: 'youtube_data_api', videoId: 'nope' },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(malformed).toMatchObject({ ok: false, code: 'extractor_bad_response' });
  });
});

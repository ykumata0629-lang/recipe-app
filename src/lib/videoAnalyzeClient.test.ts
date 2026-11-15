import { GEMINI_TERMS_URL, GEMINI_FREE_TIER_CONSENT_JA, GEMINI_MODEL_ID, POLL_INTERVAL_MS, SESSION_TTL_MS } from '@/src/shared/gemini/constants';

import {
  VIDEO_PLAN_TIMEOUT_MS,
  VIDEO_START_TIMEOUT_MS,
  VIDEO_STATUS_TIMEOUT_MS,
  requestVideoPlan,
  requestVideoStart,
  requestVideoStatus,
} from './videoAnalyzeClient';

const BASE = 'https://extractor.example';
const TOKEN = 'local-device-token';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('gemini consent constants', () => {
  it('names the model, poll interval, one-day session, and a Japanese consent line with the terms URL', () => {
    expect(GEMINI_MODEL_ID).toBe('gemini-4-hydrogen');
    expect(POLL_INTERVAL_MS).toBe(8000);
    expect(SESSION_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(GEMINI_TERMS_URL).toBe('https://ai.google.dev/gemini-api/terms');
    expect(GEMINI_FREE_TIER_CONSENT_JA).toContain('無料枠では');
    expect(GEMINI_FREE_TIER_CONSENT_JA).toContain('人のレビュー担当者');
    expect(GEMINI_FREE_TIER_CONSENT_JA).toContain(GEMINI_TERMS_URL);
  });
});

describe('video analyze client', () => {
  it('uses a start and status timeout longer than the server Gemini timeout', () => {
    expect(VIDEO_PLAN_TIMEOUT_MS).toBe(15_000);
    expect(VIDEO_START_TIMEOUT_MS).toBeGreaterThan(20_000);
    expect(VIDEO_STATUS_TIMEOUT_MS).toBeGreaterThan(20_000);
    expect(VIDEO_START_TIMEOUT_MS).toBe(35_000);
    expect(VIDEO_STATUS_TIMEOUT_MS).toBe(35_000);
  });

  it('does not call the network without a token or a base URL', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return jsonResponse(200, { ok: true });
    };
    const noToken = await requestVideoPlan({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      youtubeConsent: true,
      geminiConsent: true,
      token: '  ',
      endpoint: BASE,
      fetchImpl,
    });
    expect(noToken).toMatchObject({ ok: false, code: 'not_configured' });
    const noBase = await requestVideoStart({
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      youtubeConsent: true,
      geminiConsent: true,
      token: TOKEN,
      endpoint: null,
      fetchImpl,
    });
    expect(noBase).toMatchObject({ ok: false, code: 'extractor_not_configured' });
    expect(calls).toBe(0);
  });

  it('sends only a bearer token and true consents, and drops unknown observation fields', async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({
        url: href,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (href.endsWith('/video-analyze/plan')) {
        return jsonResponse(200, {
          ok: true,
          videoId: 'dQw4w9WgXcQ',
          durationSec: null,
          clips: [{ start: 0, end: 180, extra: true }],
          warning: 'duration_unknown',
          raw: 'nope',
        });
      }
      if (href.endsWith('/video-analyze/start')) {
        return jsonResponse(200, {
          ok: true,
          handle: 'aaa.bbb.ccc',
          videoId: 'dQw4w9WgXcQ',
          start: 0,
          end: 30,
          secret: 'nope',
        });
      }
      return jsonResponse(200, {
        ok: true,
        status: 'completed',
        observations: [
          {
            kind: 'material',
            name: '架空塩',
            amountText: '少々',
            group: null,
            absSec: 4,
            evidence: 'audio',
            clipId: '0-30',
            provenance: 'in_process',
            debugNote: 'RAW',
          },
          { kind: 'other', name: 'drop' },
        ],
      });
    };

    const plan = await requestVideoPlan({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      youtubeConsent: true,
      geminiConsent: false,
      durationSec: 90,
      token: TOKEN,
      endpoint: `${BASE}/`,
      fetchImpl,
    });
    expect(plan).toEqual({
      ok: true,
      videoId: 'dQw4w9WgXcQ',
      durationSec: null,
      clips: [{ start: 0, end: 180 }],
      warning: 'duration_unknown',
    });

    const started = await requestVideoStart({
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
      youtubeConsent: true,
      geminiConsent: true,
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(started).toEqual({
      ok: true,
      handle: 'aaa.bbb.ccc',
      videoId: 'dQw4w9WgXcQ',
      start: 0,
      end: 30,
    });

    const status = await requestVideoStatus({
      handle: 'aaa.bbb.ccc',
      start: 0,
      end: 30,
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(status).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '架空塩',
          amountText: '少々',
          group: null,
          absSec: 4,
          evidence: 'audio',
          clipId: '0-30',
          provenance: 'in_process',
        },
      ],
    });

    const planBody = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    expect(planBody).toEqual({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      youtubeConsent: true,
      durationSec: 90,
    });
    expect(planBody.geminiConsent).toBeUndefined();
    const startBody = JSON.parse(seen[1]!.body) as Record<string, unknown>;
    expect(startBody.youtubeConsent).toBe(true);
    expect(startBody.geminiConsent).toBe(true);
    expect(seen[0]!.url).toBe(`${BASE}/video-analyze/plan`);
    expect(seen[2]!.url).toBe(`${BASE}/video-analyze/status?handle=aaa.bbb.ccc&start=0&end=30`);
    const packed = JSON.stringify(seen);
    expect(packed.includes('RECIPE_GEMINI')).toBe(false);
    expect(packed.toLowerCase().includes('youtube_api')).toBe(false);
    expect(packed.includes('AIza')).toBe(false);
    for (const call of seen) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('keeps an allowlisted errorDetail and drops free text', async () => {
    const accepted = await requestVideoStatus({
      handle: 'aaa.bbb.ccc',
      token: TOKEN,
      endpoint: BASE,
      fetchImpl: async () =>
        jsonResponse(200, {
          ok: true,
          status: 'failed',
          errorCode: 'gemini_failed',
          errorDetail: '400_INVALID_ARGUMENT',
        }),
    });
    expect(accepted).toEqual({
      ok: true,
      status: 'failed',
      errorCode: 'gemini_failed',
      errorDetail: '400_INVALID_ARGUMENT',
    });

    const leak = 'see https://leak.example/secret message';
    const dropped = await requestVideoStatus({
      handle: 'aaa.bbb.ccc',
      token: TOKEN,
      endpoint: BASE,
      fetchImpl: async () =>
        jsonResponse(200, {
          ok: true,
          status: 'failed',
          errorCode: 'not a code',
          errorDetail: leak,
        }),
    });
    expect(dropped).toEqual({ ok: true, status: 'failed', errorCode: 'unknown' });
    expect(JSON.stringify(dropped).includes('leak.example')).toBe(false);
    expect(JSON.stringify(dropped).includes(leak)).toBe(false);
  });
});

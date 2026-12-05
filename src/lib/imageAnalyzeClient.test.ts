import { IMAGE_ANALYZE_TIMEOUT_MS, requestImageStart, requestImageStatus } from './imageAnalyzeClient';
import {
  IMAGE_RESULT_GONE_MESSAGE,
  IMAGE_SERVER_DISABLED_MESSAGE,
  PHOTO_DAILY_LIMIT_MESSAGE,
} from './imageImport/messages';

const BASE = 'https://extractor.example';
const TOKEN = 'device-token';
const HANDLE = 'aaa.bbb.ccc';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('image analyze client', () => {
  it('uses a timeout longer than the server image deadline', () => {
    expect(IMAGE_ANALYZE_TIMEOUT_MS).toBe(35_000);
  });

  it('posts consent and jpeg bytes, then polls status without a body', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (String(url).endsWith('/image-analyze/start')) {
        return jsonResponse(200, { ok: true, handle: HANDLE, model: 'primary' });
      }
      return jsonResponse(200, {
        ok: true,
        status: 'completed',
        recipes: [
          {
            title: '肉じゃが',
            servingsText: '2人分',
            servings: 2,
            ingredients: [{ name: '牛肉', amountText: null, group: '肉', note: '', imageIndex: 0, raw: 'drop' }],
            steps: [{ heading: '下ごしらえ', text: '切る', imageIndex: 1 }],
            uncertain: [' ぼやけ '],
          },
        ],
        model: 'primary',
        modelId: 'magazine-model-id',
        secret: 'nope',
      });
    };

    const started = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(started).toEqual({ ok: true, handle: HANDLE, model: 'primary' });
    const start = seen[0]!;
    expect(start.method).toBe('POST');
    expect(start.url).toBe(`${BASE}/image-analyze/start`);
    expect(start.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(start.headers.accept).toBe('application/json');
    expect(start.headers['content-type']).toBe('application/json');
    expect(JSON.parse(start.body)).toEqual({
      geminiConsent: true,
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
    });

    const status = await requestImageStatus({ handle: HANDLE, token: TOKEN, endpoint: BASE, fetchImpl });
    expect(status).toEqual({
      ok: true,
      status: 'completed',
      model: 'primary',
      modelId: 'magazine-model-id',
      recipes: [
        {
          title: '肉じゃが',
          servingsText: '2人分',
          servings: 2,
          ingredients: [{ name: '牛肉', amountText: null, group: '肉', note: null, imageIndex: 0 }],
          steps: [{ heading: '下ごしらえ', text: '切る', imageIndex: 1 }],
          uncertain: ['ぼやけ'],
        },
      ],
    });
    const polled = seen[1]!;
    expect(polled.method).toBe('GET');
    expect(polled.url).toBe(`${BASE}/image-analyze/status?handle=${HANDLE}`);
    expect(polled.body).toBe('');
    expect(polled.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('sends fallbackOf once in the body and never a false consent', async () => {
    let body = '';
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      body = typeof init?.body === 'string' ? init.body : '';
      return jsonResponse(200, { ok: true, handle: 'ddd.eee.fff', model: 'fallback' });
    };
    const started = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      fallbackOf: HANDLE,
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(started).toEqual({ ok: true, handle: 'ddd.eee.fff', model: 'fallback' });
    expect(JSON.parse(body)).toEqual({
      geminiConsent: true,
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      fallbackOf: HANDLE,
    });
  });

  it('maps rate-limit and result_gone to fixed Japanese and drops the server text', async () => {
    const secret = 'https://extractor.example/device-token';
    const fetchImpl = async () => jsonResponse(429, { ok: false, code: 'quota_exhausted', message: secret });
    const limited = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(limited).toEqual({ ok: false, code: 'quota_exhausted', message: PHOTO_DAILY_LIMIT_MESSAGE });
    if (!limited.ok) expect(limited.message).not.toContain('http');

    const goneFetch = async () => jsonResponse(410, { ok: false, code: 'result_gone', message: secret });
    const gone = await requestImageStatus({ handle: HANDLE, token: TOKEN, endpoint: BASE, fetchImpl: goneFetch });
    expect(gone).toEqual({ ok: false, code: 'result_gone', message: IMAGE_RESULT_GONE_MESSAGE });

    const rateFetch = async () => jsonResponse(429, { ok: false, code: 'rate_limited', message: secret });
    const rated = await requestImageStatus({ handle: HANDLE, token: TOKEN, endpoint: BASE, fetchImpl: rateFetch });
    expect(rated).toMatchObject({ ok: false, code: 'rate_limited', message: PHOTO_DAILY_LIMIT_MESSAGE });
  });

  it('maps 503 JSON codes and keeps the token sentence for a missing token', async () => {
    const gemini = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      token: TOKEN,
      endpoint: BASE,
      fetchImpl: async () => jsonResponse(503, { ok: false, code: 'gemini_not_configured', message: 'https://secret' }),
    });
    expect(gemini).toEqual({ ok: false, code: 'gemini_not_configured', message: '写真の解析が未設定です' });

    const disabled = await requestImageStatus({
      handle: HANDLE,
      token: TOKEN,
      endpoint: BASE,
      fetchImpl: async () => jsonResponse(503, { ok: false, code: 'not_configured', message: 'https://secret' }),
    });
    expect(disabled).toEqual({ ok: false, code: 'not_configured', message: IMAGE_SERVER_DISABLED_MESSAGE });

    let fetched = false;
    const missing = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      token: '  ',
      endpoint: BASE,
      fetchImpl: async () => {
        fetched = true;
        return jsonResponse(503, { ok: false, code: 'not_configured' });
      },
    });
    expect(fetched).toBe(false);
    expect(missing).toEqual({ ok: false, code: 'not_configured', message: 'この端末の取り込みトークンが未入力です' });
  });

  it('does not pass a thrown URL through to the message', async () => {
    const fetchImpl = async () => {
      throw new Error('https://extractor.example/device-token');
    };
    const failed = await requestImageStart({
      images: [{ mimeType: 'image/jpeg', data: 'QQ==' }],
      token: TOKEN,
      endpoint: BASE,
      fetchImpl,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.message).toBe('取り込みサーバーに接続できませんでした');
      expect(failed.message).not.toContain('http');
      expect(failed.message).not.toContain(TOKEN);
    }
  });
});

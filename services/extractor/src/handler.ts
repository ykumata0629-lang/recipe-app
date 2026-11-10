import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createRateLimiter } from './abuse';
import { lookupAddresses } from './dnsLookup';
import { extractRecipeFromUrl } from './extract';
import { emitEvent } from './httpUtil';
import { failure } from './messages';
import {
  consumeStartCap,
  fetchOfficialDuration,
  issueHandle,
  lookupIdempotentStart,
  refundStartCap,
  rememberIdempotentStart,
  isClipSpan,
  isElevenCharVideoId,
  parsePublicVideoId,
  planClips,
  pollClip,
  startClip,
  verifyHandle,
} from './videoAnalyze';

const MAX_BODY = 4 * 1024;

/**
 * Per-instance best-effort limiter. Not shared across processes or isolates.
 * See createRateLimiter.
 */
const limiter = createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 });

/** Test-only. Clears the per-process IP limiter. */
export function resetExtractorLimiterForTests(): void {
  limiter.reset();
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(json);
}

function logCode(event: string): void {
  emitEvent((code) => {
    console.error(JSON.stringify({ event: code }));
  }, event);
}

function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? '/';
  try {
    const path = new URL(raw, 'http://127.0.0.1').pathname.replace(/\/$/, '');
    return path || '/';
  } catch {
    return '/';
  }
}

function routeOf(
  path: string,
): 'health' | 'extract' | 'video_plan' | 'video_start' | 'video_status' | 'other' {
  if (path === '/health') return 'health';
  if (path === '/extract' || path === '/api/extract' || path === '/') return 'extract';
  if (path === '/video-analyze/plan' || path === '/api/video-analyze/plan') return 'video_plan';
  if (path === '/video-analyze/start' || path === '/api/video-analyze/start') return 'video_start';
  if (path === '/video-analyze/status' || path === '/api/video-analyze/status') return 'video_status';
  return 'other';
}

/** Fail closed: missing, empty, or any non-sha256 entry disables the service. */
export function parseTokenHashList(raw: string | undefined): string[] | null {
  if (raw == null || raw.trim() === '') return null;
  const parts = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every((part) => /^[0-9a-f]{64}$/.test(part))) return null;
  return parts;
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer (\S+)$/.exec(value.trim());
  return match?.[1] ?? null;
}

/** Compare the token digest with every configured hash. Do not return early. */
export function tokenMatchesList(token: string | null, hashes: readonly string[]): boolean {
  const presented = createHash('sha256')
    .update(token ?? '', 'utf8')
    .digest();
  let matched = false;
  for (const hex of hashes) {
    const expected = Buffer.from(hex, 'hex');
    if (expected.length === presented.length && timingSafeEqual(presented, expected)) {
      matched = true;
    }
  }
  return token != null && token.length > 0 && matched;
}

function jsonContentType(req: IncomingMessage): boolean {
  const header = req.headers['content-type'];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  const media = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'application/json';
}

function readLimited(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > max) {
        req.pause();
        fail(Object.assign(new Error('too_large'), { code: 'too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => fail(new Error('read_error')));
  });
}

function configuredHashes(): { enabled: boolean; hashes: string[] | null } {
  return {
    enabled: process.env.EXTRACTOR_ENABLED === '1',
    hashes: parseTokenHashList(process.env.EXTRACTOR_TOKEN_SHA256_LIST),
  };
}

function bothConsents(body: Record<string, unknown>): boolean {
  return body.youtubeConsent === true && body.geminiConsent === true;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Clip plan. Duration comes from the body or, when absent and a YouTube key
 * is configured, videos.list?part=contentDetails. No job is stored.
 */
async function handleVideoPlan(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  if (!bothConsents(body)) {
    send(res, 403, failure('consent_required'));
    return;
  }
  if (typeof body.url !== 'string') {
    send(res, 400, failure('invalid_url'));
    return;
  }
  const videoId = parsePublicVideoId(body.url);
  if (!videoId) {
    send(res, 400, failure('invalid_url'));
    return;
  }

  let durationSec: number | null = null;
  if (body.durationSec != null) {
    if (typeof body.durationSec !== 'number' || !Number.isFinite(body.durationSec) || body.durationSec <= 0) {
      send(res, 400, failure('invalid_duration'));
      return;
    }
    durationSec = body.durationSec;
  } else {
    const apiKey = process.env.YOUTUBE_API_KEY?.trim() ?? '';
    if (apiKey) {
      durationSec = await fetchOfficialDuration({ videoId, apiKey, fetchImpl: fetch });
    }
  }

  if (durationSec == null) {
    send(res, 200, {
      ok: true,
      videoId,
      durationSec: null,
      clips: [{ start: 0, end: 180 }],
      warning: 'duration_unknown',
    });
    return;
  }

  let clips;
  try {
    clips = planClips(durationSec);
  } catch {
    send(res, 400, failure('invalid_duration'));
    return;
  }
  send(res, 200, { ok: true, videoId, durationSec, clips });
}

/** One background interaction. Caps are in-memory and not durable across isolates. */
async function handleVideoStart(
  res: ServerResponse,
  body: Record<string, unknown>,
  token: string,
): Promise<void> {
  if (!bothConsents(body)) {
    send(res, 403, failure('consent_required'));
    return;
  }
  const videoId = typeof body.videoId === 'string' ? body.videoId : '';
  const start = typeof body.start === 'number' ? body.start : Number.NaN;
  const end = typeof body.end === 'number' ? body.end : Number.NaN;
  if (!isElevenCharVideoId(videoId) || !isClipSpan(start, end)) {
    send(res, 400, failure('invalid_clip'));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    send(res, 503, failure('gemini_not_configured'));
    return;
  }
  const nowMs = Date.now();
  const hash = tokenHash(token);
  const replay = lookupIdempotentStart(hash, videoId, start, end, nowMs);
  if (replay) {
    const still = verifyHandle(replay, token, apiKey, nowMs);
    if (still.ok) {
      send(res, 200, { ok: true, handle: replay, start, end, videoId });
      return;
    }
  }
  const cap = consumeStartCap(hash, nowMs);
  if (!cap.ok) {
    send(res, 429, failure('rate_limited'));
    return;
  }
  const started = await startClip({ videoId, start, end, fetchImpl: fetch, apiKey });
  if (!started.ok) {
    // Ambiguous outcomes may have created a stored interaction. Keep the cap.
    const clearFailure = started.code === 'quota_exhausted' || started.code === 'gemini_error';
    if (clearFailure) refundStartCap(hash, nowMs);
    const status = started.code === 'quota_exhausted' ? 429 : started.code === 'timeout' ? 504 : 502;
    send(res, status, failure(started.code === 'invalid_response' ? 'gemini_error' : started.code));
    return;
  }
  const handle = issueHandle({
    token,
    videoId,
    start,
    end,
    interactionId: started.interactionId,
    apiKey,
    issuedAtMs: nowMs,
  });
  if (!handle) {
    send(res, 502, failure('gemini_error'));
    return;
  }
  rememberIdempotentStart(hash, videoId, start, end, handle, nowMs);
  send(res, 200, { ok: true, handle, start, end, videoId });
}

/** One GET poll. The response never includes the raw Gemini payload. */
async function handleVideoStatus(req: IncomingMessage, res: ServerResponse, hashes: readonly string[]): Promise<void> {
  const token = bearerToken(req);
  if (!tokenMatchesList(token, hashes)) {
    send(res, 401, failure('unauthorized'));
    return;
  }
  const ip = req.socket.remoteAddress ?? 'unknown';
  if (!limiter.check(ip, Date.now()).ok) {
    send(res, 429, failure('rate_limited'));
    return;
  }

  let handle = '';
  let startRaw: string | null = null;
  let endRaw: string | null = null;
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    handle = url.searchParams.get('handle') ?? '';
    startRaw = url.searchParams.get('start');
    endRaw = url.searchParams.get('end');
  } catch {
    send(res, 400, failure('invalid_handle'));
    return;
  }
  if (!handle) {
    send(res, 400, failure('invalid_handle'));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    send(res, 503, failure('gemini_not_configured'));
    return;
  }

  const verified = verifyHandle(handle, token ?? '', apiKey, Date.now());
  if (!verified.ok) {
    if (verified.structural) {
      send(res, 400, failure('invalid_handle'));
      return;
    }
    send(res, 403, failure(verified.code));
    return;
  }
  if (startRaw != null || endRaw != null) {
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (start !== verified.start || end !== verified.end) {
      send(res, 400, failure('invalid_clip'));
      return;
    }
  }

  const polled = await pollClip({
    interactionId: verified.interactionId,
    start: verified.start,
    end: verified.end,
    fetchImpl: fetch,
    apiKey,
  });
  if (!polled.ok) {
    const status = polled.code === 'quota_exhausted' ? 429 : polled.code === 'timeout' ? 504 : polled.code === 'invalid_interaction' ? 400 : 502;
    send(res, status, failure(polled.code === 'invalid_response' ? 'gemini_error' : polled.code));
    return;
  }
  if (polled.status === 'completed') {
    send(res, 200, { ok: true, status: polled.status, observations: polled.observations });
    return;
  }
  if (polled.status === 'failed') {
    send(res, 200, { ok: true, status: polled.status, errorCode: polled.errorCode });
    return;
  }
  send(res, 200, { ok: true, status: polled.status });
}

/**
 * Shared by the local server and the Vercel Node function.
 * Never logs the URL, query, body, bearer token, or API key.
 */
export async function handleExtractorRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const route = routeOf(pathnameOf(req));
    if (route === 'health' && req.method === 'GET') {
      send(res, 200, { ok: true });
      return;
    }
    if (route === 'other') {
      send(res, 404, failure('invalid_url'));
      return;
    }

    const config = configuredHashes();
    if (!config.enabled || !config.hashes) {
      send(res, 503, failure('not_configured'));
      return;
    }

    if (route === 'video_status') {
      if (req.method !== 'GET') {
        send(res, 405, failure('method_not_allowed'));
        return;
      }
      await handleVideoStatus(req, res, config.hashes);
      return;
    }

    if (req.method !== 'POST') {
      send(res, 405, failure('method_not_allowed'));
      return;
    }
    if (!jsonContentType(req)) {
      send(res, 415, failure('unsupported_media_type'));
      return;
    }

    const advertised = Number(req.headers['content-length'] ?? '');
    if (Number.isFinite(advertised) && advertised > MAX_BODY) {
      send(res, 413, failure('request_too_large'));
      req.destroy();
      return;
    }

    let raw: string;
    try {
      raw = await readLimited(req, MAX_BODY);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'too_large') {
        send(res, 413, failure('request_too_large'));
        req.destroy();
        return;
      }
      send(res, 400, failure('invalid_json'));
      return;
    }

    const token = bearerToken(req);
    if (!tokenMatchesList(token, config.hashes)) {
      send(res, 401, failure('unauthorized'));
      return;
    }

    const ip = req.socket.remoteAddress ?? 'unknown';
    const gate = limiter.check(ip, Date.now());
    if (!gate.ok) {
      send(res, 429, failure('rate_limited'));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      send(res, 400, failure('invalid_json'));
      return;
    }

    if (route === 'video_plan' || route === 'video_start') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(res, 400, failure('invalid_json'));
        return;
      }
      const record = parsed as Record<string, unknown>;
      if (route === 'video_plan') await handleVideoPlan(res, record);
      else await handleVideoStart(res, record, token ?? '');
      return;
    }

    const body = parsed as { url?: unknown; youtubeConsent?: unknown };
    if (!body || typeof body.url !== 'string') {
      send(res, 400, failure('invalid_url'));
      return;
    }

    const result = await extractRecipeFromUrl(body.url, {
      apiKey: process.env.YOUTUBE_API_KEY,
      lookup: lookupAddresses,
      log: logCode,
      youtubeConsent: body.youtubeConsent === true,
    });
    if (result.ok) {
      send(res, 200, { ok: true, drafts: result.drafts });
      return;
    }
    send(res, 422, result);
  } catch {
    logCode('internal_error');
    send(res, 500, { ok: false, code: 'internal_error', message: '取得に失敗しました' });
  }
}

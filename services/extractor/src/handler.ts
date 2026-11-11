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
  isGeminiErrorDetail,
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

type VideoLogEvent = 'video_plan' | 'video_start' | 'video_status';

function failureCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as { ok?: unknown; code?: unknown; errorCode?: unknown };
  if (record.ok === false && typeof record.code === 'string') return record.code;
  if (record.ok === true && typeof record.errorCode === 'string') return record.errorCode;
  return null;
}

const VIDEO_OUTCOMES = new Set(['in_progress', 'completed', 'failed', 'cancelled']);

function outcomeFields(httpStatus: number, body: unknown): {
  outcome?: string;
  errorCode?: string;
  detail?: string;
  observations?: number;
} {
  if (httpStatus !== 200 || !body || typeof body !== 'object') return {};
  const record = body as Record<string, unknown>;
  if (record.ok !== true) return {};
  const extra: { outcome?: string; errorCode?: string; detail?: string; observations?: number } = {};
  if (typeof record.status === 'string' && VIDEO_OUTCOMES.has(record.status)) extra.outcome = record.status;
  if (typeof record.errorCode === 'string' && /^[a-z0-9_]+$/.test(record.errorCode)) extra.errorCode = record.errorCode;
  if (typeof record.errorDetail === 'string' && isGeminiErrorDetail(record.errorDetail)) extra.detail = record.errorDetail;
  if (extra.outcome === 'completed' && Array.isArray(record.observations)) {
    extra.observations = record.observations.length;
  }
  return extra;
}

/**
 * Allowlisted fields only. Never pass a handle, token, interaction id, API key, URL, or query.
 * Vercel Hobby runtime logs keep about 1 hour, so a missing line may already have aged out.
 * stdout (console.log) is what those logs retain; console.info was not showing up.
 */
function logVideoAnalyze(fields: {
  event: VideoLogEvent;
  videoId?: string | null;
  start?: number | null;
  end?: number | null;
  status: number;
  error?: string | null;
  durationMs: number;
  outcome?: string | null;
  errorCode?: string | null;
  detail?: string | null;
  observations?: number | null;
}): void {
  const line: Record<string, string | number> = {
    event: fields.event,
    status: fields.status,
  };
  if (typeof fields.videoId === 'string' && isElevenCharVideoId(fields.videoId)) {
    line.videoId = fields.videoId;
  }
  if (typeof fields.start === 'number' && Number.isFinite(fields.start)) line.start = fields.start;
  if (typeof fields.end === 'number' && Number.isFinite(fields.end)) line.end = fields.end;
  if (typeof fields.error === 'string' && /^[a-z0-9_]+$/.test(fields.error)) line.error = fields.error;
  if (fields.outcome && VIDEO_OUTCOMES.has(fields.outcome)) line.outcome = fields.outcome;
  if (typeof fields.errorCode === 'string' && /^[a-z0-9_]+$/.test(fields.errorCode)) {
    line.errorCode = fields.errorCode;
  }
  if (typeof fields.detail === 'string' && isGeminiErrorDetail(fields.detail)) line.detail = fields.detail;
  if (typeof fields.observations === 'number' && Number.isInteger(fields.observations) && fields.observations >= 0) {
    line.observations = fields.observations;
  }
  if (Number.isFinite(fields.durationMs) && fields.durationMs >= 0) {
    line.durationMs = Math.round(fields.durationMs);
  }
  console.log(JSON.stringify(line));
}

function replyVideo(
  res: ServerResponse,
  httpStatus: number,
  body: unknown,
  meta: {
    event: VideoLogEvent;
    startedAt: number;
    videoId?: string | null;
    start?: number | null;
    end?: number | null;
  },
): void {
  const extra = outcomeFields(httpStatus, body);
  logVideoAnalyze({
    event: meta.event,
    videoId: meta.videoId,
    start: meta.start,
    end: meta.end,
    status: httpStatus,
    error: failureCode(body),
    durationMs: Date.now() - meta.startedAt,
    outcome: extra.outcome,
    errorCode: extra.errorCode,
    detail: extra.detail,
    observations: extra.observations,
  });
  send(res, httpStatus, body);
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
  const startedAt = Date.now();
  let videoId: string | null = null;
  const reply = (status: number, payload: unknown) => {
    replyVideo(res, status, payload, { event: 'video_plan', startedAt, videoId });
  };
  if (!bothConsents(body)) {
    reply(403, failure('consent_required'));
    return;
  }
  if (typeof body.url !== 'string') {
    reply(400, failure('invalid_url'));
    return;
  }
  videoId = parsePublicVideoId(body.url);
  if (!videoId) {
    reply(400, failure('invalid_url'));
    return;
  }

  let durationSec: number | null = null;
  if (body.durationSec != null) {
    if (typeof body.durationSec !== 'number' || !Number.isFinite(body.durationSec) || body.durationSec <= 0) {
      reply(400, failure('invalid_duration'));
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
    reply(200, {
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
    reply(400, failure('invalid_duration'));
    return;
  }
  reply(200, { ok: true, videoId, durationSec, clips });
}

/** One background interaction. Caps are in-memory and not durable across isolates. */
async function handleVideoStart(
  res: ServerResponse,
  body: Record<string, unknown>,
  token: string,
): Promise<void> {
  const startedAt = Date.now();
  let videoId: string | null = null;
  let start: number | null = null;
  let end: number | null = null;
  const reply = (status: number, payload: unknown) => {
    replyVideo(res, status, payload, { event: 'video_start', startedAt, videoId, start, end });
  };
  if (!bothConsents(body)) {
    reply(403, failure('consent_required'));
    return;
  }
  const clipVideoId = typeof body.videoId === 'string' ? body.videoId : '';
  const clipStart = typeof body.start === 'number' ? body.start : Number.NaN;
  const clipEnd = typeof body.end === 'number' ? body.end : Number.NaN;
  videoId = clipVideoId;
  start = clipStart;
  end = clipEnd;
  if (!isElevenCharVideoId(clipVideoId) || !isClipSpan(clipStart, clipEnd)) {
    reply(400, failure('invalid_clip'));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, failure('gemini_not_configured'));
    return;
  }
  const nowMs = Date.now();
  const hash = tokenHash(token);
  const replay = lookupIdempotentStart(hash, clipVideoId, clipStart, clipEnd, nowMs);
  if (replay) {
    const still = verifyHandle(replay, token, apiKey, nowMs);
    if (still.ok) {
      reply(200, { ok: true, handle: replay, start: clipStart, end: clipEnd, videoId: clipVideoId });
      return;
    }
  }
  const cap = consumeStartCap(hash, nowMs);
  if (!cap.ok) {
    reply(429, failure('rate_limited'));
    return;
  }
  const started = await startClip({ videoId: clipVideoId, start: clipStart, end: clipEnd, fetchImpl: fetch, apiKey });
  if (!started.ok) {
    // Ambiguous outcomes may have created a stored interaction. Keep the cap.
    const clearFailure = started.code === 'quota_exhausted' || started.code === 'gemini_error';
    if (clearFailure) refundStartCap(hash, nowMs);
    const status = started.code === 'quota_exhausted' ? 429 : started.code === 'timeout' ? 504 : 502;
    reply(status, failure(started.code === 'invalid_response' ? 'gemini_error' : started.code));
    return;
  }
  const handle = issueHandle({
    token,
    videoId: clipVideoId,
    start: clipStart,
    end: clipEnd,
    interactionId: started.interactionId,
    apiKey,
    issuedAtMs: nowMs,
  });
  if (!handle) {
    reply(502, failure('gemini_error'));
    return;
  }
  rememberIdempotentStart(hash, clipVideoId, clipStart, clipEnd, handle, nowMs);
  reply(200, { ok: true, handle, start: clipStart, end: clipEnd, videoId: clipVideoId });
}

/** One GET poll. The response never includes the raw Gemini payload. */
async function handleVideoStatus(req: IncomingMessage, res: ServerResponse, hashes: readonly string[]): Promise<void> {
  const startedAt = Date.now();
  let videoId: string | null = null;
  let start: number | null = null;
  let end: number | null = null;
  const reply = (status: number, payload: unknown) => {
    replyVideo(res, status, payload, { event: 'video_status', startedAt, videoId, start, end });
  };
  const token = bearerToken(req);
  if (!tokenMatchesList(token, hashes)) {
    reply(401, failure('unauthorized'));
    return;
  }
  const ip = req.socket.remoteAddress ?? 'unknown';
  if (!limiter.check(ip, Date.now()).ok) {
    reply(429, failure('rate_limited'));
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
    reply(400, failure('invalid_handle'));
    return;
  }
  if (startRaw != null) {
    const parsed = Number(startRaw);
    if (Number.isFinite(parsed)) start = parsed;
  }
  if (endRaw != null) {
    const parsed = Number(endRaw);
    if (Number.isFinite(parsed)) end = parsed;
  }
  if (!handle) {
    reply(400, failure('invalid_handle'));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, failure('gemini_not_configured'));
    return;
  }

  const verified = verifyHandle(handle, token ?? '', apiKey, Date.now());
  if (!verified.ok) {
    if (verified.structural) {
      reply(400, failure('invalid_handle'));
      return;
    }
    reply(403, failure(verified.code));
    return;
  }
  videoId = verified.videoId;
  start = verified.start;
  end = verified.end;
  if (startRaw != null || endRaw != null) {
    const queryStart = Number(startRaw);
    const queryEnd = Number(endRaw);
    if (queryStart !== verified.start || queryEnd !== verified.end) {
      reply(400, failure('invalid_clip'));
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
    reply(status, failure(polled.code === 'invalid_response' ? 'gemini_error' : polled.code));
    return;
  }
  if (polled.status === 'completed') {
    reply(200, { ok: true, status: polled.status, observations: polled.observations });
    return;
  }
  if (polled.status === 'failed') {
    const errorDetail = polled.detail && isGeminiErrorDetail(polled.detail) ? polled.detail : undefined;
    reply(200, {
      ok: true,
      status: polled.status,
      errorCode: polled.errorCode,
      ...(errorDetail ? { errorDetail } : {}),
    });
    return;
  }
  reply(200, { ok: true, status: polled.status });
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

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createRateLimiter } from './abuse';
import { lookupAddresses } from './dnsLookup';
import { extractRecipeFromUrl } from './extract';
import { emitEvent } from './httpUtil';
import {
  IMAGE_BODY_READ_TIMEOUT_MS,
  IMAGE_FALLBACK_MODEL_DEFAULT,
  IMAGE_MAX_BODY_BYTES,
  IMAGE_MAX_COUNT,
  IMAGE_MAX_TOTAL_DECODED_BYTES,
  IMAGE_MODEL_DEFAULT,
  imageContentKey,
  imageNow,
  finalizeImageStatusDelete,
  parseImageStartBody,
  pollImage,
  resetImageAnalyzeForTests,
  resolveImageModel,
  runImageStart,
  verifyImageHandle,
  type ImageStartOutcome,
} from './imageAnalyze';
import { failure, imageFailure } from './messages';
import { parseChatBody, runRecipeChat } from './recipeChat';
import { CHAT_MAX_BODY_BYTES } from '../shared-generated/chat/recipeChat';
import {
  consumeStartCap,
  fetchOfficialDuration,
  idempotencyKey,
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
/** Whole request body must arrive within this time. */
const BODY_READ_TIMEOUT_MS = 5_000;
let bodyReadTimeoutMs = BODY_READ_TIMEOUT_MS;

/** Test-only. Shortens the body read deadline; pass nothing to restore it. */
export function setBodyReadTimeoutForTests(ms?: number): void {
  bodyReadTimeoutMs = ms ?? BODY_READ_TIMEOUT_MS;
}
let imageBodyReadTimeoutMs = IMAGE_BODY_READ_TIMEOUT_MS;

/** Test-only. Shortens the image start body read; pass nothing to restore 20s. */
export function setImageBodyReadTimeoutForTests(ms?: number): void {
  imageBodyReadTimeoutMs = ms ?? IMAGE_BODY_READ_TIMEOUT_MS;
}
const LIMIT_WINDOW_MS = 10 * 60 * 1000;

/*
 * Per-instance best-effort limiters. Not shared across processes or isolates.
 * See createRateLimiter. Authenticated limiters are keyed on the SHA-256 of
 * the accepted token, not the socket address: behind Vercel the socket peer
 * is a proxy, so an IP key would put every caller in one bucket.
 */
/** extract, plan, video start, and image start. */
const limiter = createRateLimiter({ limit: 30, windowMs: LIMIT_WINDOW_MS });
/**
 * status polls. The app polls each clip every 8 s (75 per 10 min) and runs up
 * to 8 clips, so 600 per 10 min covers a full plan with no 429.
 * Image status uses this same limiter.
 */
const statusLimiter = createRateLimiter({ limit: 600, windowMs: LIMIT_WINDOW_MS });
/**
 * Failed bearer checks per socket address. This runs before a token is known,
 * so the address is the only key. Once an address is at the limit, its
 * requests are refused before the token is compared.
 */
const authFailureLimiter = createRateLimiter({ limit: 20, windowMs: LIMIT_WINDOW_MS });
/** recipe-chat turns. Separate from extract so a long conversation does not block imports. */
const chatLimiter = createRateLimiter({ limit: 40, windowMs: LIMIT_WINDOW_MS });

/** Test-only. Clears the per-process limiters, in-flight starts, and image caps. */
export function resetExtractorLimiterForTests(): void {
  limiter.reset();
  statusLimiter.reset();
  authFailureLimiter.reset();
  chatLimiter.reset();
  inflightStarts.clear();
  inflightImageStarts.clear();
  resetImageAnalyzeForTests();
  imageBodyReadTimeoutMs = IMAGE_BODY_READ_TIMEOUT_MS;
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

/** Reply and drop the socket so a slow sender cannot keep the request open. */
function sendAndClose(res: ServerResponse, status: number, body: unknown, req: IncomingMessage): void {
  if (!res.writableEnded) {
    res.setHeader('connection', 'close');
    send(res, status, body);
  }
  res.once('finish', () => req.destroy());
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
):
  | 'health'
  | 'extract'
  | 'video_plan'
  | 'video_start'
  | 'video_status'
  | 'image_start'
  | 'image_status'
  | 'recipe_chat'
  | 'other' {
  if (path === '/health') return 'health';
  if (path === '/extract' || path === '/api/extract' || path === '/') return 'extract';
  if (path === '/video-analyze/plan' || path === '/api/video-analyze/plan') return 'video_plan';
  if (path === '/video-analyze/start' || path === '/api/video-analyze/start') return 'video_start';
  if (path === '/video-analyze/status' || path === '/api/video-analyze/status') return 'video_status';
  if (path === '/image-analyze/start' || path === '/api/image-analyze/start') return 'image_start';
  if (path === '/image-analyze/status' || path === '/api/image-analyze/status') return 'image_status';
  if (path === '/recipe-chat' || path === '/api/recipe-chat') return 'recipe_chat';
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

function readLimited(req: IncomingMessage, max: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      req.pause();
      fail(Object.assign(new Error('timeout'), { code: 'timeout' }));
    }, timeoutMs);
    timer.unref?.();
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
      clearTimeout(timer);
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

function clientAddress(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Bearer check with a per-address cap on failures. Sends 429 or 401 and
 * returns null on failure. On success returns the token and its SHA-256,
 * which equals the configured hash it matched.
 */
function authenticate(
  req: IncomingMessage,
  res: ServerResponse,
  hashes: readonly string[],
  reply: (status: number, body: unknown) => void = (status, body) => send(res, status, body),
): { token: string; hash: string } | null {
  const ip = clientAddress(req);
  const now = Date.now();
  if (authFailureLimiter.isLimited(ip, now)) {
    reply(429, failure('rate_limited'));
    return null;
  }
  const token = bearerToken(req);
  if (!token || !tokenMatchesList(token, hashes)) {
    authFailureLimiter.check(ip, now);
    reply(401, failure('unauthorized'));
    return null;
  }
  return { token, hash: tokenHash(token) };
}

type Reply = { status: number; body: unknown };

/**
 * Starts that are waiting on Gemini, keyed like the idempotency map.
 * A second identical start awaits the first instead of creating another
 * interaction. Per-instance only, like the idempotency map.
 */
const inflightStarts = new Map<string, Promise<Reply>>();

/**
 * Identical image starts waiting on Gemini, keyed by image content hash.
 * fallbackOf does not use this map: a repeated primary handle is fallback_used.
 */
const inflightImageStarts = new Map<string, Promise<ImageWork>>();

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
  hash: string,
): Promise<void> {
  const startedAt = Date.now();
  let logVideoId: string | null = null;
  let logStart: number | null = null;
  let logEnd: number | null = null;
  const reply = (status: number, payload: unknown) => {
    replyVideo(res, status, payload, {
      event: 'video_start',
      startedAt,
      videoId: logVideoId,
      start: logStart,
      end: logEnd,
    });
  };
  if (!bothConsents(body)) {
    reply(403, failure('consent_required'));
    return;
  }
  const videoId = typeof body.videoId === 'string' ? body.videoId : '';
  const start = typeof body.start === 'number' ? body.start : Number.NaN;
  const end = typeof body.end === 'number' ? body.end : Number.NaN;
  logVideoId = videoId;
  logStart = start;
  logEnd = end;
  if (!isElevenCharVideoId(videoId) || !isClipSpan(start, end)) {
    reply(400, failure('invalid_clip'));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, failure('gemini_not_configured'));
    return;
  }
  const key = idempotencyKey(hash, videoId, start, end);
  const pending = inflightStarts.get(key);
  if (pending) {
    const shared = await pending;
    reply(shared.status, shared.body);
    return;
  }
  const work = runVideoStart({ token, hash, videoId, start, end, apiKey });
  inflightStarts.set(key, work);
  let result: Reply;
  try {
    result = await work;
  } finally {
    inflightStarts.delete(key);
  }
  reply(result.status, result.body);
}

async function runVideoStart(input: {
  token: string;
  hash: string;
  videoId: string;
  start: number;
  end: number;
  apiKey: string;
}): Promise<Reply> {
  const { token, hash, videoId, start, end, apiKey } = input;
  const nowMs = Date.now();
  const replay = lookupIdempotentStart(hash, videoId, start, end, nowMs);
  if (replay) {
    const still = verifyHandle(replay, token, apiKey, nowMs);
    if (still.ok) return { status: 200, body: { ok: true, handle: replay, start, end, videoId } };
  }
  const cap = consumeStartCap(hash, nowMs);
  if (!cap.ok) return { status: 429, body: failure('rate_limited') };
  const started = await startClip({ videoId, start, end, fetchImpl: fetch, apiKey });
  if (!started.ok) {
    // Ambiguous outcomes may have created a stored interaction. Keep the cap.
    const clearFailure = started.code === 'quota_exhausted' || started.code === 'gemini_error';
    if (clearFailure) refundStartCap(hash, nowMs);
    const status = started.code === 'quota_exhausted' ? 429 : started.code === 'timeout' ? 504 : 502;
    return { status, body: failure(started.code === 'invalid_response' ? 'gemini_error' : started.code) };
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
  if (!handle) return { status: 502, body: failure('gemini_error') };
  rememberIdempotentStart(hash, videoId, start, end, handle, nowMs);
  return { status: 200, body: { ok: true, handle, start, end, videoId } };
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
  const auth = authenticate(req, res, hashes, reply);
  if (!auth) return;
  const { token } = auth;
  if (!statusLimiter.check(auth.hash, Date.now()).ok) {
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

  const verified = verifyHandle(handle, token, apiKey, Date.now());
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
 * One chat turn. Logs only the event, status, error code, counts, time,
 * which model answered, and whether the fallback was started: never the
 * recipe, the messages, or the reply.
 */
async function handleRecipeChat(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const startedAt = Date.now();
  const reply = (
    status: number,
    payload: unknown,
    extra?: {
      turns?: number;
      proposal?: boolean;
      model?: 'primary' | 'fallback';
      fallbackTried?: boolean;
    },
  ) => {
    const line: Record<string, string | number | boolean> = { event: 'recipe_chat', status };
    const code = failureCode(payload);
    if (code && /^[a-z0-9_]+$/.test(code)) line.error = code;
    if (typeof extra?.turns === 'number') line.turns = extra.turns;
    if (typeof extra?.proposal === 'boolean') line.proposal = extra.proposal;
    if (extra?.model === 'primary' || extra?.model === 'fallback') line.model = extra.model;
    if (typeof extra?.fallbackTried === 'boolean') line.fallback = extra.fallbackTried;
    line.durationMs = Date.now() - startedAt;
    console.log(JSON.stringify(line));
    send(res, status, payload);
  };
  const input = parseChatBody(body);
  if (!input.ok) {
    reply(input.code === 'consent_required' ? 403 : 400, failure(input.code));
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, failure('gemini_not_configured'));
    return;
  }
  const result = await runRecipeChat({
    recipe: input.recipe,
    messages: input.messages,
    fetchImpl: fetch,
    apiKey,
  });
  if (!result.ok) {
    const status = result.code === 'quota_exhausted' ? 429 : result.code === 'timeout' ? 504 : 502;
    reply(status, failure(result.code === 'invalid_response' ? 'gemini_error' : result.code), {
      turns: input.messages.length,
      fallbackTried: result.fallbackTried,
    });
    return;
  }
  reply(
    200,
    { ok: true, reply: result.reply, proposal: result.proposal },
    {
      turns: input.messages.length,
      proposal: result.proposal != null,
      model: result.model,
      fallbackTried: result.fallbackTried,
    },
  );
}

type ImageLogEvent = 'image_start' | 'image_status';

type ImageLogFields = {
  images?: number | null;
  bytes?: number | null;
  model?: 'primary' | 'fallback' | null;
  fallback?: boolean | null;
  earlyFallback?: boolean | null;
  recipes?: number | null;
  deleted?: boolean | null;
};

type ImageWork = {
  status: number;
  body: unknown;
  log: ImageLogFields;
};

function imageModelConfig(): { primary: string; fallback: string } {
  return {
    primary: resolveImageModel(process.env.GEMINI_IMAGE_MODEL, IMAGE_MODEL_DEFAULT),
    fallback: resolveImageModel(process.env.GEMINI_IMAGE_FALLBACK_MODEL, IMAGE_FALLBACK_MODEL_DEFAULT),
  };
}

function imageHttpStatus(code: string): number {
  if (code === 'rate_limited' || code === 'quota_exhausted') return 429;
  if (code === 'timeout') return 504;
  if (code === 'no_fallback' || code === 'fallback_used') return 409;
  if (code === 'invalid_handle') return 400;
  return 502;
}

/** Allowlisted fields only. Never a handle, token, key, image byte, or model text. */
function logImageAnalyze(fields: {
  event: ImageLogEvent;
  status: number;
  error?: string | null;
  durationMs: number;
} & ImageLogFields): void {
  const line: Record<string, string | number | boolean> = {
    event: fields.event,
    status: fields.status,
  };
  if (typeof fields.error === 'string' && /^[a-z0-9_]+$/.test(fields.error)) line.error = fields.error;
  if (
    typeof fields.images === 'number' &&
    Number.isInteger(fields.images) &&
    fields.images >= 0 &&
    fields.images <= IMAGE_MAX_COUNT
  ) {
    line.images = fields.images;
  }
  if (
    typeof fields.bytes === 'number' &&
    Number.isInteger(fields.bytes) &&
    fields.bytes >= 0 &&
    fields.bytes <= IMAGE_MAX_TOTAL_DECODED_BYTES
  ) {
    line.bytes = fields.bytes;
  }
  if (fields.model === 'primary' || fields.model === 'fallback') line.model = fields.model;
  if (typeof fields.fallback === 'boolean') line.fallback = fields.fallback;
  if (typeof fields.earlyFallback === 'boolean') line.earlyFallback = fields.earlyFallback;
  if (typeof fields.recipes === 'number' && Number.isInteger(fields.recipes) && fields.recipes >= 0 && fields.recipes <= 5) {
    line.recipes = fields.recipes;
  }
  if (typeof fields.deleted === 'boolean') line.deleted = fields.deleted;
  if (Number.isFinite(fields.durationMs) && fields.durationMs >= 0) {
    line.durationMs = Math.round(fields.durationMs);
  }
  console.log(JSON.stringify(line));
}

function replyImage(
  res: ServerResponse,
  httpStatus: number,
  body: unknown,
  meta: { event: ImageLogEvent; startedAt: number } & ImageLogFields,
): void {
  logImageAnalyze({
    event: meta.event,
    status: httpStatus,
    error: failureCode(body),
    images: meta.images,
    bytes: meta.bytes,
    model: meta.model,
    fallback: meta.fallback,
    earlyFallback: meta.earlyFallback,
    recipes: meta.recipes,
    deleted: meta.deleted,
    durationMs: Math.max(0, imageNow() - meta.startedAt),
  });
  send(res, httpStatus, body);
}

function logFromImageStart(outcome: ImageStartOutcome): ImageLogFields {
  return {
    model: outcome.ok ? outcome.model : null,
    fallback: outcome.fallbackStarted,
    earlyFallback: outcome.earlyFallback,
    deleted: outcome.deleted,
  };
}

function clientImageStart(outcome: ImageStartOutcome): { status: number; body: unknown } {
  if (!outcome.ok) return { status: imageHttpStatus(outcome.code), body: imageFailure(outcome.code) };
  return { status: 200, body: { ok: true, handle: outcome.handle, model: outcome.model } };
}

/**
 * One background image interaction. Daily caps are separate from video and
 * live only in this process. The client body never includes `deleted`.
 */
async function handleImageStart(
  res: ServerResponse,
  body: Record<string, unknown>,
  token: string,
  hash: string,
  invocationStartedAt: number,
): Promise<void> {
  const startedAt = invocationStartedAt;
  const reply = (status: number, payload: unknown, extra: ImageLogFields) => {
    replyImage(res, status, payload, { event: 'image_start', startedAt, ...extra });
  };
  const quiet = { fallback: false, earlyFallback: false, deleted: false };
  const parsed = parseImageStartBody(body);
  if (!parsed.ok) {
    const status = parsed.code === 'consent_required' ? 403 : 400;
    reply(status, imageFailure(parsed.code), { images: 0, bytes: 0, ...quiet });
    return;
  }
  const baseLog = { images: parsed.images.length, bytes: parsed.totalBytes };
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, imageFailure('gemini_not_configured'), { ...baseLog, ...quiet });
    return;
  }
  const models = imageModelConfig();
  const run = (): Promise<ImageStartOutcome> =>
    runImageStart({
      token,
      tokenHash: hash,
      images: parsed.images,
      apiKey,
      primaryModel: models.primary,
      fallbackModel: models.fallback,
      fetchImpl: fetch,
      startedAtMs: startedAt,
      fallbackOf: parsed.fallbackOf,
    });

  if (parsed.fallbackOf) {
    const outcome = await run();
    const mapped = clientImageStart(outcome);
    reply(mapped.status, mapped.body, { ...baseLog, ...logFromImageStart(outcome) });
    return;
  }

  const key = imageContentKey(hash, parsed.images);
  const pending = inflightImageStarts.get(key);
  if (pending) {
    const shared = await pending;
    reply(shared.status, shared.body, { ...baseLog, ...shared.log });
    return;
  }
  const work = run().then((outcome) => {
    const mapped = clientImageStart(outcome);
    return { status: mapped.status, body: mapped.body, log: logFromImageStart(outcome) };
  });
  inflightImageStarts.set(key, work);
  let result: ImageWork;
  try {
    result = await work;
  } finally {
    inflightImageStarts.delete(key);
  }
  reply(result.status, result.body, { ...baseLog, ...result.log });
}

/** One GET poll. Expired handles are 410. Any other verify failure is 400. */
async function handleImageStatus(
  req: IncomingMessage,
  res: ServerResponse,
  hashes: readonly string[],
  invocationStartedAt: number,
): Promise<void> {
  const startedAt = invocationStartedAt;
  const quiet = { fallback: false, earlyFallback: false, deleted: false };
  const reply = (status: number, payload: unknown, extra: ImageLogFields = quiet) => {
    replyImage(res, status, payload, { event: 'image_status', startedAt, ...extra });
  };
  const auth = authenticate(req, res, hashes, (status, payload) => reply(status, payload, quiet));
  if (!auth) return;
  if (!statusLimiter.check(auth.hash, imageNow()).ok) {
    reply(429, imageFailure('rate_limited'), quiet);
    return;
  }

  let handle = '';
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    handle = url.searchParams.get('handle') ?? '';
  } catch {
    reply(400, imageFailure('invalid_handle'), quiet);
    return;
  }
  if (!handle) {
    reply(400, imageFailure('invalid_handle'), quiet);
    return;
  }
  const apiKey = process.env.RECIPE_GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) {
    reply(503, imageFailure('gemini_not_configured'), quiet);
    return;
  }
  const verified = verifyImageHandle(handle, auth.token, apiKey, imageNow());
  if (!verified.ok) {
    if (verified.code === 'expired_handle') {
      reply(410, imageFailure('expired_handle'), quiet);
      return;
    }
    reply(400, imageFailure('invalid_handle'), quiet);
    return;
  }
  const models = imageModelConfig();
  const polled = await pollImage({
    interactionId: verified.interactionId,
    role: verified.role,
    modelId: verified.modelId,
    imageCount: verified.imageCount,
    issuedAtMs: verified.issuedAtMs,
    fetchImpl: fetch,
    apiKey,
    nowMs: imageNow(),
    primaryModel: models.primary,
    fallbackModel: models.fallback,
    invocationStartedAtMs: invocationStartedAt,
    handle,
    skipDelete: true,
  });
  const common = { images: verified.imageCount, model: verified.role, earlyFallback: false };
  if (!polled.ok) {
    const status =
      polled.code === 'result_gone' ? 410 : polled.code === 'timeout' ? 504 : polled.code === 'quota_exhausted' ? 429 : 502;
    reply(status, imageFailure(polled.code), { ...common, fallback: false, deleted: false });
    return;
  }
  if (polled.status === 'in_progress') {
    reply(
      200,
      { ok: true, status: 'in_progress', fallbackAvailable: polled.fallbackAvailable },
      { ...common, fallback: polled.fallbackAvailable, deleted: false },
    );
    return;
  }
  const body =
    polled.status === 'failed'
      ? { ok: true, status: 'failed' as const, errorCode: polled.errorCode, fallbackAvailable: polled.fallbackAvailable }
      : {
          ok: true,
          status: 'completed' as const,
          recipes: polled.recipes,
          model: polled.model,
          modelId: polled.modelId,
        };
  // Write the only copy of the result before DELETE. A later poll is 410 result_gone.
  send(res, 200, body);
  const deleted = await finalizeImageStatusDelete({
    interactionId: verified.interactionId,
    fetchImpl: fetch,
    apiKey,
    invocationStartedAtMs: invocationStartedAt,
    handle,
  });
  logImageAnalyze({
    event: 'image_status',
    status: 200,
    images: verified.imageCount,
    model: polled.status === 'completed' ? polled.model : verified.role,
    fallback: polled.status === 'failed' ? polled.fallbackAvailable : false,
    earlyFallback: false,
    recipes: polled.status === 'completed' ? polled.recipes.length : undefined,
    deleted,
    durationMs: Math.max(0, imageNow() - startedAt),
  });
}

/**
 * Shared by the local server and the Vercel Node function.
 * Never logs the URL, query, body, bearer token, or API key.
 */
export async function handleExtractorRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const invocationStartedAt = imageNow();
    const route = routeOf(pathnameOf(req));
    if (route === 'health' && req.method === 'GET') {
      send(res, 200, { ok: true });
      return;
    }
    if (route === 'other') {
      send(res, 404, failure('not_found'));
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

    if (route === 'image_status') {
      if (req.method !== 'GET') {
        send(res, 405, failure('method_not_allowed'));
        return;
      }
      await handleImageStatus(req, res, config.hashes, invocationStartedAt);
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

    const maxBody =
      route === 'recipe_chat' ? CHAT_MAX_BODY_BYTES : route === 'image_start' ? IMAGE_MAX_BODY_BYTES : MAX_BODY;
    const readTimeout = route === 'image_start' ? imageBodyReadTimeoutMs : bodyReadTimeoutMs;
    const advertised = Number(req.headers['content-length'] ?? '');
    if (Number.isFinite(advertised) && advertised > maxBody) {
      send(res, 413, failure('request_too_large'));
      req.destroy();
      return;
    }

    let raw: string;
    try {
      raw = await readLimited(req, maxBody, readTimeout);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'too_large') {
        send(res, 413, failure('request_too_large'));
        req.destroy();
        return;
      }
      if (code === 'timeout') {
        sendAndClose(res, 408, failure('request_timeout'), req);
        return;
      }
      send(res, 400, failure('invalid_json'));
      return;
    }

    const auth = authenticate(req, res, config.hashes);
    if (!auth) return;

    const gate = (route === 'recipe_chat' ? chatLimiter : limiter).check(auth.hash, Date.now());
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

    if (route === 'recipe_chat') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(res, 400, failure('invalid_json'));
        return;
      }
      await handleRecipeChat(res, parsed as Record<string, unknown>);
      return;
    }

    if (route === 'video_plan' || route === 'video_start') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(res, 400, failure('invalid_json'));
        return;
      }
      const record = parsed as Record<string, unknown>;
      if (route === 'video_plan') await handleVideoPlan(res, record);
      else await handleVideoStart(res, record, auth.token, auth.hash);
      return;
    }

    if (route === 'image_start') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        send(res, 400, failure('invalid_json'));
        return;
      }
      await handleImageStart(res, parsed as Record<string, unknown>, auth.token, auth.hash, invocationStartedAt);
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

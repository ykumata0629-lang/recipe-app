import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

import type { VideoObservation } from '../shared-generated/reconcile/types';
import { VIDEO_ID_PATTERN } from '../shared-generated/youtube/constants';
import { canonicalYoutubeWatchUrl, extractYouTubeVideoId } from '../shared-generated/youtube/videoId';
import { fetchWithTimeout, isTimeoutError, readBodyLimited, type FetchLike } from './httpUtil';

/**
 * Stateless clip analysis.
 * The server does not persist jobs. POST creates a Gemini interaction with
 * `background: true` (stored interactions default to store=true). Free-tier
 * stored interactions are kept by Google for about 1 day. Poll with GET
 * `/v1beta/interactions/{id}`. A completed interaction stores model text on
 * `steps` where `type === "model_output"` (`content[].text`, in order).
 * Top-level `model_output` and `outputs` are fallbacks when that text is
 * empty. Callers never see that id. Start returns an
 * opaque encrypt-then-MAC handle. Status accepts only that handle.
 * This process only enforces in-memory start caps and a short idempotency
 * map, which are NOT durable across processes or serverless isolates.
 * Rotating RECIPE_GEMINI_API_KEY invalidates outstanding handles because the
 * AES and HMAC keys are HKDF-derived from that key. There is no separate
 * signing env var.
 */

export const GEMINI_API_ORIGIN = 'https://generativelanguage.googleapis.com';
export const GEMINI_INTERACTIONS_PATH = '/v1beta/interactions';
export const GEMINI_API_REVISION = '2026-05-20';
/** Clip analysis only. Recipe chat uses GEMINI_CHAT_MODEL. */
export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const CLIP_WINDOW_SEC = 180;
export const CLIP_OVERLAP_SEC = 10;
export const CLIP_MIN_SEC = 5;
export const CLIP_MAX_COUNT = 8;
export const GEMINI_TIMEOUT_MS = 20_000;
/** Two maximum-length videos. CLIP_MAX_COUNT is 8, so one token can finish two of them. */
export const START_CAP_PER_TOKEN = 16;
export const START_CAP_GLOBAL = 30;
/** Same window as Gemini free-tier stored interaction retention. */
export const HANDLE_TTL_MS = 24 * 60 * 60 * 1000;
/** Best-effort, this process only. Not shared across isolates. */
export const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;
const HANDLE_INFO = 'recipe-extractor/video-analyze-handle/v1';
const HANDLE_SALT = 'recipe-extractor/video-analyze-handle/v1/salt';
const HANDLE_FUTURE_SKEW_MS = 60_000;

const MAX_RESPONSE_BYTES = 512_000;
const NAME_MAX = 200;
const TEXT_MAX = 500;
const AMOUNT_MAX = 80;
const OBS_MAX = 200;

const INTERACTION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Japanese clip prompt. Audio and on-screen text only. Quantities stay raw.
 * timeSec is relative to the clip. Evidence is audio, onscreen, or both.
 */
export const CLIP_PROMPT = [
  'あなたは料理動画の区間メモ係です。この区間の音声と画面に出たものだけを書いてください。',
  '見ていない材料・分量・手順を補完したり、一般知識で推測したりしないでください。',
  '分量は音声または画面にある表記をそのまま amountText に入れ、無いときは null です。大さじ1〜2 のような幅もそのまま残し、一つにまとめたり換算したりしないでください。',
  'グループ名が画面または音声にあるときだけ group に入れ、無いときは null です。',
  'timeSec はこの区間の先頭を 0 とした相対秒です。絶対時刻に直さないでください。',
  'evidence は audio（音声のみ）、onscreen（画面のみ）、both（両方）のいずれかです。',
  '調理の途中で分かった行は provenance を in_process、一覧カードやまとめ画面の行は summary_card にしてください。',
  'JSON だけを返してください。説明文は付けません。',
  '{"observations":[{"kind":"material","name":"塩","amountText":"少々","group":null,"text":null,"timeSec":1,"evidence":"onscreen","provenance":"in_process"},{"kind":"step","name":null,"amountText":null,"group":null,"text":"切る","timeSec":2,"evidence":"audio","provenance":"in_process"}]}',
].join('\n');

export type ClipWindow = { start: number; end: number };

export type StartClipInput = {
  videoId: string;
  start: number;
  end: number;
  fetchImpl: FetchLike;
  apiKey: string;
  nowMs?: number;
};

export type StartClipResult =
  | { ok: true; interactionId: string }
  | { ok: false; code: 'quota_exhausted' | 'gemini_error' | 'timeout' | 'invalid_response' };

export type PollClipInput = {
  interactionId: string;
  start: number;
  end: number;
  fetchImpl: FetchLike;
  apiKey: string;
};

export type PollClipResult =
  | { ok: true; status: 'in_progress' | 'cancelled' }
  | { ok: true; status: 'completed'; observations: VideoObservation[] }
  | { ok: true; status: 'failed'; errorCode: 'quota_exhausted' | 'gemini_failed'; detail?: string }
  | { ok: false; code: 'quota_exhausted' | 'gemini_error' | 'timeout' | 'invalid_response' | 'invalid_interaction' };

/** Numeric Gemini error.code joined with error.status. Never a free-text message. */
const GEMINI_ERROR_STATUS = /^[A-Z_]{1,40}$/;
const GEMINI_ERROR_DETAIL = /^(?:[0-9]{1,3}_[A-Z_]{1,40}|[0-9]{1,3}|[A-Z_]{1,40})$/;

export function isGeminiErrorDetail(value: string): boolean {
  return GEMINI_ERROR_DETAIL.test(value);
}

/**
 * Allowlisted reason from a Gemini error object.
 * Reads only a numeric `code` (0–999) and a `status` of A–Z and underscores.
 * The message field is ignored so it cannot leak into logs or the client.
 */
export function geminiErrorDetail(error: unknown): string | undefined {
  const record = asRecord(error);
  if (!record) return undefined;
  let code: string | undefined;
  if (typeof record.code === 'number' && Number.isInteger(record.code) && record.code >= 0 && record.code <= 999) {
    code = String(record.code);
  }
  let status: string | undefined;
  if (typeof record.status === 'string' && GEMINI_ERROR_STATUS.test(record.status)) {
    status = record.status;
  }
  const detail = code && status ? `${code}_${status}` : status ?? code;
  if (!detail || !isGeminiErrorDetail(detail)) return undefined;
  return detail;
}

type DayCount = { day: string; count: number };

/**
 * In-memory start caps for this process only.
 * NOT durable across isolates, restarts, or other instances.
 */
const startsByToken = new Map<string, DayCount>();
let globalStarts: DayCount = { day: '', count: 0 };

type RememberedStart = { handle: string; untilMs: number };
const recentStarts = new Map<string, RememberedStart>();

export function resetVideoAnalyzeCapsForTests(): void {
  startsByToken.clear();
  globalStarts = { day: '', count: 0 };
  recentStarts.clear();
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Consume one start for this UTC day. Caps reset only in this process when the day changes. */
export function consumeStartCap(tokenHash: string, nowMs: number): { ok: true } | { ok: false; code: 'rate_limited' } {
  const day = utcDay(nowMs);
  if (globalStarts.day !== day) globalStarts = { day, count: 0 };
  const mine = startsByToken.get(tokenHash);
  const tokenCount = mine && mine.day === day ? mine.count : 0;
  if (globalStarts.count >= START_CAP_GLOBAL || tokenCount >= START_CAP_PER_TOKEN) {
    return { ok: false, code: 'rate_limited' };
  }
  globalStarts = { day, count: globalStarts.count + 1 };
  startsByToken.set(tokenHash, { day, count: tokenCount + 1 });
  return { ok: true };
}

/**
 * Give back one start on the same UTC day. Clear failures return the slot.
 * A count that already rolled to another day, or is already 0, is left alone.
 */
export function refundStartCap(tokenHash: string, nowMs: number): void {
  const day = utcDay(nowMs);
  if (globalStarts.day === day && globalStarts.count > 0) {
    globalStarts = { day, count: globalStarts.count - 1 };
  }
  const mine = startsByToken.get(tokenHash);
  if (mine && mine.day === day && mine.count > 0) {
    startsByToken.set(tokenHash, { day, count: mine.count - 1 });
  }
}

export function idempotencyKey(tokenHash: string, videoId: string, start: number, end: number): string {
  return `${tokenHash}|${videoId}|${start}|${end}`;
}

/**
 * Same device token, video, and range inside the window.
 * Returns the previously issued handle without calling Gemini again.
 */
export function lookupIdempotentStart(
  tokenHash: string,
  videoId: string,
  start: number,
  end: number,
  nowMs: number,
): string | null {
  const key = idempotencyKey(tokenHash, videoId, start, end);
  const row = recentStarts.get(key);
  if (!row) return null;
  if (nowMs >= row.untilMs) {
    recentStarts.delete(key);
    return null;
  }
  return row.handle;
}

export function rememberIdempotentStart(
  tokenHash: string,
  videoId: string,
  start: number,
  end: number,
  handle: string,
  nowMs: number,
): void {
  recentStarts.set(idempotencyKey(tokenHash, videoId, start, end), {
    handle,
    untilMs: nowMs + IDEMPOTENCY_WINDOW_MS,
  });
}

export type IssuedHandleInput = {
  token: string;
  videoId: string;
  start: number;
  end: number;
  interactionId: string;
  apiKey: string;
  issuedAtMs: number;
};

export type VerifiedHandle = {
  ok: true;
  interactionId: string;
  videoId: string;
  start: number;
  end: number;
  issuedAtMs: number;
};

export type VerifyHandleFailure = {
  ok: false;
  code: 'invalid_handle' | 'expired_handle';
  /** True when the string is not a handle at all (missing parts or bad lengths). */
  structural: boolean;
};

function bearerTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function deriveHandleKeys(apiKey: string): { aesKey: Buffer; macKey: Buffer } | null {
  const ikm = apiKey.trim();
  if (!ikm) return null;
  const derived = Buffer.from(hkdfSync('sha256', ikm, HANDLE_SALT, HANDLE_INFO, 64));
  return { aesKey: derived.subarray(0, 32), macKey: derived.subarray(32, 64) };
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function fromB64url(value: string): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const buf = Buffer.from(value, 'base64url');
  if (buf.length === 0) return null;
  if (b64url(buf) !== value) return null;
  return buf;
}

function canonNumber(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  return String(value);
}

function equalHex(left: string, right: string): boolean {
  if (left.length !== 64 || right.length !== 64) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return timingSafeEqual(a, b);
}

/** Opaque handle. The interaction id is encrypted and is not visible in the string. */
export function issueHandle(input: IssuedHandleInput): string | null {
  const keys = deriveHandleKeys(input.apiKey);
  if (!keys) return null;
  const tokenHash = bearerTokenHash(input.token);
  const start = canonNumber(input.start);
  const end = canonNumber(input.end);
  if (
    !start ||
    !end ||
    !isElevenCharVideoId(input.videoId) ||
    !isClipSpan(input.start, input.end) ||
    !isInteractionId(input.interactionId) ||
    !Number.isSafeInteger(input.issuedAtMs) ||
    input.issuedAtMs < 0
  ) {
    return null;
  }
  const plaintext = `v1|${tokenHash}|${input.videoId}|${start}|${end}|${input.interactionId}|${input.issuedAtMs}`;
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', keys.aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const mac = createHmac('sha256', keys.macKey).update(Buffer.concat([iv, ciphertext])).digest();
  return `${b64url(iv)}.${b64url(ciphertext)}.${b64url(mac)}`;
}

export function verifyHandle(
  handle: string,
  bearerToken: string,
  apiKey: string,
  nowMs: number,
): VerifiedHandle | VerifyHandleFailure {
  const invalid = (structural: boolean): VerifyHandleFailure => ({ ok: false, code: 'invalid_handle', structural });
  if (typeof handle !== 'string') return invalid(true);
  const parts = handle.split('.');
  if (parts.length !== 3) return invalid(true);
  const iv = fromB64url(parts[0] ?? '');
  const ciphertext = fromB64url(parts[1] ?? '');
  const mac = fromB64url(parts[2] ?? '');
  if (!iv || !ciphertext || !mac || iv.length !== 16 || mac.length !== 32) return invalid(true);

  const keys = deriveHandleKeys(apiKey);
  if (!keys || !bearerToken) return invalid(false);
  const expected = createHmac('sha256', keys.macKey).update(Buffer.concat([iv, ciphertext])).digest();
  if (expected.length !== mac.length || !timingSafeEqual(expected, mac)) return invalid(false);

  let plain: string;
  try {
    const decipher = createDecipheriv('aes-256-ctr', keys.aesKey, iv);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return invalid(false);
  }

  const fields = plain.split('|');
  if (fields.length !== 7) return invalid(false);
  const [version, tokenHash, videoId, startRaw, endRaw, interactionId, issuedRaw] = fields;
  if (version !== 'v1' || !tokenHash || !/^[0-9a-f]{64}$/.test(tokenHash)) return invalid(false);
  if (!equalHex(tokenHash, bearerTokenHash(bearerToken))) return invalid(false);
  if (!videoId || !isElevenCharVideoId(videoId) || !interactionId || !isInteractionId(interactionId)) return invalid(false);
  const start = Number(startRaw);
  const end = Number(endRaw);
  if (canonNumber(start) !== startRaw || canonNumber(end) !== endRaw || !isClipSpan(start, end)) return invalid(false);
  const issuedAtMs = Number(issuedRaw);
  if (!Number.isSafeInteger(issuedAtMs) || issuedRaw !== String(issuedAtMs) || issuedAtMs < 0) return invalid(false);
  if (issuedAtMs > nowMs + HANDLE_FUTURE_SKEW_MS) return invalid(false);
  if (nowMs > issuedAtMs + HANDLE_TTL_MS) return { ok: false, code: 'expired_handle', structural: false };
  return { ok: true, interactionId, videoId, start, end, issuedAtMs };
}

export function planClips(durationSec: number): ClipWindow[] {
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
    throw Object.assign(new Error('invalid_duration'), { code: 'invalid_duration' });
  }
  if (durationSec <= CLIP_WINDOW_SEC) return [{ start: 0, end: durationSec }];

  const step = CLIP_WINDOW_SEC - CLIP_OVERLAP_SEC;
  const clips: ClipWindow[] = [];
  let start = 0;
  while (clips.length < CLIP_MAX_COUNT && start < durationSec) {
    const end = Math.min(durationSec, start + CLIP_WINDOW_SEC);
    const span = end - start;
    if (span < CLIP_MIN_SEC) break;
    clips.push({ start, end });
    if (end >= durationSec) break;
    const next = start + step;
    if (durationSec - next < CLIP_MIN_SEC) break;
    start = next;
  }
  return clips;
}

export function isElevenCharVideoId(value: string): boolean {
  return VIDEO_ID_PATTERN.test(value);
}

export function parsePublicVideoId(url: string): string | null {
  return extractYouTubeVideoId(url);
}

export function isInteractionId(value: string): boolean {
  return INTERACTION_ID_PATTERN.test(value);
}

export function isClipSpan(start: number, end: number): boolean {
  return (
    typeof start === 'number' &&
    typeof end === 'number' &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    start < end &&
    end - start >= 1 &&
    end - start <= CLIP_WINDOW_SEC
  );
}

function offsetLabel(seconds: number): string {
  if (Number.isInteger(seconds)) return `${seconds}s`;
  return `${seconds}s`;
}

function interactionsCollectionUrl(): URL {
  const url = new URL(GEMINI_API_ORIGIN);
  url.pathname = GEMINI_INTERACTIONS_PATH;
  if (url.protocol !== 'https:' || url.hostname !== 'generativelanguage.googleapis.com') {
    throw new Error('fixed endpoint mismatch');
  }
  if (url.search !== '') throw new Error('fixed endpoint mismatch');
  return url;
}

function interactionResourceUrl(interactionId: string): URL {
  const url = interactionsCollectionUrl();
  url.pathname = `${GEMINI_INTERACTIONS_PATH}/${encodeURIComponent(interactionId)}`;
  if (url.search !== '') throw new Error('fixed endpoint mismatch');
  return url;
}

function geminiHeaders(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-goog-api-key': apiKey,
    'Api-Revision': GEMINI_API_REVISION,
  };
}

function textMentionsQuota(value: string): boolean {
  return /quota|billing|resource_exhausted|paid/i.test(value);
}

function payloadMentionsQuota(status: number, payload: unknown): boolean {
  if (status === 402 || status === 429) return true;
  const parts: string[] = [];
  const visit = (node: unknown, depth: number) => {
    if (depth > 4 || node == null) return;
    if (typeof node === 'string' || typeof node === 'number') {
      parts.push(String(node));
      return;
    }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 8)) visit(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(node as Record<string, unknown>).slice(0, 20)) {
      parts.push(key);
      visit(item, depth + 1);
    }
  };
  visit(payload, 0);
  return textMentionsQuota(parts.join('\n'));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function interactionIdFromPayload(payload: unknown): string | null {
  const record = asRecord(payload);
  if (!record) return null;
  const raw = record.id ?? record.interactionId ?? record.name;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.includes('/') ? (raw.split('/').pop() ?? '') : raw;
  return isInteractionId(trimmed) ? trimmed : null;
}

async function readGeminiPayload(
  response: Response,
): Promise<{ ok: true; status: number; payload: unknown } | { ok: false; code: 'gemini_error' | 'timeout' }> {
  const body = await readBodyLimited(response, MAX_RESPONSE_BYTES);
  if (!body.ok) return { ok: false, code: body.code === 'timeout' ? 'timeout' : 'gemini_error' };
  try {
    return { ok: true, status: response.status, payload: JSON.parse(body.text) as unknown };
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
}

export async function startClip(input: StartClipInput): Promise<StartClipResult> {
  if (!isElevenCharVideoId(input.videoId) || !isClipSpan(input.start, input.end)) {
    return { ok: false, code: 'invalid_response' };
  }
  const apiKey = input.apiKey.trim();
  if (!apiKey) return { ok: false, code: 'gemini_error' };

  let requestUrl: URL;
  try {
    requestUrl = interactionsCollectionUrl();
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
  const href = requestUrl.toString();
  if (href.includes(apiKey) || requestUrl.searchParams.has('key')) {
    return { ok: false, code: 'gemini_error' };
  }

  const body = {
    model: GEMINI_MODEL,
    background: true,
    input: [
      {
        type: 'video',
        uri: canonicalYoutubeWatchUrl(input.videoId),
        processing: {
          type: 'static',
          start_offset: offsetLabel(input.start),
          end_offset: offsetLabel(input.end),
        },
      },
      { type: 'text', text: CLIP_PROMPT },
    ],
  };

  let response: Response;
  try {
    response = await fetchWithTimeout(
      input.fetchImpl,
      href,
      {
        method: 'POST',
        redirect: 'manual',
        headers: geminiHeaders(apiKey),
        body: JSON.stringify(body),
      },
      GEMINI_TIMEOUT_MS,
    );
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'gemini_error' };
  }

  if (response.status >= 300 && response.status < 400) return { ok: false, code: 'gemini_error' };
  const parsed = await readGeminiPayload(response);
  if (!parsed.ok) return parsed;
  if (parsed.status < 200 || parsed.status >= 300) {
    if (payloadMentionsQuota(parsed.status, parsed.payload)) return { ok: false, code: 'quota_exhausted' };
    return { ok: false, code: 'gemini_error' };
  }
  const interactionId = interactionIdFromPayload(parsed.payload);
  if (!interactionId) return { ok: false, code: 'invalid_response' };
  return { ok: true, interactionId };
}

/**
 * Interactions API `status` (documented values: in_progress, requires_action,
 * completed, failed, cancelled, incomplete).
 * - `incomplete` is terminal: polling again will not finish it.
 * - `requires_action` waits for client input (tool results). This service
 *   sends no tools and never answers, so it is terminal here too.
 * Both become `failed` so the client stops polling with a 200 instead of a 502.
 * queued/running/pending/processing are older aliases kept as in_progress.
 * Any other value stays null (invalid_response, 502). It is not guessed to be
 * in progress, because an unknown terminal state would then be polled until
 * the handle expires.
 */
function mapRemoteStatus(value: unknown): 'in_progress' | 'completed' | 'failed' | 'cancelled' | null {
  if (value === 'completed') return 'completed';
  if (value === 'failed' || value === 'incomplete' || value === 'requires_action') return 'failed';
  if (value === 'cancelled' || value === 'canceled') return 'cancelled';
  if (
    value === 'in_progress' ||
    value === 'queued' ||
    value === 'running' ||
    value === 'pending' ||
    value === 'processing'
  ) {
    return 'in_progress';
  }
  return null;
}

function outputText(modelOutput: unknown): string | null {
  if (typeof modelOutput === 'string') return modelOutput;
  const record = asRecord(modelOutput);
  if (record && typeof record.text === 'string') return record.text;
  if (Array.isArray(modelOutput)) {
    const texts = modelOutput.map((part) => {
      if (typeof part === 'string') return part;
      const row = asRecord(part);
      if (!row) return '';
      if (typeof row.text === 'string') return row.text;
      if (typeof row.content === 'string') return row.content;
      return '';
    });
    const joined = texts.join('\n').trim();
    return joined || null;
  }
  return null;
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(trimmed) as unknown;
}

/**
 * Older trial prompts returned `{ materials, steps }` without `kind`.
 * Map those rows into the observations shape. Prefer `observations` when both
 * exist. Default `provenance` to `in_process`. Default `evidence` to `audio`
 * only for this legacy shape when a step omits it; `toObservation` still
 * rejects any other invalid evidence value.
 */
function rowsFromLegacyRecipe(record: Record<string, unknown>): unknown[] | null {
  const hasMaterials = Array.isArray(record.materials);
  const hasSteps = Array.isArray(record.steps);
  if (!hasMaterials && !hasSteps) return null;
  const rows: unknown[] = [];
  if (hasMaterials) {
    for (const row of record.materials as unknown[]) {
      const item = asRecord(row);
      if (!item) continue;
      rows.push({
        kind: 'material',
        name: item.name,
        amountText: item.amountText ?? null,
        group: item.group ?? null,
        ...(item.text !== undefined ? { text: item.text } : {}),
        timeSec: item.timeSec,
        evidence: item.evidence,
        provenance: item.provenance ?? 'in_process',
      });
    }
  }
  if (hasSteps) {
    for (const row of record.steps as unknown[]) {
      const item = asRecord(row);
      if (!item) continue;
      rows.push({
        kind: 'step',
        ...(item.name !== undefined ? { name: item.name } : {}),
        amountText: item.amountText ?? null,
        group: item.group ?? null,
        text: item.text,
        timeSec: item.timeSec,
        evidence: item.evidence ?? 'audio',
        provenance: item.provenance ?? 'in_process',
      });
    }
  }
  return rows;
}

function observationRows(modelOutput: unknown): unknown[] | null {
  const record = asRecord(modelOutput);
  if (record && Array.isArray(record.observations)) return record.observations;
  if (record) {
    const legacy = rowsFromLegacyRecipe(record);
    if (legacy) return legacy;
  }
  if (Array.isArray(modelOutput)) return modelOutput;
  const text = outputText(modelOutput);
  if (text == null) return null;
  try {
    const parsed = parseJsonLoose(text);
    if (Array.isArray(parsed)) return parsed;
    const wrapped = asRecord(parsed);
    if (wrapped && Array.isArray(wrapped.observations)) return wrapped.observations;
    if (wrapped) {
      const legacy = rowsFromLegacyRecipe(wrapped);
      if (legacy) return legacy;
    }
    return null;
  } catch {
    return null;
  }
}

function nullableText(value: unknown, max: number): string | null | undefined {
  if (value == null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) return undefined;
  return trimmed.length === 0 ? null : trimmed;
}

function toObservation(row: unknown, start: number, end: number): VideoObservation | null {
  const record = asRecord(row);
  if (!record) return null;
  if (record.kind !== 'material' && record.kind !== 'step') return null;
  if (record.evidence !== 'audio' && record.evidence !== 'onscreen' && record.evidence !== 'both') return null;
  const provenance =
    record.provenance == null ? 'in_process' : record.provenance === 'in_process' || record.provenance === 'summary_card' ? record.provenance : null;
  if (provenance == null) return null;

  const amountText = nullableText(record.amountText, AMOUNT_MAX);
  const group = nullableText(record.group, NAME_MAX);
  if (amountText === undefined || group === undefined) return null;

  const name = nullableText(record.name, NAME_MAX);
  const text = nullableText(record.text, TEXT_MAX);
  if (name === undefined || text === undefined) return null;
  if (record.kind === 'material' && !name) return null;
  if (record.kind === 'step' && !text) return null;

  let absSec: number | null = null;
  if (record.timeSec != null) {
    if (typeof record.timeSec !== 'number' || !Number.isFinite(record.timeSec)) return null;
    if (record.timeSec < 0 || record.timeSec > end - start + 1) return null;
    absSec = start + record.timeSec;
  }

  return {
    kind: record.kind,
    ...(name ? { name } : {}),
    amountText,
    group,
    ...(text ? { text } : {}),
    absSec,
    evidence: record.evidence,
    clipId: `${start}-${end}`,
    clipStartSec: start,
    clipEndSec: end,
    provenance,
  };
}

/**
 * Rows from a model source (steps text, or a `model_output` / `outputs` fallback).
 * Invalid rows inside a real observations array are dropped.
 * Unparseable input returns []. `pollClip` does not treat that [] as a completed
 * clip when the source was missing or was not an observations payload.
 */
export function observationsFromModelOutput(modelOutput: unknown, start: number, end: number): VideoObservation[] {
  const rows = observationRows(modelOutput);
  if (!rows) return [];
  const observations: VideoObservation[] = [];
  for (const row of rows) {
    if (observations.length >= OBS_MAX) break;
    const observation = toObservation(row, start, end);
    if (observation) observations.push(observation);
  }
  return observations;
}

/**
 * Text from `steps` entries with `type === "model_output"`.
 * String `content[].text` values are concatenated in step order, then part
 * order, with no separator. `user_input` and `thought` steps are ignored,
 * and `signature` is not model output.
 */
function modelOutputStepText(payload: unknown): string | null {
  const record = asRecord(payload);
  if (!record || !Array.isArray(record.steps)) return null;
  const parts: string[] = [];
  for (const step of record.steps) {
    const stepRecord = asRecord(step);
    if (!stepRecord || stepRecord.type !== 'model_output') continue;
    if (!Array.isArray(stepRecord.content)) continue;
    for (const part of stepRecord.content) {
      const partRecord = asRecord(part);
      if (!partRecord || typeof partRecord.text !== 'string') continue;
      parts.push(partRecord.text);
    }
  }
  if (parts.length === 0) return null;
  const text = parts.join('');
  return text.trim() ? text : null;
}

/** Legacy shapes: JSON string, `{ observations }`, an array, or `{ text }`. */
function fallbackModelSource(value: unknown): unknown | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value)) return value;
  const record = asRecord(value);
  if (!record) return undefined;
  if (Array.isArray(record.observations)) return value;
  if (typeof record.text === 'string' && record.text.trim()) return value;
  return undefined;
}

/**
 * Source for a completed interaction's observations.
 * Stored interactions expose model text under `steps` (`type === "model_output"`).
 * When that text is missing or blank, fall back to top-level `model_output`,
 * then top-level `outputs`. Non-empty steps text wins when a fallback is also
 * present. Returns null when no model text or fallback source exists.
 */
export function extractCompletedModelSource(payload: unknown): unknown | null {
  const fromSteps = modelOutputStepText(payload);
  if (fromSteps != null) return fromSteps;
  const record = asRecord(payload);
  if (!record) return null;
  const fromModelOutput = fallbackModelSource(record.model_output);
  if (fromModelOutput !== undefined) return fromModelOutput;
  const fromOutputs = fallbackModelSource(record.outputs);
  if (fromOutputs !== undefined) return fromOutputs;
  return null;
}

export async function pollClip(input: PollClipInput): Promise<PollClipResult> {
  if (!isInteractionId(input.interactionId) || !isClipSpan(input.start, input.end)) {
    return { ok: false, code: 'invalid_interaction' };
  }
  const apiKey = input.apiKey.trim();
  if (!apiKey) return { ok: false, code: 'gemini_error' };

  let requestUrl: URL;
  try {
    requestUrl = interactionResourceUrl(input.interactionId);
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
  const href = requestUrl.toString();
  if (href.includes(apiKey)) return { ok: false, code: 'gemini_error' };

  let response: Response;
  try {
    response = await fetchWithTimeout(
      input.fetchImpl,
      href,
      { method: 'GET', redirect: 'manual', headers: geminiHeaders(apiKey) },
      GEMINI_TIMEOUT_MS,
    );
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'gemini_error' };
  }

  if (response.status >= 300 && response.status < 400) return { ok: false, code: 'gemini_error' };
  const parsed = await readGeminiPayload(response);
  if (!parsed.ok) return parsed;
  if (parsed.status < 200 || parsed.status >= 300) {
    if (payloadMentionsQuota(parsed.status, parsed.payload)) return { ok: false, code: 'quota_exhausted' };
    return { ok: false, code: 'gemini_error' };
  }

  const record = asRecord(parsed.payload);
  const status = mapRemoteStatus(record?.status);
  if (status === 'in_progress' || status === 'cancelled') return { ok: true, status };
  if (status === 'failed') {
    const errorCode = payloadMentionsQuota(200, record?.error ?? record) ? 'quota_exhausted' : 'gemini_failed';
    const detail = geminiErrorDetail(record?.error);
    return detail ? { ok: true, status: 'failed', errorCode, detail } : { ok: true, status: 'failed', errorCode };
  }
  if (status !== 'completed' || !record) return { ok: false, code: 'invalid_response' };
  const source = extractCompletedModelSource(record);
  // No model text is an error. Text that is not an observations payload is too.
  // A real empty list (`[]` or `{ observations: [] }`) stays completed.
  if (source == null || observationRows(source) == null) return { ok: false, code: 'invalid_response' };
  return {
    ok: true,
    status: 'completed',
    observations: observationsFromModelOutput(source, input.start, input.end),
  };
}

const ISO_DURATION = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/;

export function parseYoutubeIsoDuration(value: string): number | null {
  const match = ISO_DURATION.exec(value);
  if (!match) return null;
  if (match[1] == null && match[2] == null && match[3] == null) return null;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds;
}

/** videos.list?part=contentDetails for one id. Returns null when duration is unavailable. */
export async function fetchOfficialDuration(options: {
  videoId: string;
  apiKey: string;
  fetchImpl: FetchLike;
}): Promise<number | null> {
  const apiKey = options.apiKey.trim();
  if (!apiKey || !isElevenCharVideoId(options.videoId)) return null;
  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  url.searchParams.set('part', 'contentDetails');
  url.searchParams.set('id', options.videoId);
  url.searchParams.set('key', apiKey);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      options.fetchImpl,
      url.toString(),
      { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' } },
      8000,
    );
  } catch {
    return null;
  }
  if (response.status < 200 || response.status >= 300) return null;
  const body = await readBodyLimited(response, MAX_RESPONSE_BYTES);
  if (!body.ok) return null;
  try {
    const parsed = JSON.parse(body.text) as unknown;
    const record = asRecord(parsed);
    const items = record?.items;
    if (!Array.isArray(items) || items.length === 0) return null;
    const first = asRecord(items[0]);
    const details = asRecord(first?.contentDetails);
    if (typeof details?.duration !== 'string') return null;
    return parseYoutubeIsoDuration(details.duration);
  } catch {
    return null;
  }
}

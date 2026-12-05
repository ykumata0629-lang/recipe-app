import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

import { fetchWithTimeout, isTimeoutError, readBodyLimited, type FetchLike } from './httpUtil';
import {
  extractCompletedModelSource,
  GEMINI_API_ORIGIN,
  GEMINI_API_REVISION,
  GEMINI_INTERACTIONS_PATH,
  isInteractionId,
} from './videoAnalyze';

/**
 * Magazine and book page screenshots. One background interaction per start.
 * Background jobs require store=true. Every image create sends `store: true`
 * explicitly. The interaction is deleted when status reaches a terminal state.
 * This process keeps only daily caps and an idempotency map of hashes and
 * handles. Image bytes are not written to disk, logged, or kept after the
 * request returns. Handles use their own HKDF info and salt, so a video handle
 * never verifies here and an image handle never verifies as a video handle.
 */

export const IMAGE_MODEL_DEFAULT = 'gemini-4-hydrogen';
export const IMAGE_FALLBACK_MODEL_DEFAULT = 'gemini-3.8-flash';
export const IMAGE_MAX_COUNT = 4;
export const IMAGE_MAX_DECODED_BYTES = 1_500_000;
export const IMAGE_MAX_TOTAL_DECODED_BYTES = 2_900_000;
export const IMAGE_MAX_BODY_BYTES = 4_000_000;
export const IMAGE_BODY_READ_TIMEOUT_MS = 20_000;
export const IMAGE_START_CAP_PER_TOKEN = 6;
export const IMAGE_START_CAP_GLOBAL = 30;
export const IMAGE_EARLY_POLL_INTERVAL_MS = 2_000;
export const IMAGE_EARLY_CHECK_MS = 12_000;
export const IMAGE_START_DEADLINE_MS = 25_000;
/** Status GET + DELETE share this budget, measured from invocation start. */
export const IMAGE_STATUS_DEADLINE_MS = 25_000;
/** Skip the fallback create when less than this remains on the start deadline. */
export const IMAGE_FALLBACK_MIN_REMAINING_MS = 4_000;
export const IMAGE_FALLBACK_AFTER_MS = 60_000;
export const IMAGE_HANDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const IMAGE_IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;
const IMAGE_GEMINI_TIMEOUT_MS = 20_000;
const IMAGE_STATUS_GET_MAX_MS = 15_000;
const IMAGE_STATUS_DELETE_RESERVE_MS = 5_000;
const IMAGE_STATUS_DELETE_MAX_MS = 5_000;
/** Do not start a Gemini call when less than this remains on the deadline. */
const IMAGE_MIN_CALL_MS = 1_000;
const HANDLE_INFO = 'recipe-extractor/image-analyze-handle/v1';
const HANDLE_SALT = 'recipe-extractor/image-analyze-handle/v1/salt';
const HANDLE_FUTURE_SKEW_MS = 60_000;
const MAX_RESPONSE_BYTES = 512_000;
const MAX_EARLY_POLLS = 10;

const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const STANDARD_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SERVINGS_EXACT = /^(0|[1-9]\d*)(人分|人前)$/;
const ENUM_TOKEN = /^[A-Z][A-Z0-9_]{0,40}$/;
const QUOTA_ENUM = 'RESOURCE_EXHAUSTED';

const TITLE_MAX = 200;
const NAME_MAX = 120;
const AMOUNT_MAX = 80;
const NOTE_MAX = 200;
const GROUP_MAX = 80;
const HEADING_MAX = 120;
const STEP_TEXT_MAX = 2000;
const SERVINGS_TEXT_MAX = 80;
const UNCERTAIN_MAX_LEN = 300;
const RECIPES_MAX = 5;
const INGREDIENTS_MAX = 80;
const STEPS_MAX = 40;
const UNCERTAIN_MAX = 20;

/**
 * Japanese prompt for magazine and book recipe pages.
 * Quantities stay verbatim. Pages of one dish become one recipe.
 */
export const IMAGE_PROMPT = [
  'これらは雑誌または書籍のレシピページを撮影したスクリーンショットまたは写真です。画像は1枚から4枚で、順番が前後していることがあります。',
  '画像は送られた順に 0 から番号が付いています。各材料・手順の imageIndex には、その記載が見える画像の番号を入れてください。特定できないときは -1 です。',
  '日本語の縦書きと段組みを、正しい読み順で読んでください。縦書きは右の段から左へ、段の中は上から下です。',
  '同じレシピに属するページは1つのレシピにまとめてください。ページが本当に別の料理を載せているときだけ、複数のレシピを返してください。',
  '分量は印刷された表記をそのまま amountText に写してください。換算や推測や計算はしないでください。大さじ1〜2 や 少々 のような幅や目安もそのまま残します。分量が印刷されていないときは amountText を空文字にしてください。',
  'servingsText は印刷された人数や個数の表記をそのまま入れてください。印刷が無ければ空文字です。',
  'group は印刷された材料の小見出し（「A」や「たれ」など）があるときだけその表記を入れ、無ければ空文字です。',
  'note は括弧書きなどの印刷された注記をそのまま入れ、無ければ空文字です。',
  '手順は印刷された順（手順番号があるときはその順）に並べ、手順の見出し（太字のリード文）を heading に、本文を text に分けてください。見出しが無ければ heading は空文字です。',
  '記事やエッセイ、店の情報、価格、広告、栄養成分表示、クレジットはレシピに含めないでください。',
  '材料も手順も見えない料理は作らないでください。見えない材料・分量・手順を一般の料理知識で補わないでください。画面に見えるものだけを返してください。',
  '読みに自信がない箇所や、切れていて読めない箇所は uncertain に短い日本語で列挙してください。無ければ空の配列です。',
  '文字列が無い項目は空文字にしてください。JSON だけを返し、説明文は付けないでください。',
].join('\n');

const INGREDIENT_SCHEMA = {
  type: 'object',
  properties: {
    group: { type: 'string' },
    name: { type: 'string' },
    amountText: { type: 'string' },
    note: { type: 'string' },
    imageIndex: { type: 'integer' },
  },
  required: ['group', 'name', 'amountText', 'note', 'imageIndex'],
};

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    heading: { type: 'string' },
    text: { type: 'string' },
    imageIndex: { type: 'integer' },
  },
  required: ['heading', 'text', 'imageIndex'],
};

const RECIPE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    servingsText: { type: 'string' },
    ingredients: { type: 'array', items: INGREDIENT_SCHEMA },
    steps: { type: 'array', items: STEP_SCHEMA },
    uncertain: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'servingsText', 'ingredients', 'steps', 'uncertain'],
};

export const IMAGE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    recipes: { type: 'array', items: RECIPE_SCHEMA },
  },
  required: ['recipes'],
};

export type ImageModelRole = 'primary' | 'fallback';

export type ImageIngredientDraft = {
  name: string;
  amountText: string | null;
  group: string | null;
  note: string | null;
  imageIndex: number | null;
};

export type ImageStepDraft = {
  heading: string | null;
  text: string;
  imageIndex: number | null;
};

export type ImageRecipeDraft = {
  title: string;
  servingsText: string | null;
  servings: number | null;
  ingredients: ImageIngredientDraft[];
  steps: ImageStepDraft[];
  uncertain: string[];
};

export type ValidatedImage = {
  mimeType: 'image/jpeg';
  data: string;
  decodedBytes: number;
};

export type ParsedImageBody =
  | { ok: true; images: ValidatedImage[]; totalBytes: number; fallbackOf: string | null }
  | { ok: false; code: 'consent_required' | 'invalid_images' | 'invalid_handle' };

export type ImageClock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export type ImageTimings = {
  earlyPollIntervalMs?: number;
  earlyCheckMs?: number;
  startDeadlineMs?: number;
  fallbackMinRemainingMs?: number;
  clock?: ImageClock;
};

type CreateCode = 'quota_exhausted' | 'gemini_error' | 'timeout' | 'invalid_response';
type PublicFail = 'quota_exhausted' | 'gemini_error' | 'timeout';
type StartFailCode = PublicFail | 'rate_limited' | 'invalid_handle' | 'fallback_used' | 'no_fallback';

export type ImageStartOutcome =
  | {
      ok: true;
      handle: string;
      model: ImageModelRole;
      fallbackStarted: boolean;
      earlyFallback: boolean;
      deleted: boolean;
    }
  | {
      ok: false;
      code: StartFailCode;
      fallbackStarted: boolean;
      earlyFallback: boolean;
      deleted: boolean;
    };

export type ImagePollOutcome =
  | { ok: true; status: 'in_progress'; fallbackAvailable: boolean; deleted: false }
  | {
      ok: true;
      status: 'completed';
      recipes: ImageRecipeDraft[];
      model: ImageModelRole;
      modelId: string;
      deleted: boolean;
    }
  | {
      ok: true;
      status: 'failed';
      errorCode: 'quota_exhausted' | 'gemini_failed';
      fallbackAvailable: boolean;
      deleted: boolean;
    }
  | { ok: false; code: PublicFail | 'result_gone'; deleted: false };

type Created = { ok: true; interactionId: string } | { ok: false; code: CreateCode };

type RemoteView =
  | { ok: false; code: PublicFail | 'result_gone' }
  | { ok: true; kind: 'in_progress' }
  | { ok: true; kind: 'completed'; payload: Record<string, unknown> }
  | { ok: true; kind: 'failed'; quota: boolean };

export type IssuedImageHandle = {
  token: string;
  interactionId: string;
  role: ImageModelRole;
  modelId: string;
  imageCount: number;
  apiKey: string;
  issuedAtMs: number;
};

export type VerifiedImageHandle = {
  ok: true;
  interactionId: string;
  role: ImageModelRole;
  modelId: string;
  imageCount: number;
  issuedAtMs: number;
};

export type VerifyImageHandleFailure = {
  ok: false;
  code: 'invalid_handle' | 'expired_handle';
  structural: boolean;
};

type DayCount = { day: string; count: number };
type RememberedStart = { handle: string; untilMs: number };
type HandleKey = { key: string; untilMs: number };

const startsByToken = new Map<string, DayCount>();
let globalStarts: DayCount = { day: '', count: 0 };
const recentStarts = new Map<string, RememberedStart>();
/** Reverse of recentStarts, so a deleted handle can drop its content key. */
const handleToContentKey = new Map<string, HandleKey>();
/** Primary handle or early-claim key → claimed-at ms. Swept with the handle TTL. */
const fallbackClaims = new Map<string, number>();
let timingOverride: ImageTimings | null = null;

function defaultClock(): ImageClock {
  return {
    now: () => Date.now(),
    sleep: (ms: number) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
  };
}

function activeClock(): ImageClock {
  return timingOverride?.clock ?? defaultClock();
}

/** Production clock, or the clock injected by tests. */
export function imageNow(): number {
  return activeClock().now();
}

/** Test-only. Pass nothing to restore production timings. */
export function setImageAnalyzeTimingsForTests(overrides?: ImageTimings): void {
  timingOverride = overrides ?? null;
}

export function resetImageAnalyzeForTests(): void {
  startsByToken.clear();
  globalStarts = { day: '', count: 0 };
  recentStarts.clear();
  handleToContentKey.clear();
  fallbackClaims.clear();
  timingOverride = null;
}

/** Test-only. Sizes after the last sweep, so a no-op sweep fails a retention test. */
export function imageAnalyzeRetentionCountsForTests(): {
  recentStarts: number;
  handleKeys: number;
  startsByToken: number;
  fallbackClaims: number;
} {
  return {
    recentStarts: recentStarts.size,
    handleKeys: handleToContentKey.size,
    startsByToken: startsByToken.size,
    fallbackClaims: fallbackClaims.size,
  };
}

export function resolveImageModel(raw: string | undefined, fallback: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (MODEL_ID_PATTERN.test(trimmed)) return trimmed;
  return fallback;
}

export function distinctImageFallback(primary: string, fallback: string): string | null {
  return fallback !== primary ? fallback : null;
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Drop expired idempotency rows, previous-UTC-day token counts, and fallback
 * claims older than the handle TTL. Called whenever those maps are touched.
 */
function sweepRetention(nowMs: number): void {
  const day = utcDay(nowMs);
  if (globalStarts.day !== '' && globalStarts.day !== day) {
    globalStarts = { day, count: 0 };
  }
  for (const [token, row] of startsByToken) {
    if (row.day !== day) startsByToken.delete(token);
  }
  for (const [key, row] of recentStarts) {
    if (nowMs >= row.untilMs) recentStarts.delete(key);
  }
  for (const [handle, row] of handleToContentKey) {
    const current = recentStarts.get(row.key);
    if (nowMs >= row.untilMs || !current || current.handle !== handle) {
      handleToContentKey.delete(handle);
    }
  }
  for (const [handle, claimedAt] of fallbackClaims) {
    if (nowMs - claimedAt > IMAGE_HANDLE_TTL_MS) fallbackClaims.delete(handle);
  }
}

export function consumeImageStartCap(
  tokenHash: string,
  nowMs: number,
): { ok: true } | { ok: false; code: 'rate_limited' } {
  sweepRetention(nowMs);
  const day = utcDay(nowMs);
  if (globalStarts.day !== day) globalStarts = { day, count: 0 };
  const mine = startsByToken.get(tokenHash);
  const tokenCount = mine && mine.day === day ? mine.count : 0;
  if (globalStarts.count >= IMAGE_START_CAP_GLOBAL || tokenCount >= IMAGE_START_CAP_PER_TOKEN) {
    return { ok: false, code: 'rate_limited' };
  }
  globalStarts = { day, count: globalStarts.count + 1 };
  startsByToken.set(tokenHash, { day, count: tokenCount + 1 });
  return { ok: true };
}

export function refundImageStartCap(tokenHash: string, nowMs: number): void {
  sweepRetention(nowMs);
  const day = utcDay(nowMs);
  if (globalStarts.day === day && globalStarts.count > 0) {
    globalStarts = { day, count: globalStarts.count - 1 };
  }
  const mine = startsByToken.get(tokenHash);
  if (mine && mine.day === day && mine.count > 0) {
    startsByToken.set(tokenHash, { day, count: mine.count - 1 });
  }
}

export function imageContentKey(tokenHash: string, images: readonly { data: string }[]): string {
  let joined = tokenHash;
  for (const image of images) {
    joined += createHash('sha256').update(image.data, 'utf8').digest('hex');
  }
  return createHash('sha256').update(joined, 'utf8').digest('hex');
}

function lookupRemembered(key: string, nowMs: number): string | null {
  sweepRetention(nowMs);
  const row = recentStarts.get(key);
  if (!row) return null;
  if (nowMs >= row.untilMs) {
    recentStarts.delete(key);
    handleToContentKey.delete(row.handle);
    return null;
  }
  return row.handle;
}

function rememberStart(key: string, handle: string, nowMs: number): void {
  sweepRetention(nowMs);
  const untilMs = nowMs + IMAGE_IDEMPOTENCY_WINDOW_MS;
  const previous = recentStarts.get(key);
  if (previous && previous.handle !== handle) handleToContentKey.delete(previous.handle);
  recentStarts.set(key, { handle, untilMs });
  handleToContentKey.set(handle, { key, untilMs });
}

/** Drop the content key that would replay this handle. No-op when it was never stored. */
function forgetHandle(handle: string, nowMs: number): void {
  sweepRetention(nowMs);
  const row = handleToContentKey.get(handle);
  handleToContentKey.delete(handle);
  if (!row) return;
  const remembered = recentStarts.get(row.key);
  if (remembered && remembered.handle === handle) recentStarts.delete(row.key);
}

function claimFallback(handle: string, nowMs: number): boolean {
  sweepRetention(nowMs);
  if (fallbackClaims.has(handle)) return false;
  fallbackClaims.set(handle, nowMs);
  return true;
}

function releaseFallback(handle: string, nowMs: number): void {
  sweepRetention(nowMs);
  fallbackClaims.delete(handle);
}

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

function equalHex(left: string, right: string): boolean {
  if (left.length !== 64 || right.length !== 64) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return timingSafeEqual(a, b);
}

function isModelId(value: string): boolean {
  return MODEL_ID_PATTERN.test(value);
}

function isImageCount(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= IMAGE_MAX_COUNT;
}

export function issueImageHandle(input: IssuedImageHandle): string | null {
  const keys = deriveHandleKeys(input.apiKey);
  if (!keys) return null;
  const tokenHash = bearerTokenHash(input.token);
  if (
    !isInteractionId(input.interactionId) ||
    (input.role !== 'primary' && input.role !== 'fallback') ||
    !isModelId(input.modelId) ||
    !isImageCount(input.imageCount) ||
    !Number.isSafeInteger(input.issuedAtMs) ||
    input.issuedAtMs < 0
  ) {
    return null;
  }
  const plaintext = [
    'v1',
    tokenHash,
    input.interactionId,
    input.role,
    input.modelId,
    String(input.imageCount),
    String(input.issuedAtMs),
  ].join('|');
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', keys.aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const mac = createHmac('sha256', keys.macKey).update(Buffer.concat([iv, ciphertext])).digest();
  return `${b64url(iv)}.${b64url(ciphertext)}.${b64url(mac)}`;
}

export function verifyImageHandle(
  handle: string,
  bearerToken: string,
  apiKey: string,
  nowMs: number,
): VerifiedImageHandle | VerifyImageHandleFailure {
  const invalid = (structural: boolean): VerifyImageHandleFailure => ({
    ok: false,
    code: 'invalid_handle',
    structural,
  });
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
  const [version, tokenHash, interactionId, role, modelId, countRaw, issuedRaw] = fields;
  if (version !== 'v1' || !tokenHash || !/^[0-9a-f]{64}$/.test(tokenHash)) return invalid(false);
  if (!equalHex(tokenHash, bearerTokenHash(bearerToken))) return invalid(false);
  if (!interactionId || !isInteractionId(interactionId)) return invalid(false);
  if (role !== 'primary' && role !== 'fallback') return invalid(false);
  if (!modelId || !isModelId(modelId)) return invalid(false);
  const imageCount = Number(countRaw);
  if (!isImageCount(imageCount) || countRaw !== String(imageCount)) return invalid(false);
  const issuedAtMs = Number(issuedRaw);
  if (!Number.isSafeInteger(issuedAtMs) || issuedRaw !== String(issuedAtMs) || issuedAtMs < 0) {
    return invalid(false);
  }
  if (issuedAtMs > nowMs + HANDLE_FUTURE_SKEW_MS) return invalid(false);
  if (nowMs > issuedAtMs + IMAGE_HANDLE_TTL_MS) {
    return { ok: false, code: 'expired_handle', structural: false };
  }
  return { ok: true, interactionId, role, modelId, imageCount, issuedAtMs };
}

function decodedImage(data: string): Buffer | null {
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0) return null;
  if (!STANDARD_B64.test(data)) return null;
  const buf = Buffer.from(data, 'base64');
  if (buf.length === 0 || buf.toString('base64') !== data) return null;
  return buf;
}

export function parseImageStartBody(body: Record<string, unknown>): ParsedImageBody {
  if (body.geminiConsent !== true) return { ok: false, code: 'consent_required' };
  let fallbackOf: string | null = null;
  if (body.fallbackOf != null) {
    if (typeof body.fallbackOf !== 'string' || body.fallbackOf.trim() === '') {
      return { ok: false, code: 'invalid_handle' };
    }
    fallbackOf = body.fallbackOf;
  }
  const images = body.images;
  if (!Array.isArray(images) || images.length < 1 || images.length > IMAGE_MAX_COUNT) {
    return { ok: false, code: 'invalid_images' };
  }
  const validated: ValidatedImage[] = [];
  let total = 0;
  for (const image of images) {
    if (!image || typeof image !== 'object' || Array.isArray(image)) {
      return { ok: false, code: 'invalid_images' };
    }
    const row = image as Record<string, unknown>;
    if (row.mimeType !== 'image/jpeg' || typeof row.data !== 'string') {
      return { ok: false, code: 'invalid_images' };
    }
    const buf = decodedImage(row.data);
    if (!buf || buf.length < 1 || buf.length > IMAGE_MAX_DECODED_BYTES) {
      return { ok: false, code: 'invalid_images' };
    }
    if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      return { ok: false, code: 'invalid_images' };
    }
    total += buf.length;
    if (total > IMAGE_MAX_TOTAL_DECODED_BYTES) return { ok: false, code: 'invalid_images' };
    validated.push({ mimeType: 'image/jpeg', data: row.data, decodedBytes: buf.length });
  }
  return { ok: true, images: validated, totalBytes: total, fallbackOf };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stripControls(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function clip(value: string, max: number): string {
  const cleaned = stripControls(value);
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function emptyToNull(value: string): string | null {
  return value.length === 0 ? null : value;
}

function imageIndexOrNull(value: unknown, imageCount: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 0 || value >= imageCount) return null;
  return value;
}

function servingsCount(text: string | null): number | null {
  if (!text) return null;
  const match = SERVINGS_EXACT.exec(text);
  if (!match?.[1]) return null;
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count)) return null;
  return count;
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(trimmed) as unknown;
}

/** Null when the model source is not a recipes object. An empty list is valid. */
export function normalizeImageModelSource(source: unknown, imageCount: number): ImageRecipeDraft[] | null {
  let value = source;
  if (typeof value === 'string') {
    try {
      value = parseJsonLoose(value);
    } catch {
      return null;
    }
  }
  const wrapped = asRecord(value);
  if (wrapped && typeof wrapped.text === 'string' && !Array.isArray(wrapped.recipes)) {
    try {
      value = parseJsonLoose(wrapped.text);
    } catch {
      return null;
    }
  }
  const record = asRecord(value);
  if (!record || !Array.isArray(record.recipes)) return null;
  const count = isImageCount(imageCount) ? imageCount : 0;
  const recipes: ImageRecipeDraft[] = [];
  for (const item of record.recipes) {
    if (recipes.length >= RECIPES_MAX) break;
    const row = asRecord(item);
    if (!row) continue;
    const title = typeof row.title === 'string' ? clip(row.title, TITLE_MAX) : '';
    const servingsText =
      typeof row.servingsText === 'string' ? emptyToNull(clip(row.servingsText, SERVINGS_TEXT_MAX)) : null;
    const ingredients: ImageIngredientDraft[] = [];
    if (Array.isArray(row.ingredients)) {
      for (const raw of row.ingredients) {
        if (ingredients.length >= INGREDIENTS_MAX) break;
        const ing = asRecord(raw);
        if (!ing || typeof ing.name !== 'string') continue;
        const name = clip(ing.name, NAME_MAX);
        if (!name) continue;
        const amountText = typeof ing.amountText === 'string' ? emptyToNull(clip(ing.amountText, AMOUNT_MAX)) : null;
        const group = typeof ing.group === 'string' ? emptyToNull(clip(ing.group, GROUP_MAX)) : null;
        const note = typeof ing.note === 'string' ? emptyToNull(clip(ing.note, NOTE_MAX)) : null;
        ingredients.push({
          name,
          amountText,
          group,
          note,
          imageIndex: imageIndexOrNull(ing.imageIndex, count),
        });
      }
    }
    const steps: ImageStepDraft[] = [];
    if (Array.isArray(row.steps)) {
      for (const raw of row.steps) {
        if (steps.length >= STEPS_MAX) break;
        const step = asRecord(raw);
        if (!step || typeof step.text !== 'string') continue;
        const text = clip(step.text, STEP_TEXT_MAX);
        if (!text) continue;
        const heading = typeof step.heading === 'string' ? emptyToNull(clip(step.heading, HEADING_MAX)) : null;
        steps.push({ heading, text, imageIndex: imageIndexOrNull(step.imageIndex, count) });
      }
    }
    if (!title && ingredients.length === 0 && steps.length === 0) continue;
    const uncertain: string[] = [];
    if (Array.isArray(row.uncertain)) {
      for (const raw of row.uncertain) {
        if (uncertain.length >= UNCERTAIN_MAX) break;
        if (typeof raw !== 'string') continue;
        const text = clip(raw, UNCERTAIN_MAX_LEN);
        if (text) uncertain.push(text);
      }
    }
    recipes.push({
      title,
      servingsText,
      servings: servingsCount(servingsText),
      ingredients,
      steps,
      uncertain,
    });
  }
  return recipes;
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

function endpointOk(url: URL, apiKey: string): boolean {
  const href = url.toString();
  return !href.includes(apiKey) && !url.searchParams.has('key') && url.search === '';
}

function textMentionsQuota(value: string): boolean {
  return /quota|billing|resource_exhausted|paid/i.test(value);
}

function collectText(node: unknown, parts: string[], depth: number): void {
  if (depth > 4 || node == null) return;
  if (typeof node === 'string' || typeof node === 'number') {
    parts.push(String(node));
    return;
  }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 8)) collectText(item, parts, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(node as Record<string, unknown>).slice(0, 20)) {
    parts.push(key);
    collectText(item, parts, depth + 1);
  }
}

function enumToken(value: unknown): string | null {
  return typeof value === 'string' && ENUM_TOKEN.test(value) ? value : null;
}

/** Quota from HTTP status, enum code/status on `error` and `errors[]`, or those fields' text. */
function mentionsQuota(status: number, payload: unknown): boolean {
  if (status === 402 || status === 429) return true;
  const record = asRecord(payload);
  const nodes: unknown[] = [];
  if (record?.error) nodes.push(record.error);
  if (record && Array.isArray(record.errors)) nodes.push(...record.errors.slice(0, 8));
  for (const node of nodes) {
    const row = asRecord(node);
    if (!row) continue;
    if (enumToken(row.code) === QUOTA_ENUM || enumToken(row.status) === QUOTA_ENUM) return true;
  }
  const parts: string[] = [];
  collectText(record ? { error: record.error, errors: record.errors } : payload, parts, 0);
  return textMentionsQuota(parts.join('\n'));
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
  if (!body.text.trim()) return { ok: true, status: response.status, payload: null };
  try {
    return { ok: true, status: response.status, payload: JSON.parse(body.text) as unknown };
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
}

function requestBudget(deadlineAt: number, nowMs: number): number {
  return Math.max(1, Math.min(IMAGE_GEMINI_TIMEOUT_MS, deadlineAt - nowMs));
}

/** False when a call started now cannot finish inside the deadline. */
function hasCallTime(deadlineAt: number, nowMs: number): boolean {
  return deadlineAt - nowMs >= IMAGE_MIN_CALL_MS;
}

async function deleteIfTime(input: {
  interactionId: string;
  fetchImpl: FetchLike;
  apiKey: string;
  deadlineAt: number;
  nowMs: number;
}): Promise<boolean> {
  if (!hasCallTime(input.deadlineAt, input.nowMs)) return false;
  return deleteInteraction({
    interactionId: input.interactionId,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    timeoutMs: requestBudget(input.deadlineAt, input.nowMs),
  });
}

function imageParts(images: readonly ValidatedImage[]): Record<string, string>[] {
  const parts: Record<string, string>[] = [];
  for (const image of images) {
    parts.push({ type: 'image', mime_type: 'image/jpeg', data: image.data });
  }
  parts.push({ type: 'text', text: IMAGE_PROMPT });
  return parts;
}

async function createInteraction(input: {
  model: string;
  images: readonly ValidatedImage[];
  fetchImpl: FetchLike;
  apiKey: string;
  timeoutMs: number;
}): Promise<Created> {
  const apiKey = input.apiKey.trim();
  if (!apiKey || !isModelId(input.model)) return { ok: false, code: 'gemini_error' };
  let requestUrl: URL;
  try {
    requestUrl = interactionsCollectionUrl();
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
  if (!endpointOk(requestUrl, apiKey)) return { ok: false, code: 'gemini_error' };
  const body = {
    model: input.model,
    background: true,
    store: true,
    input: imageParts(input.images),
    response_format: { type: 'text', mime_type: 'application/json', schema: IMAGE_RESPONSE_SCHEMA },
  };
  let response: Response;
  try {
    response = await fetchWithTimeout(
      input.fetchImpl,
      requestUrl.toString(),
      {
        method: 'POST',
        redirect: 'manual',
        headers: geminiHeaders(apiKey),
        body: JSON.stringify(body),
      },
      input.timeoutMs,
    );
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'gemini_error' };
  }
  if (response.status >= 300 && response.status < 400) return { ok: false, code: 'gemini_error' };
  const parsed = await readGeminiPayload(response);
  if (!parsed.ok) return { ok: false, code: parsed.code === 'timeout' ? 'timeout' : 'gemini_error' };
  if (parsed.status < 200 || parsed.status >= 300) {
    if (mentionsQuota(parsed.status, parsed.payload)) return { ok: false, code: 'quota_exhausted' };
    return { ok: false, code: 'gemini_error' };
  }
  const interactionId = interactionIdFromPayload(parsed.payload);
  if (!interactionId) return { ok: false, code: 'invalid_response' };
  return { ok: true, interactionId };
}

function mapRemoteKind(value: unknown): 'in_progress' | 'completed' | 'failed' | null {
  if (value === 'completed') return 'completed';
  if (
    value === 'failed' ||
    value === 'incomplete' ||
    value === 'requires_action' ||
    value === 'cancelled' ||
    value === 'canceled'
  ) {
    return 'failed';
  }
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

async function readInteraction(input: {
  interactionId: string;
  fetchImpl: FetchLike;
  apiKey: string;
  timeoutMs: number;
}): Promise<RemoteView> {
  const apiKey = input.apiKey.trim();
  if (!apiKey || !isInteractionId(input.interactionId)) return { ok: false, code: 'gemini_error' };
  let requestUrl: URL;
  try {
    requestUrl = interactionResourceUrl(input.interactionId);
  } catch {
    return { ok: false, code: 'gemini_error' };
  }
  if (!endpointOk(requestUrl, apiKey)) return { ok: false, code: 'gemini_error' };
  let response: Response;
  try {
    response = await fetchWithTimeout(
      input.fetchImpl,
      requestUrl.toString(),
      { method: 'GET', redirect: 'manual', headers: geminiHeaders(apiKey) },
      input.timeoutMs,
    );
  } catch (error) {
    if (isTimeoutError(error)) return { ok: false, code: 'timeout' };
    return { ok: false, code: 'gemini_error' };
  }
  if (response.status === 404) {
    await readGeminiPayload(response);
    return { ok: false, code: 'result_gone' };
  }
  if (response.status >= 300 && response.status < 400) return { ok: false, code: 'gemini_error' };
  const parsed = await readGeminiPayload(response);
  if (!parsed.ok) return { ok: false, code: parsed.code === 'timeout' ? 'timeout' : 'gemini_error' };
  if (parsed.status < 200 || parsed.status >= 300) {
    if (mentionsQuota(parsed.status, parsed.payload)) return { ok: false, code: 'quota_exhausted' };
    return { ok: false, code: 'gemini_error' };
  }
  const record = asRecord(parsed.payload);
  const kind = mapRemoteKind(record?.status);
  if (kind === 'in_progress') return { ok: true, kind: 'in_progress' };
  if (kind === 'failed') return { ok: true, kind: 'failed', quota: mentionsQuota(200, record) };
  if (kind === 'completed' && record) return { ok: true, kind: 'completed', payload: record };
  return { ok: false, code: 'gemini_error' };
}

async function deleteInteraction(input: {
  interactionId: string;
  fetchImpl: FetchLike;
  apiKey: string;
  timeoutMs: number;
}): Promise<boolean> {
  const apiKey = input.apiKey.trim();
  if (!apiKey || !isInteractionId(input.interactionId)) return false;
  let requestUrl: URL;
  try {
    requestUrl = interactionResourceUrl(input.interactionId);
  } catch {
    return false;
  }
  if (!endpointOk(requestUrl, apiKey)) return false;
  try {
    const response = await fetchWithTimeout(
      input.fetchImpl,
      requestUrl.toString(),
      { method: 'DELETE', redirect: 'manual', headers: geminiHeaders(apiKey) },
      input.timeoutMs,
    );
    await readGeminiPayload(response);
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}

function publicCode(code: CreateCode): PublicFail {
  if (code === 'quota_exhausted') return 'quota_exhausted';
  if (code === 'timeout') return 'timeout';
  return 'gemini_error';
}

function combineFails(primary: CreateCode, fallback: CreateCode): PublicFail {
  if (primary === 'quota_exhausted' && fallback === 'quota_exhausted') return 'quota_exhausted';
  if (primary === 'timeout' || fallback === 'timeout') return 'timeout';
  return 'gemini_error';
}

function ambiguousCreate(code: CreateCode): boolean {
  return code === 'timeout' || code === 'invalid_response';
}

function timingsOf(input: ImageTimings): {
  earlyPollIntervalMs: number;
  earlyCheckMs: number;
  startDeadlineMs: number;
  fallbackMinRemainingMs: number;
} {
  const overlay = timingOverride ?? {};
  return {
    earlyPollIntervalMs: input.earlyPollIntervalMs ?? overlay.earlyPollIntervalMs ?? IMAGE_EARLY_POLL_INTERVAL_MS,
    earlyCheckMs: input.earlyCheckMs ?? overlay.earlyCheckMs ?? IMAGE_EARLY_CHECK_MS,
    startDeadlineMs: input.startDeadlineMs ?? overlay.startDeadlineMs ?? IMAGE_START_DEADLINE_MS,
    fallbackMinRemainingMs:
      input.fallbackMinRemainingMs ?? overlay.fallbackMinRemainingMs ?? IMAGE_FALLBACK_MIN_REMAINING_MS,
  };
}

function failedStart(
  code: StartFailCode,
  extra: { fallbackStarted?: boolean; earlyFallback?: boolean; deleted?: boolean } = {},
): ImageStartOutcome {
  return {
    ok: false,
    code,
    fallbackStarted: extra.fallbackStarted ?? false,
    earlyFallback: extra.earlyFallback ?? false,
    deleted: extra.deleted ?? false,
  };
}

export async function runImageStart(input: {
  token: string;
  tokenHash: string;
  images: readonly ValidatedImage[];
  apiKey: string;
  primaryModel: string;
  fallbackModel: string;
  fetchImpl: FetchLike;
  startedAtMs?: number;
  fallbackOf?: string | null;
  earlyPollIntervalMs?: number;
  earlyCheckMs?: number;
  startDeadlineMs?: number;
  fallbackMinRemainingMs?: number;
  clock?: ImageClock;
}): Promise<ImageStartOutcome> {
  const clock = input.clock ?? activeClock();
  const startedAtMs = input.startedAtMs ?? clock.now();
  const timing = timingsOf(input);
  const deadlineAt = startedAtMs + timing.startDeadlineMs;
  const fallbackModel = distinctImageFallback(input.primaryModel, input.fallbackModel);
  const contentKey = imageContentKey(input.tokenHash, input.images);
  const remain = () => deadlineAt - clock.now();
  const enoughForOneCreate = () => remain() >= timing.fallbackMinRemainingMs + IMAGE_MIN_CALL_MS;

  if (input.fallbackOf) {
    if (!enoughForOneCreate()) return failedStart('timeout');
    return runFallbackOf({
      token: input.token,
      images: input.images,
      fallbackOf: input.fallbackOf,
      apiKey: input.apiKey,
      fallbackModel,
      fetchImpl: input.fetchImpl,
      nowMs: clock.now(),
      contentKey,
      deadlineAt,
      clock,
    });
  }

  const replay = lookupRemembered(contentKey, clock.now());
  if (replay) {
    const still = verifyImageHandle(replay, input.token, input.apiKey, clock.now());
    if (still.ok) {
      return {
        ok: true,
        handle: replay,
        model: still.role,
        fallbackStarted: false,
        earlyFallback: false,
        deleted: false,
      };
    }
  }

  if (!enoughForOneCreate()) return failedStart('timeout');

  const cap = consumeImageStartCap(input.tokenHash, startedAtMs);
  if (!cap.ok) return failedStart('rate_limited');
  if (!hasCallTime(deadlineAt, clock.now())) {
    refundImageStartCap(input.tokenHash, startedAtMs);
    return failedStart('timeout');
  }

  const primary = await createInteraction({
    model: input.primaryModel,
    images: input.images,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    timeoutMs: requestBudget(deadlineAt, clock.now()),
  });
  if (!primary.ok) {
    if (!fallbackModel || remain() < timing.fallbackMinRemainingMs || !hasCallTime(deadlineAt, clock.now())) {
      if (!ambiguousCreate(primary.code)) refundImageStartCap(input.tokenHash, startedAtMs);
      return failedStart(publicCode(primary.code));
    }
    const created = await createInteraction({
      model: fallbackModel,
      images: input.images,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      timeoutMs: requestBudget(deadlineAt, clock.now()),
    });
    if (!created.ok) {
      if (!ambiguousCreate(primary.code) && !ambiguousCreate(created.code)) {
        refundImageStartCap(input.tokenHash, startedAtMs);
      }
      return failedStart(combineFails(primary.code, created.code), { fallbackStarted: true });
    }
    const issuedAtMs = clock.now();
    const handle = issueImageHandle({
      token: input.token,
      interactionId: created.interactionId,
      role: 'fallback',
      modelId: fallbackModel,
      imageCount: input.images.length,
      apiKey: input.apiKey,
      issuedAtMs,
    });
    if (!handle) {
      const deleted = await deleteIfTime({
        interactionId: created.interactionId,
        fetchImpl: input.fetchImpl,
        apiKey: input.apiKey,
        deadlineAt,
        nowMs: clock.now(),
      });
      return failedStart('gemini_error', { fallbackStarted: true, deleted });
    }
    rememberStart(contentKey, handle, clock.now());
    return { ok: true, handle, model: 'fallback', fallbackStarted: true, earlyFallback: false, deleted: false };
  }

  const createdAt = clock.now();
  const earlyEnd = Math.min(createdAt + timing.earlyCheckMs, deadlineAt - timing.fallbackMinRemainingMs);
  let polls = 0;
  while (
    timing.earlyPollIntervalMs > 0 &&
    timing.earlyCheckMs > 0 &&
    polls < MAX_EARLY_POLLS &&
    clock.now() + timing.earlyPollIntervalMs <= earlyEnd
  ) {
    polls += 1;
    await clock.sleep(timing.earlyPollIntervalMs);
    const untilEarlyEnd = earlyEnd - clock.now();
    if (untilEarlyEnd < 1) break;
    const viewed = await readInteraction({
      interactionId: primary.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      timeoutMs: Math.min(requestBudget(deadlineAt, clock.now()), untilEarlyEnd),
    });
    // A GET that lands after the window must not eat the fallback reserve.
    if (clock.now() > earlyEnd) break;
    if (!viewed.ok && viewed.code !== 'result_gone') break;
    if (viewed.ok && viewed.kind === 'in_progress') continue;
    if (viewed.ok && viewed.kind === 'completed') break;
    const primaryFail: CreateCode =
      viewed.ok && viewed.kind === 'failed' && viewed.quota ? 'quota_exhausted' : 'gemini_error';
    return abandonPrimary({
      token: input.token,
      images: input.images,
      apiKey: input.apiKey,
      interactionId: primary.interactionId,
      primaryFail,
      fallbackModel,
      fetchImpl: input.fetchImpl,
      deadlineAt,
      clock,
      contentKey,
      fallbackMinRemainingMs: timing.fallbackMinRemainingMs,
    });
  }

  const issuedAtMs = clock.now();
  const handle = issueImageHandle({
    token: input.token,
    interactionId: primary.interactionId,
    role: 'primary',
    modelId: input.primaryModel,
    imageCount: input.images.length,
    apiKey: input.apiKey,
    issuedAtMs,
  });
  if (!handle) {
    const deleted = await deleteIfTime({
      interactionId: primary.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      deadlineAt,
      nowMs: clock.now(),
    });
    return failedStart('gemini_error', { deleted });
  }
  rememberStart(contentKey, handle, clock.now());
  return { ok: true, handle, model: 'primary', fallbackStarted: false, earlyFallback: false, deleted: false };
}

/**
 * The primary interaction is already dead (failed, or 404 right after create).
 * Best-effort delete, then one fallback create when time remains. Never mints
 * a handle for the dead primary. The early claim is kept only when a fallback
 * interaction id was created.
 */
async function abandonPrimary(input: {
  token: string;
  images: readonly ValidatedImage[];
  apiKey: string;
  interactionId: string;
  primaryFail: CreateCode;
  fallbackModel: string | null;
  fetchImpl: FetchLike;
  deadlineAt: number;
  clock: ImageClock;
  contentKey: string;
  fallbackMinRemainingMs: number;
}): Promise<ImageStartOutcome> {
  const deleted = await deleteIfTime({
    interactionId: input.interactionId,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    deadlineAt: input.deadlineAt,
    nowMs: input.clock.now(),
  });
  const remain = () => input.deadlineAt - input.clock.now();
  if (!input.fallbackModel || remain() < input.fallbackMinRemainingMs) {
    return failedStart(publicCode(input.primaryFail), { deleted });
  }
  const claimKey = `early:${input.interactionId}`;
  if (!claimFallback(claimKey, input.clock.now())) {
    return failedStart(publicCode(input.primaryFail), { deleted });
  }
  if (!hasCallTime(input.deadlineAt, input.clock.now())) {
    releaseFallback(claimKey, input.clock.now());
    return failedStart(publicCode(input.primaryFail), { deleted });
  }
  const created = await createInteraction({
    model: input.fallbackModel,
    images: input.images,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    timeoutMs: requestBudget(input.deadlineAt, input.clock.now()),
  });
  if (!created.ok) {
    releaseFallback(claimKey, input.clock.now());
    return failedStart(combineFails(input.primaryFail, created.code), {
      fallbackStarted: true,
      earlyFallback: true,
      deleted,
    });
  }
  const issuedAtMs = input.clock.now();
  const handle = issueImageHandle({
    token: input.token,
    interactionId: created.interactionId,
    role: 'fallback',
    modelId: input.fallbackModel,
    imageCount: input.images.length,
    apiKey: input.apiKey,
    issuedAtMs,
  });
  if (!handle) {
    await deleteIfTime({
      interactionId: created.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      deadlineAt: input.deadlineAt,
      nowMs: input.clock.now(),
    });
    releaseFallback(claimKey, input.clock.now());
    return failedStart('gemini_error', { fallbackStarted: true, earlyFallback: true, deleted });
  }
  rememberStart(input.contentKey, handle, input.clock.now());
  return { ok: true, handle, model: 'fallback', fallbackStarted: true, earlyFallback: true, deleted };
}

async function runFallbackOf(input: {
  token: string;
  images: readonly ValidatedImage[];
  fallbackOf: string;
  apiKey: string;
  fallbackModel: string | null;
  fetchImpl: FetchLike;
  nowMs: number;
  contentKey: string;
  deadlineAt: number;
  clock: ImageClock;
}): Promise<ImageStartOutcome> {
  const verified = verifyImageHandle(input.fallbackOf, input.token, input.apiKey, input.nowMs);
  if (!verified.ok || verified.role !== 'primary') return failedStart('invalid_handle');
  if (!input.fallbackModel) return failedStart('no_fallback');
  if (!hasCallTime(input.deadlineAt, input.clock.now())) return failedStart('timeout');
  if (!claimFallback(input.fallbackOf, input.clock.now())) return failedStart('fallback_used');
  const created = await createInteraction({
    model: input.fallbackModel,
    images: input.images,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    timeoutMs: requestBudget(input.deadlineAt, input.clock.now()),
  });
  if (!created.ok) {
    releaseFallback(input.fallbackOf, input.clock.now());
    return failedStart(publicCode(created.code));
  }
  const issuedAtMs = input.clock.now();
  const handle = issueImageHandle({
    token: input.token,
    interactionId: created.interactionId,
    role: 'fallback',
    modelId: input.fallbackModel,
    imageCount: input.images.length,
    apiKey: input.apiKey,
    issuedAtMs,
  });
  if (!handle) {
    const deleted = await deleteIfTime({
      interactionId: created.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      deadlineAt: input.deadlineAt,
      nowMs: input.clock.now(),
    });
    releaseFallback(input.fallbackOf, input.clock.now());
    return failedStart('gemini_error', { deleted });
  }
  rememberStart(input.contentKey, handle, input.clock.now());
  const deleted = await deleteIfTime({
    interactionId: verified.interactionId,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    deadlineAt: input.deadlineAt,
    nowMs: input.clock.now(),
  });
  if (deleted) forgetHandle(input.fallbackOf, input.clock.now());
  return { ok: true, handle, model: 'fallback', fallbackStarted: true, earlyFallback: false, deleted };
}

function fallbackAvailableFor(input: {
  role: ImageModelRole;
  issuedAtMs: number;
  nowMs: number;
  primaryModel: string;
  fallbackModel: string;
  afterMs: number;
  failed: boolean;
}): boolean {
  if (input.role !== 'primary') return false;
  if (!distinctImageFallback(input.primaryModel, input.fallbackModel)) return false;
  if (input.failed) return true;
  return input.nowMs - input.issuedAtMs >= input.afterMs;
}

/** DELETE after the client body has been written. Uses the leftover status deadline. */
export async function finalizeImageStatusDelete(input: {
  interactionId: string;
  fetchImpl: FetchLike;
  apiKey: string;
  invocationStartedAtMs: number;
  statusDeadlineMs?: number;
  clock?: ImageClock;
  handle?: string;
}): Promise<boolean> {
  const clock = input.clock ?? activeClock();
  const deadlineAt = input.invocationStartedAtMs + (input.statusDeadlineMs ?? IMAGE_STATUS_DEADLINE_MS);
  const remaining = deadlineAt - clock.now();
  if (remaining < IMAGE_MIN_CALL_MS) return false;
  try {
    const deleted = await deleteInteraction({
      interactionId: input.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      timeoutMs: Math.min(IMAGE_STATUS_DELETE_MAX_MS, remaining),
    });
    if (deleted && input.handle) forgetHandle(input.handle, clock.now());
    return deleted;
  } catch {
    return false;
  }
}

/** GET timeout keeps a delete reserve. Null when the deadline cannot hold a call. */
function statusGetTimeout(remainingMs: number): number | null {
  if (remainingMs < IMAGE_MIN_CALL_MS) return null;
  const afterReserve = remainingMs - IMAGE_STATUS_DELETE_RESERVE_MS;
  const timeout = Math.min(IMAGE_STATUS_GET_MAX_MS, Math.max(IMAGE_MIN_CALL_MS, afterReserve));
  return Math.min(timeout, remainingMs);
}

export async function pollImage(input: {
  interactionId: string;
  role: ImageModelRole;
  modelId: string;
  imageCount: number;
  issuedAtMs: number;
  fetchImpl: FetchLike;
  apiKey: string;
  nowMs: number;
  primaryModel: string;
  fallbackModel: string;
  fallbackAfterMs?: number;
  /** Start of the status invocation. The GET+DELETE budget is measured from here. */
  invocationStartedAtMs?: number;
  statusDeadlineMs?: number;
  clock?: ImageClock;
  /** When set, a successful terminal DELETE forgets the idempotency entry for this handle. */
  handle?: string;
  /** When true, return the terminal body without DELETE so the HTTP handler can write first. */
  skipDelete?: boolean;
}): Promise<ImagePollOutcome> {
  const clock = input.clock ?? activeClock();
  const afterMs = input.fallbackAfterMs ?? IMAGE_FALLBACK_AFTER_MS;
  const deadlineAt = (input.invocationStartedAtMs ?? clock.now()) + (input.statusDeadlineMs ?? IMAGE_STATUS_DEADLINE_MS);
  const getTimeout = statusGetTimeout(deadlineAt - clock.now());
  if (getTimeout == null) return { ok: false, code: 'timeout', deleted: false };
  const viewed = await readInteraction({
    interactionId: input.interactionId,
    fetchImpl: input.fetchImpl,
    apiKey: input.apiKey,
    timeoutMs: getTimeout,
  });
  if (!viewed.ok) return { ok: false, code: viewed.code, deleted: false };
  const available = (failed: boolean) =>
    fallbackAvailableFor({
      role: input.role,
      issuedAtMs: input.issuedAtMs,
      nowMs: input.nowMs,
      primaryModel: input.primaryModel,
      fallbackModel: input.fallbackModel,
      afterMs,
      failed,
    });

  const deleteForStatus = async (): Promise<boolean> => {
    if (input.skipDelete) return false;
    return finalizeImageStatusDelete({
      interactionId: input.interactionId,
      fetchImpl: input.fetchImpl,
      apiKey: input.apiKey,
      invocationStartedAtMs: input.invocationStartedAtMs ?? clock.now(),
      statusDeadlineMs: input.statusDeadlineMs,
      clock,
      handle: input.handle,
    });
  };

  if (viewed.kind === 'in_progress') {
    return { ok: true, status: 'in_progress', fallbackAvailable: available(false), deleted: false };
  }
  if (viewed.kind === 'failed') {
    const payload = {
      ok: true as const,
      status: 'failed' as const,
      errorCode: viewed.quota ? ('quota_exhausted' as const) : ('gemini_failed' as const),
      fallbackAvailable: available(true),
      deleted: false,
    };
    payload.deleted = await deleteForStatus();
    return payload;
  }
  const source = extractCompletedModelSource(viewed.payload);
  const recipes = source == null ? null : normalizeImageModelSource(source, input.imageCount);
  if (recipes == null) {
    const payload = {
      ok: true as const,
      status: 'failed' as const,
      errorCode: 'gemini_failed' as const,
      fallbackAvailable: available(true),
      deleted: false,
    };
    payload.deleted = await deleteForStatus();
    return payload;
  }
  const completed = {
    ok: true as const,
    status: 'completed' as const,
    recipes,
    model: input.role,
    modelId: input.modelId,
    deleted: false,
  };
  completed.deleted = await deleteForStatus();
  return completed;
}

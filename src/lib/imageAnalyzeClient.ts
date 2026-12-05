import { extractorUrlBase, linkAbort } from './videoAnalyzeClient';
import { IMAGE_SERVER_DISABLED_MESSAGE, imageErrorMessage } from './imageImport/messages';
import type { ImageJpegPayload, ImageRecipeDraft } from './imageImport/types';

/** Start and status must outlast the server's image deadline (25s). */
export const IMAGE_ANALYZE_TIMEOUT_MS = 35_000;

const HANDLE_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ERROR_CODE_PATTERN = /^[a-z0-9_]{1,40}$/;

export type ImageAnalyzeFetchOptions = {
  fetchImpl?: typeof fetch;
  /** Undefined reads EXPO_PUBLIC_EXTRACTOR_URL. Null means not configured. Base, not a full route. */
  endpoint?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ImageStartResult =
  | { ok: true; handle: string; model: 'primary' | 'fallback' }
  | { ok: false; code: string; message: string };

export type ImageStatusResult =
  | { ok: true; status: 'in_progress'; fallbackAvailable: boolean }
  | { ok: true; status: 'completed'; recipes: ImageRecipeDraft[]; model: 'primary' | 'fallback'; modelId: string }
  | { ok: true; status: 'failed'; errorCode: string; fallbackAvailable: boolean }
  | { ok: false; code: string; message: string };

function bad(code: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message: imageErrorMessage(code) };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isAbort(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: string }).name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

function requireToken(token: string | null | undefined): string | { ok: false; code: string; message: string } {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) return bad('not_configured');
  return trimmed;
}

function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function imageIndexOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function pickRecipe(value: unknown): ImageRecipeDraft | null {
  const row = asRecord(value);
  if (!row || typeof row.title !== 'string') return null;
  if (!Array.isArray(row.ingredients) || !Array.isArray(row.steps)) return null;
  const servingsText =
    typeof row.servingsText === 'string' ? emptyToNull(row.servingsText) : row.servingsText == null ? null : null;
  if (row.servingsText != null && typeof row.servingsText !== 'string') return null;
  const servings =
    typeof row.servings === 'number' && Number.isInteger(row.servings) && row.servings > 0 ? row.servings : null;
  const ingredients = [];
  for (const item of row.ingredients) {
    const ing = asRecord(item);
    if (!ing || typeof ing.name !== 'string' || ing.name.trim() === '') continue;
    const amountRaw = ing.amountText;
    if (amountRaw != null && typeof amountRaw !== 'string') continue;
    const groupRaw = ing.group;
    if (groupRaw != null && typeof groupRaw !== 'string') continue;
    const noteRaw = ing.note;
    if (noteRaw != null && typeof noteRaw !== 'string') continue;
    ingredients.push({
      name: ing.name.trim(),
      amountText: typeof amountRaw === 'string' ? emptyToNull(amountRaw) : null,
      group: typeof groupRaw === 'string' ? emptyToNull(groupRaw) : null,
      note: typeof noteRaw === 'string' ? emptyToNull(noteRaw) : null,
      imageIndex: imageIndexOf(ing.imageIndex),
    });
  }
  const steps = [];
  for (const item of row.steps) {
    const step = asRecord(item);
    if (!step || typeof step.text !== 'string' || step.text.trim() === '') continue;
    const headingRaw = step.heading;
    if (headingRaw != null && typeof headingRaw !== 'string') continue;
    steps.push({
      heading: typeof headingRaw === 'string' ? emptyToNull(headingRaw) : null,
      text: step.text.trim(),
      imageIndex: imageIndexOf(step.imageIndex),
    });
  }
  const uncertain: string[] = [];
  if (Array.isArray(row.uncertain)) {
    for (const item of row.uncertain) {
      if (typeof item === 'string' && item.trim()) uncertain.push(item.trim());
    }
  }
  if (row.title.trim() === '' && ingredients.length === 0 && steps.length === 0) return null;
  return {
    title: row.title.trim(),
    servingsText,
    servings,
    ingredients,
    steps,
    uncertain,
  };
}

async function readJsonResponse(
  res: Response,
): Promise<{ ok: true; status: number; json: unknown } | { ok: false; code: string; message: string }> {
  if (res.status === 401) return bad('unauthorized');
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return bad('extractor_bad_response');
  }
  const record = asRecord(json);
  if (!record || typeof record.ok !== 'boolean') return bad('extractor_bad_response');
  return { ok: true, status: res.status, json };
}

function failureFrom(json: unknown): { ok: false; code: string; message: string } | null {
  const record = asRecord(json);
  if (!record || record.ok !== false || typeof record.code !== 'string') return null;
  const code = ERROR_CODE_PATTERN.test(record.code) ? record.code : 'extractor_bad_response';
  if (code === 'not_configured') {
    return { ok: false, code, message: IMAGE_SERVER_DISABLED_MESSAGE };
  }
  return bad(code);
}

async function request(
  url: string,
  token: string,
  method: 'GET' | 'POST',
  body: unknown,
  options: ImageAnalyzeFetchOptions,
): Promise<{ ok: true; status: number; json: unknown } | { ok: false; code: string; message: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? IMAGE_ANALYZE_TIMEOUT_MS);
  const unlink = linkAbort(ctrl, options.signal);
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
    });
    return await readJsonResponse(res);
  } catch (error) {
    if (options.signal?.aborted) return bad('aborted');
    if (ctrl.signal.aborted || isAbort(error)) return bad('timeout');
    return bad('extractor_unreachable');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

export async function requestImageStart(
  input: {
    images: ImageJpegPayload[];
    fallbackOf?: string;
    token: string | null;
  } & ImageAnalyzeFetchOptions,
): Promise<ImageStartResult> {
  const token = requireToken(input.token);
  if (typeof token !== 'string') return token;
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured');
  if (!Array.isArray(input.images) || input.images.length < 1 || input.images.length > 4) {
    return bad('invalid_images');
  }
  const images: ImageJpegPayload[] = [];
  for (const image of input.images) {
    if (!image || image.mimeType !== 'image/jpeg' || typeof image.data !== 'string' || image.data.length === 0) {
      return bad('invalid_images');
    }
    images.push({ mimeType: 'image/jpeg', data: image.data });
  }
  const body: Record<string, unknown> = { geminiConsent: true, images };
  if (typeof input.fallbackOf === 'string' && input.fallbackOf.length > 0) body.fallbackOf = input.fallbackOf;
  const response = await request(`${base}/image-analyze/start`, token, 'POST', body, input);
  if (!response.ok) return response;
  const failed = failureFrom(response.json);
  if (failed) return failed;
  const record = asRecord(response.json);
  if (!record || record.ok !== true) return bad('extractor_bad_response');
  if (typeof record.handle !== 'string' || !HANDLE_PATTERN.test(record.handle)) return bad('extractor_bad_response');
  const model = record.model === 'fallback' ? 'fallback' : record.model === 'primary' ? 'primary' : null;
  if (!model) return bad('extractor_bad_response');
  return { ok: true, handle: record.handle, model };
}

export async function requestImageStatus(
  input: { handle: string; token: string | null } & ImageAnalyzeFetchOptions,
): Promise<ImageStatusResult> {
  const token = requireToken(input.token);
  if (typeof token !== 'string') return token;
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured');
  if (typeof input.handle !== 'string' || !HANDLE_PATTERN.test(input.handle)) return bad('invalid_handle');
  const params = new URLSearchParams({ handle: input.handle });
  const response = await request(`${base}/image-analyze/status?${params.toString()}`, token, 'GET', undefined, input);
  if (!response.ok) return response;
  const failed = failureFrom(response.json);
  if (failed) return failed;
  const record = asRecord(response.json);
  if (!record || record.ok !== true || typeof record.status !== 'string') return bad('extractor_bad_response');
  if (record.status === 'in_progress') {
    return { ok: true, status: 'in_progress', fallbackAvailable: record.fallbackAvailable === true };
  }
  if (record.status === 'failed') {
    const errorCode =
      typeof record.errorCode === 'string' && ERROR_CODE_PATTERN.test(record.errorCode)
        ? record.errorCode
        : 'gemini_failed';
    return {
      ok: true,
      status: 'failed',
      errorCode,
      fallbackAvailable: record.fallbackAvailable === true,
    };
  }
  if (record.status !== 'completed' || !Array.isArray(record.recipes)) return bad('extractor_bad_response');
  const recipes: ImageRecipeDraft[] = [];
  for (const item of record.recipes) {
    const recipe = pickRecipe(item);
    if (recipe) recipes.push(recipe);
  }
  const model = record.model === 'fallback' ? 'fallback' : 'primary';
  const modelId = typeof record.modelId === 'string' && record.modelId.length > 0 && record.modelId.length <= 200
    ? record.modelId
    : '';
  return { ok: true, status: 'completed', recipes, model, modelId };
}

import type { VideoObservation } from '@/src/shared/reconcile/types';
import { VIDEO_ID_PATTERN } from '@/src/shared/youtube/constants';

/** Plan stays shorter. Start and status must outlast the server Gemini timeout (20s). */
export const VIDEO_PLAN_TIMEOUT_MS = 15_000;
export const VIDEO_START_TIMEOUT_MS = 35_000;
export const VIDEO_STATUS_TIMEOUT_MS = 35_000;

export type VideoAnalyzeFetchOptions = {
  fetchImpl?: typeof fetch;
  /** Undefined reads EXPO_PUBLIC_EXTRACTOR_URL. Null means not configured. Base, not a full route. */
  endpoint?: string | null;
  timeoutMs?: number;
  /** Caller cancellation (screen left). Combined with the timeout. */
  signal?: AbortSignal;
};

/** Abort `ctrl` when the caller's signal aborts. Returns an unlink function. */
export function linkAbort(ctrl: AbortController, signal: AbortSignal | undefined): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    ctrl.abort();
    return () => {};
  }
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort);
  return () => signal.removeEventListener('abort', onAbort);
}

export type VideoPlanClip = { start: number; end: number };

export type VideoPlanResult =
  | {
      ok: true;
      videoId: string;
      durationSec: number | null;
      clips: VideoPlanClip[];
      warning?: 'duration_unknown';
    }
  | { ok: false; code: string; message: string };

export type VideoStartResult =
  | { ok: true; handle: string; videoId: string; start: number; end: number }
  | { ok: false; code: string; message: string };

export type VideoStatusResult =
  | { ok: true; status: 'in_progress' | 'cancelled' }
  | { ok: true; status: 'completed'; observations: VideoObservation[] }
  | { ok: true; status: 'failed'; errorCode: string; errorDetail?: string }
  | { ok: false; code: string; message: string };

/** Server error codes are short tokens. A sentence or URL is not a code. */
const ERROR_CODE_PATTERN = /^[a-z0-9_]{1,40}$/;
/** Gemini error.code plus error.status. Free-text messages never match. */
const ERROR_DETAIL_PATTERN = /^(?:[0-9]{1,3}_[A-Z_]{1,40}|[0-9]{1,3}|[A-Z_]{1,40})$/;

const HANDLE_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function bad(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

/** Origin plus path, no trailing slash. Same rule as the extract client. */
export function extractorUrlBase(endpoint: string | null | undefined): string | null {
  const raw = endpoint === undefined ? process.env.EXPO_PUBLIC_EXTRACTOR_URL?.trim() : endpoint;
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const path = url.pathname.replace(/\/$/, '');
    return `${url.origin}${path}`;
  } catch {
    return null;
  }
}

function isAbort(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: string }).name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

function consentFields(youtubeConsent: boolean | undefined, geminiConsent: boolean | undefined): Record<string, true> {
  return {
    ...(youtubeConsent === true ? { youtubeConsent: true as const } : {}),
    ...(geminiConsent === true ? { geminiConsent: true as const } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isClip(value: unknown): value is VideoPlanClip {
  const row = asRecord(value);
  if (!row) return false;
  const start = finiteNumber(row.start);
  const end = finiteNumber(row.end);
  return start != null && end != null && start >= 0 && end > start;
}

function pickObservation(row: Record<string, unknown>): VideoObservation | null {
  if (row.kind !== 'material' && row.kind !== 'step') return null;
  if (row.evidence !== 'audio' && row.evidence !== 'onscreen' && row.evidence !== 'both') return null;
  if (row.provenance !== 'in_process' && row.provenance !== 'summary_card') return null;
  if (!('amountText' in row) || (row.amountText != null && typeof row.amountText !== 'string')) return null;
  if (!('group' in row) || (row.group != null && typeof row.group !== 'string')) return null;
  if (!('absSec' in row) || (row.absSec != null && (typeof row.absSec !== 'number' || !Number.isFinite(row.absSec)))) {
    return null;
  }
  if (typeof row.clipId !== 'string' || row.clipId.length === 0) return null;
  if (row.name != null && typeof row.name !== 'string') return null;
  if (row.text != null && typeof row.text !== 'string') return null;
  if (row.clipStartSec != null && (typeof row.clipStartSec !== 'number' || !Number.isFinite(row.clipStartSec))) return null;
  if (row.clipEndSec != null && (typeof row.clipEndSec !== 'number' || !Number.isFinite(row.clipEndSec))) return null;
  if (row.kind === 'material' && (typeof row.name !== 'string' || row.name.trim() === '')) return null;
  if (row.kind === 'step' && (typeof row.text !== 'string' || row.text.trim() === '')) return null;

  const amountText = row.amountText == null ? null : row.amountText;
  const group = row.group == null ? null : row.group;
  const absSec = row.absSec == null ? null : row.absSec;
  if (typeof amountText !== 'string' && amountText !== null) return null;
  if (typeof group !== 'string' && group !== null) return null;
  if (typeof absSec !== 'number' && absSec !== null) return null;
  const observation: VideoObservation = {
    kind: row.kind,
    amountText,
    group,
    absSec,
    evidence: row.evidence,
    clipId: row.clipId,
    provenance: row.provenance,
  };
  if (typeof row.name === 'string') observation.name = row.name;
  if (typeof row.text === 'string') observation.text = row.text;
  if (typeof row.clipStartSec === 'number') observation.clipStartSec = row.clipStartSec;
  if (typeof row.clipEndSec === 'number') observation.clipEndSec = row.clipEndSec;
  return observation;
}

async function postJson(
  url: string,
  token: string,
  body: unknown,
  options: VideoAnalyzeFetchOptions,
): Promise<{ ok: true; status: number; json: unknown } | { ok: false; code: string; message: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? VIDEO_PLAN_TIMEOUT_MS);
  const unlink = linkAbort(ctrl, options.signal);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return await readJsonResponse(res);
  } catch (error) {
    if (options.signal?.aborted) return bad('aborted', '中止しました');
    if (ctrl.signal.aborted || isAbort(error)) return bad('timeout', '取得がタイムアウトしました');
    return bad('extractor_unreachable', '取り込みサーバーに接続できませんでした');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

async function readJsonResponse(
  res: Response,
): Promise<{ ok: true; status: number; json: unknown } | { ok: false; code: string; message: string }> {
  if (res.status === 401) return bad('unauthorized', '取り込みサーバーがトークンを拒否しました');
  if (res.status === 503) return bad('not_configured', '取り込みサーバーが設定されていません');
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  const record = asRecord(json);
  if (!record || typeof record.ok !== 'boolean') return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  return { ok: true, status: res.status, json };
}

function failureFrom(json: unknown): { ok: false; code: string; message: string } | null {
  const record = asRecord(json);
  if (!record || record.ok !== false || typeof record.code !== 'string') return null;
  return {
    ok: false,
    code: record.code,
    message: typeof record.message === 'string' ? record.message : '取得に失敗しました',
  };
}

function requireToken(token: string | null | undefined): string | { ok: false; code: string; message: string } {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) return bad('not_configured', 'この端末の取り込みトークンが未入力です');
  return trimmed;
}

export async function requestVideoPlan(
  input: {
    url: string;
    youtubeConsent?: boolean;
    geminiConsent?: boolean;
    durationSec?: number;
    token: string | null;
  } & VideoAnalyzeFetchOptions,
): Promise<VideoPlanResult> {
  const token = requireToken(input.token);
  if (typeof token !== 'string') return token;
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured', '取り込みサーバーが未設定です');

  const body: Record<string, unknown> = { url: input.url, ...consentFields(input.youtubeConsent, input.geminiConsent) };
  if (typeof input.durationSec === 'number' && Number.isFinite(input.durationSec)) {
    body.durationSec = input.durationSec;
  }
  const response = await postJson(`${base}/video-analyze/plan`, token, body, input);
  if (!response.ok) return response;
  const failed = failureFrom(response.json);
  if (failed) return failed;
  const record = asRecord(response.json);
  if (!record || record.ok !== true) return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  if (typeof record.videoId !== 'string' || !VIDEO_ID_PATTERN.test(record.videoId)) {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  if (record.durationSec != null && finiteNumber(record.durationSec) == null) {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  if (!Array.isArray(record.clips) || record.clips.length === 0 || !record.clips.every(isClip)) {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  const warning = record.warning === 'duration_unknown' ? 'duration_unknown' : undefined;
  if (record.warning != null && warning == null) return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  return {
    ok: true,
    videoId: record.videoId,
    durationSec: record.durationSec == null ? null : (record.durationSec as number),
    clips: record.clips.map((clip) => ({ start: (clip as VideoPlanClip).start, end: (clip as VideoPlanClip).end })),
    ...(warning ? { warning } : {}),
  };
}

export async function requestVideoStart(
  input: {
    videoId: string;
    start: number;
    end: number;
    youtubeConsent?: boolean;
    geminiConsent?: boolean;
    token: string | null;
  } & VideoAnalyzeFetchOptions,
): Promise<VideoStartResult> {
  const token = requireToken(input.token);
  if (typeof token !== 'string') return token;
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured', '取り込みサーバーが未設定です');

  const response = await postJson(
    `${base}/video-analyze/start`,
    token,
    {
      videoId: input.videoId,
      start: input.start,
      end: input.end,
      ...consentFields(input.youtubeConsent, input.geminiConsent),
    },
    { ...input, timeoutMs: input.timeoutMs ?? VIDEO_START_TIMEOUT_MS },
  );
  if (!response.ok) return response;
  const failed = failureFrom(response.json);
  if (failed) return failed;
  const record = asRecord(response.json);
  if (!record || record.ok !== true) return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  if (typeof record.handle !== 'string' || !HANDLE_PATTERN.test(record.handle)) {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  if (typeof record.videoId !== 'string' || !VIDEO_ID_PATTERN.test(record.videoId)) {
    return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  }
  const start = finiteNumber(record.start);
  const end = finiteNumber(record.end);
  if (start == null || end == null) return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
  return { ok: true, handle: record.handle, videoId: record.videoId, start, end };
}

export async function requestVideoStatus(
  input: {
    handle: string;
    start?: number;
    end?: number;
    token: string | null;
  } & VideoAnalyzeFetchOptions,
): Promise<VideoStatusResult> {
  const token = requireToken(input.token);
  if (typeof token !== 'string') return token;
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured', '取り込みサーバーが未設定です');

  const params = new URLSearchParams({ handle: input.handle });
  if (typeof input.start === 'number' && Number.isFinite(input.start)) params.set('start', String(input.start));
  if (typeof input.end === 'number' && Number.isFinite(input.end)) params.set('end', String(input.end));
  const fetchImpl = input.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), input.timeoutMs ?? VIDEO_STATUS_TIMEOUT_MS);
  const unlink = linkAbort(ctrl, input.signal);
  try {
    const res = await fetchImpl(`${base}/video-analyze/status?${params.toString()}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      signal: ctrl.signal,
    });
    const response = await readJsonResponse(res);
    if (!response.ok) return response;
    const failed = failureFrom(response.json);
    if (failed) return failed;
    const record = asRecord(response.json);
    if (!record || record.ok !== true || typeof record.status !== 'string') {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    if (record.status === 'in_progress' || record.status === 'cancelled') {
      return { ok: true, status: record.status };
    }
    if (record.status === 'failed') {
      const errorCode =
        typeof record.errorCode === 'string' && ERROR_CODE_PATTERN.test(record.errorCode)
          ? record.errorCode
          : typeof record.errorCode === 'string'
            ? 'unknown'
            : 'gemini_failed';
      const errorDetail =
        typeof record.errorDetail === 'string' && ERROR_DETAIL_PATTERN.test(record.errorDetail)
          ? record.errorDetail
          : undefined;
      return errorDetail
        ? { ok: true, status: 'failed', errorCode, errorDetail }
        : { ok: true, status: 'failed', errorCode };
    }
    if (record.status !== 'completed' || !Array.isArray(record.observations)) {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    const observations: VideoObservation[] = [];
    for (const item of record.observations) {
      const row = asRecord(item);
      if (!row) continue;
      const observation = pickObservation(row);
      if (observation) observations.push(observation);
    }
    return { ok: true, status: 'completed', observations };
  } catch (error) {
    if (input.signal?.aborted) return bad('aborted', '中止しました');
    if (ctrl.signal.aborted || isAbort(error)) return bad('timeout', '取得がタイムアウトしました');
    return bad('extractor_unreachable', '取り込みサーバーに接続できませんでした');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

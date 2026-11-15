import type { ExtractedDraft, ExtractResult } from '@/src/shared/extract/types';
import { assessUrl } from '@/src/shared/net/ssrf';
import { isValidYoutubeProvenance } from '@/src/shared/youtube/provenance';
import { VIDEO_ID_PATTERN } from '@/src/shared/youtube/constants';

import { linkAbort } from './videoAnalyzeClient';

const TIMEOUT_MS = 15000;

export type ExtractionRequestOptions = {
  /** Injected in tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Undefined reads EXPO_PUBLIC_EXTRACTOR_URL. Null means not configured. */
  endpoint?: string | null;
  /** Per-device token entered by the user. Never bundled. Empty skips the network. */
  token?: string | null;
  timeoutMs?: number;
  /** Caller cancellation (screen left). Combined with the timeout. */
  signal?: AbortSignal;
  /** Sent only when true. The server ignores every other value. */
  youtubeConsent?: boolean;
};

function bad(code: string, message: string): ExtractResult {
  return { ok: false, code, message };
}

function extractorEndpoint(): string | null {
  const raw = process.env.EXPO_PUBLIC_EXTRACTOR_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const path = url.pathname.replace(/\/$/, '');
    return `${url.origin}${path}/extract`;
  } catch {
    return null;
  }
}

function isAbort(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: string }).name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

function isDraft(value: unknown): value is ExtractedDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as ExtractedDraft;
  if (typeof draft.title !== 'string' || typeof draft.sourceUrl !== 'string') return false;
  if (!Array.isArray(draft.ingredients) || !Array.isArray(draft.steps)) return false;
  if (draft.servings != null && typeof draft.servings !== 'number') return false;
  if (draft.provenance == null) return true;
  return isValidYoutubeProvenance(draft.provenance);
}

function canonicalVideoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(value);
  if (!match || !VIDEO_ID_PATTERN.test(match[1] ?? '')) return undefined;
  return value;
}

/**
 * Ask the extractor. The YouTube API key is never sent from here.
 * A private or local URL is refused before any request.
 * With no endpoint or no per-device token, nothing is sent.
 */
export async function requestExtraction(
  pageUrl: string,
  options: ExtractionRequestOptions = {},
): Promise<ExtractResult> {
  const assessed = assessUrl(pageUrl);
  if (!assessed.ok) {
    return { ok: false, code: assessed.code, message: assessed.message };
  }

  const endpoint = options.endpoint === undefined ? extractorEndpoint() : options.endpoint;
  if (!endpoint) {
    return bad('extractor_not_configured', '取り込みサーバーが未設定です');
  }
  const token = options.token?.trim() ?? '';
  if (!token) {
    return bad('not_configured', 'この端末の取り込みトークンが未入力です');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? TIMEOUT_MS);
  const unlink = linkAbort(ctrl, options.signal);
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(
        options.youtubeConsent === true ? { url: pageUrl, youtubeConsent: true } : { url: pageUrl },
      ),
      signal: ctrl.signal,
    });
    if (res.status === 401) {
      return bad('unauthorized', '取り込みサーバーがトークンを拒否しました');
    }
    if (res.status === 503) {
      return bad('not_configured', '取り込みサーバーが設定されていません');
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    if (!json || typeof json !== 'object' || typeof (json as { ok?: unknown }).ok !== 'boolean') {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    const parsed = json as ExtractResult;
    if (parsed.ok) {
      if (!Array.isArray(parsed.drafts) || parsed.drafts.length === 0 || !parsed.drafts.every(isDraft)) {
        return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
      }
      return parsed;
    }
    if (typeof parsed.code !== 'string') {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    const videoUrl = canonicalVideoUrl((parsed as { videoUrl?: unknown }).videoUrl);
    if (parsed.code === 'redirected_to_youtube' && !videoUrl) {
      return bad('extractor_bad_response', '取り込み結果を解釈できませんでした');
    }
    return {
      ok: false,
      code: parsed.code,
      message: typeof parsed.message === 'string' ? parsed.message : '取得に失敗しました',
      ...(videoUrl ? { videoUrl } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted) return bad('aborted', '中止しました');
    if (ctrl.signal.aborted || isAbort(error)) {
      return bad('timeout', '取得がタイムアウトしました');
    }
    return bad('extractor_unreachable', '取り込みサーバーに接続できませんでした');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

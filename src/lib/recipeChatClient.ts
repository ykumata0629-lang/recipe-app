import {
  parseChatRecipe,
  trimChatHistory,
  type ChatMessage,
  type ChatRecipe,
} from '@/src/shared/chat/recipeChat';

import { extractorUrlBase, linkAbort } from './videoAnalyzeClient';

/** Above the server's 25 s Gemini deadline so its own error reply arrives first. */
export const RECIPE_CHAT_TIMEOUT_MS = 35_000;

export type RecipeChatResult =
  | { ok: true; reply: string; proposal: ChatRecipe | null }
  | { ok: false; code: string; message: string };

const MESSAGES: Record<string, string> = {
  extractor_not_configured: '取り込みサーバーが未設定です',
  not_configured: 'この端末の取り込みトークンが未入力か、サーバーが設定されていません',
  unauthorized: '取り込みサーバーがトークンを拒否しました',
  rate_limited: '短い時間に送りすぎました。少し待ってから送ってください',
  quota_exhausted: 'AIの利用枠に達しました。時間をおいて試してください',
  gemini_not_configured: 'サーバーでAIが設定されていません',
  timeout: 'AIの応答が時間内に返りませんでした',
  invalid_recipe: 'このレシピは大きすぎてAIに送れません',
  invalid_messages: '会話が長すぎます。新しく始めてください',
  consent_required: 'AIの利用に同意が必要です',
  network: '通信できませんでした',
  bad_response: 'AIの応答を解釈できませんでした',
};

function bad(code: string): RecipeChatResult {
  return { ok: false, code, message: MESSAGES[code] ?? 'AIの応答を取得できませんでした' };
}

function isAbort(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: string }).name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

/**
 * One chat turn. The recipe and the whole (trimmed) history go every time;
 * the server stores nothing. Sends geminiConsent only when the caller says so.
 */
export async function requestRecipeChat(input: {
  recipe: ChatRecipe;
  messages: readonly ChatMessage[];
  geminiConsent: boolean;
  token: string | null;
  endpoint?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<RecipeChatResult> {
  if (!input.geminiConsent) return bad('consent_required');
  const token = input.token?.trim() ?? '';
  if (!token) return bad('not_configured');
  const base = extractorUrlBase(input.endpoint);
  if (!base) return bad('extractor_not_configured');
  const messages = trimChatHistory(input.messages);
  if (messages.length === 0) return bad('invalid_messages');

  const fetchImpl = input.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), input.timeoutMs ?? RECIPE_CHAT_TIMEOUT_MS);
  const unlink = linkAbort(ctrl, input.signal);
  try {
    const res = await fetchImpl(`${base}/recipe-chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ geminiConsent: true, recipe: input.recipe, messages }),
      signal: ctrl.signal,
    });
    let json: unknown;
    try {
      json = JSON.parse(await res.text()) as unknown;
    } catch {
      return bad(res.status === 401 ? 'unauthorized' : res.status === 503 ? 'not_configured' : 'bad_response');
    }
    const record = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
    if (!record) return bad('bad_response');
    if (record.ok === false) return bad(typeof record.code === 'string' ? record.code : 'bad_response');
    if (record.ok !== true || typeof record.reply !== 'string' || !record.reply.trim()) return bad('bad_response');
    const proposal = record.proposal == null ? null : parseChatRecipe(record.proposal);
    if (record.proposal != null && !proposal) return bad('bad_response');
    return { ok: true, reply: record.reply.trim(), proposal };
  } catch (error) {
    if (input.signal?.aborted) return { ok: false, code: 'aborted', message: '' };
    return bad(isAbort(error) ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

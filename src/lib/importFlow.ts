import type { ExtractedDraft, ExtractResult } from '@/src/shared/extract/types';
import { assessUrl } from '@/src/shared/net/ssrf';
import type { ConsentAction, YoutubeConsentChoice } from '@/src/shared/youtube/consent';
import { shouldAskYoutubeConsent } from '@/src/shared/youtube/consent';
import { classifyYoutubeUrl } from '@/src/shared/youtube/videoId';

export type StoredConsent = YoutubeConsentChoice | null;

export type ExtractionCaller = (
  pageUrl: string,
  options: { token: string | null; youtubeConsent?: true },
) => Promise<ExtractResult>;

export type ImportOutcome =
  | { type: 'alert'; title: string; message: string }
  | { type: 'needs-consent'; url: string }
  | { type: 'url-only'; url: string; notice: string }
  | { type: 'choose'; drafts: ExtractedDraft[]; notice: string }
  | { type: 'draft'; drafts: ExtractedDraft[]; sourceUrl: string; notice: string };

export type ConsentModalOutcome =
  | { type: 'retry'; url: string; decision: 'granted' }
  | { type: 'url-only'; url: string; notice: string }
  | { type: 'none' };

const DECLINE_NOTICE =
  'YouTubeデータの取得に同意していないため、URLのみを入力しました。次の取り込みではもう一度確認します。';

function noticeFor(code: string, message: string): string {
  if (code === 'not_configured' || code === 'extractor_not_configured') {
    return '取り込みサーバーが未設定か、この端末のトークンが無いため、URLのみを入力しました。';
  }
  if (code === 'unauthorized') {
    return '認証に失敗したため、URLのみを入力しました。トークンを確認してください。';
  }
  if (code === 'timeout') {
    return '取得がタイムアウトしたため、URLのみを入力しました。';
  }
  if (code === 'extractor_unreachable') {
    return 'サーバーに接続できないため、URLのみを入力しました。';
  }
  if (code === 'extractor_bad_response') {
    return '応答を解釈できないため、URLのみを入力しました。';
  }
  if (code === 'youtube_not_configured') {
    return 'YouTube APIキーが未設定のため、URLのみを入力しました。キーの設定は別作業です。';
  }
  return `${message} URLのみを入力しました。`;
}

/**
 * Decide the next import step.
 * `decision` is an answer just given for this URL. `storedConsent` is what was saved.
 * youtubeConsent is attached only when that answer is an active grant.
 * A redirect to YouTube asks again unless a grant is already stored, then issues a new request.
 */
export async function decideImportAttempt(
  args: {
    rawUrl: string;
    decision?: StoredConsent;
    storedConsent: StoredConsent;
    token: string | null;
    extract: ExtractionCaller;
  },
  depth = 0,
): Promise<ImportOutcome> {
  const trimmed = args.rawUrl.trim();
  if (!trimmed) {
    return { type: 'alert', title: '入力エラー', message: 'URLを入力してください' };
  }
  const assessed = assessUrl(trimmed);
  if (!assessed.ok) {
    return {
      type: 'url-only',
      url: trimmed,
      notice: 'このURLは非公開・ローカル、または不正な形式です。サーバーには送りません。',
    };
  }

  const kind = classifyYoutubeUrl(trimmed);
  let sendConsent = false;
  if (kind.kind === 'video') {
    const choice = args.decision ?? args.storedConsent;
    if (shouldAskYoutubeConsent(choice)) {
      return { type: 'needs-consent', url: trimmed };
    }
    sendConsent = true;
  } else if (kind.kind === 'unsupported') {
    return {
      type: 'url-only',
      url: trimmed,
      notice: 'このYouTube URLからは動画IDを確定できないため、URLのみを入力しました。',
    };
  }

  const result = await args.extract(trimmed, {
    token: args.token,
    ...(sendConsent ? { youtubeConsent: true as const } : {}),
  });

  if (!result.ok && result.code === 'redirected_to_youtube' && result.videoUrl) {
    const follow = classifyYoutubeUrl(result.videoUrl);
    if (follow.kind === 'video' && depth < 2) {
      if (!shouldAskYoutubeConsent(args.storedConsent)) {
        return decideImportAttempt(
          { ...args, rawUrl: result.videoUrl, decision: 'granted' },
          depth + 1,
        );
      }
      return { type: 'needs-consent', url: result.videoUrl };
    }
  }
  if (!result.ok && result.code === 'youtube_consent_required') {
    return { type: 'needs-consent', url: trimmed };
  }
  if (!result.ok) {
    return { type: 'url-only', url: trimmed, notice: noticeFor(result.code, result.message) };
  }
  if (result.drafts.length > 1) {
    return {
      type: 'choose',
      drafts: result.drafts,
      notice: '複数のレシピが見つかりました。1つ選んでください。内容はまとめません。',
    };
  }
  const draft = result.drafts[0];
  if (!draft) {
    return {
      type: 'url-only',
      url: trimmed,
      notice: 'ページからレシピを特定できませんでした。URLのみを入力しました。',
    };
  }
  return {
    type: 'draft',
    drafts: [draft],
    sourceUrl: draft.sourceUrl || trimmed,
    notice: draft.provenance
      ? 'YouTubeから取得しました。内容を確認して保存してください。保存するまでレシピは更新されません。'
      : 'ページから下書きを作りました。内容を確認して保存してください。',
  };
}

/** Grant retries with consent. Decline keeps a URL-only draft. Dismiss records nothing. */
export function outcomeOfConsentAction(
  action: ConsentAction,
  pendingUrl: string | null,
): ConsentModalOutcome {
  if (action === 'dismiss' || !pendingUrl) return { type: 'none' };
  if (action === 'decline') {
    return { type: 'url-only', url: pendingUrl, notice: DECLINE_NOTICE };
  }
  return { type: 'retry', url: pendingUrl, decision: 'granted' };
}

/** Daily photo cap is separate from the video cap. Do not reuse the video sentence. */
export const PHOTO_DAILY_LIMIT_MESSAGE =
  '写真の解析は1日の上限に達しました（動画の解析とは別枠です）。明日また試してください';

export const IMAGE_RESULT_GONE_MESSAGE =
  '解析結果の受け取りに失敗しました。もう一度写真を選んでください';

export const IMAGE_NO_RECIPE_MESSAGE = 'レシピが見つかりませんでした';

export const IMAGE_PHOTOS_AGAIN_MESSAGE =
  '写真が残っていないため、失敗した解析の代わりを始められません。もう一度写真を選んでください';

export const IMAGE_CONSENT_DECLINED_MESSAGE = '写真の解析に同意していないため、送りません';

export const IMAGE_OVER_BUDGET_MESSAGE = '写真がまだ大きいため送れません。ページを減らしてください';

export const IMAGE_TOO_MANY_MESSAGE = '4枚を超えた分は使いません。先頭の4枚を選びました。';

/** Extractor disabled (HTTP 503 `not_configured`). Not the missing-token sentence. */
export const IMAGE_SERVER_DISABLED_MESSAGE = '取り込みサーバーが設定されていません';

export const IMAGE_UNOPENED_RESULT_MESSAGE =
  '未確認の解析結果があります。開くか、破棄してからもう一度写真を選んでください';

/**
 * Fixed Japanese only. Unknown codes become a generic photo failure.
 * The code itself is never shown: it might not be a short token.
 */
export function imageErrorMessage(code: string | undefined): string {
  switch (code) {
    case 'rate_limited':
    case 'quota_exhausted':
      return PHOTO_DAILY_LIMIT_MESSAGE;
    case 'invalid_images':
      return '画像の形式が不正です';
    case 'request_too_large':
      return '画像が大きすぎます。ページを減らしてください';
    case 'timeout':
    case 'request_timeout':
      return '写真の解析がタイムアウトしました';
    case 'gemini_error':
    case 'gemini_failed':
      return '写真の解析に失敗しました';
    case 'result_gone':
      return IMAGE_RESULT_GONE_MESSAGE;
    case 'expired_handle':
      return '解析の再開期限が切れています。もう一度写真を選んでください';
    case 'invalid_handle':
      return IMAGE_RESULT_GONE_MESSAGE;
    case 'consent_required':
      return '写真の解析には、このリクエストでの同意が必要です';
    case 'consent_declined':
      return IMAGE_CONSENT_DECLINED_MESSAGE;
    case 'network':
    case 'extractor_unreachable':
      return '取り込みサーバーに接続できませんでした';
    case 'unauthorized':
      return '取り込みサーバーがトークンを拒否しました';
    case 'not_configured':
      return 'この端末の取り込みトークンが未入力です';
    case 'extractor_not_configured':
      return '取り込みサーバーが未設定です';
    case 'gemini_not_configured':
      return '写真の解析が未設定です';
    case 'no_recipe':
      return IMAGE_NO_RECIPE_MESSAGE;
    case 'over_budget':
      return IMAGE_OVER_BUDGET_MESSAGE;
    case 'photos_required':
      return IMAGE_PHOTOS_AGAIN_MESSAGE;
    case 'aborted':
      return '中止しました';
    case 'extractor_bad_response':
      return '取り込み結果を解釈できませんでした';
    default:
      return '写真の解析に失敗しました';
  }
}

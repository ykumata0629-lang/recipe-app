/** Image routes reuse the video error codes. These three strings say 写真, not 動画. */
const IMAGE_MESSAGES: Record<string, string> = {
  consent_required: '写真の解析には、このリクエストでの同意が必要です',
  quota_exhausted: '写真の解析の利用枠に達しました',
  gemini_error: '写真の解析に失敗しました',
};

const MESSAGES: Record<string, string> = {
  youtube_not_configured: 'YouTube APIキーが設定されていません',
  youtube_not_found: '動画が見つかりませんでした',
  youtube_api_error: 'YouTube APIの取得に失敗しました',
  youtube_unsupported: 'このYouTube URLは動画として扱えません',
  youtube_consent_required: 'YouTubeデータの取得には、このリクエストでの同意が必要です',
  redirected_to_youtube: 'ページがYouTubeの動画へ転送されました。同意があるときだけ取得します',
  invalid_url: 'URLの形式が正しくありません',
  ssrf_blocked: 'このURLは安全上の理由で取得できません',
  fetch_failed: 'ページを取得できませんでした',
  too_large: 'ページが大きすぎます',
  unsupported_type: '対応していないページ形式です',
  timeout: '取得がタイムアウトしました',
  no_recipe: 'ページからレシピを特定できませんでした',
  rate_limited: 'リクエストが多すぎます。しばらくしてから再度お試しください',
  invalid_json: 'リクエストの形式が正しくありません',
  not_configured: '取り込みサーバーが設定されていません',
  unauthorized: '認証に失敗しました',
  method_not_allowed: 'このメソッドは使えません',
  unsupported_media_type: 'Content-Type は application/json のみです',
  request_too_large: 'リクエストが大きすぎます',
  request_timeout: 'リクエストの受信がタイムアウトしました',
  not_found: 'このパスは存在しません',
  gemini_not_configured: '動画解析が未設定です',
  consent_required: '動画解析には、このリクエストでの同意が必要です',
  invalid_duration: '動画の長さが不正です',
  invalid_clip: '解析区間が不正です',
  invalid_interaction: '解析IDが不正です',
  invalid_handle: '解析の再開情報が不正です',
  expired_handle: '解析の再開期限が切れています',
  quota_exhausted: '動画解析の利用枠に達しました',
  gemini_error: '動画解析に失敗しました',
  invalid_recipe: 'レシピの内容が不正か、大きすぎます',
  invalid_messages: '会話の内容が不正か、長すぎます',
  invalid_images: '画像の形式が不正です',
  fallback_used: 'この解析の代替はすでに開始しています',
  no_fallback: '代替のモデルがありません',
  result_gone: '解析結果は削除済みです',
};

/** Static messages only — never interpolate URLs, response bodies, tokens, or the API key. */
export function failure<C extends string>(
  code: C,
  messageOverrides?: Readonly<Record<string, string>>,
): { ok: false; code: C; message: string } {
  return {
    ok: false,
    code,
    message: messageOverrides?.[code] ?? MESSAGES[code] ?? '取得に失敗しました',
  };
}

/** Same `error` code as video. The message is the photo wording for the three shared failures. */
export function imageFailure<C extends string>(code: C): { ok: false; code: C; message: string } {
  return failure(code, IMAGE_MESSAGES);
}

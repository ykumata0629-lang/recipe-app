/** Gemini API terms. The consent copy must include this URL. */
export const GEMINI_TERMS_URL = 'https://ai.google.dev/gemini-api/terms';

/**
 * Shown before a free-tier video analysis request.
 * Free-tier input and output may be used to improve Google products and may be read by human reviewers.
 */
export const GEMINI_FREE_TIER_CONSENT_JA =
  '無料枠では、入力・出力が Google の製品改善に使われることがあり、人のレビュー担当者が内容を読むことがあります。' +
  `利用条件: ${GEMINI_TERMS_URL}`;

/** Client label for saved video reviews. Keep in sync with server GEMINI_MODEL. */
export const GEMINI_MODEL_ID = 'gemini-4-hydrogen';

/** Gap between status polls while a clip interaction is still running. */
export const POLL_INTERVAL_MS = 8000;

/** Free-tier stored interactions are kept for about one day. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

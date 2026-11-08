export const EXTRACTOR_TOKEN_SAVE_MESSAGE = '取り込みトークンを保存できませんでした。';

export class ExtractorTokenSaveError extends Error {
  constructor() {
    super(EXTRACTOR_TOKEN_SAVE_MESSAGE);
    this.name = 'ExtractorTokenSaveError';
  }
}

export type TokenSaveResult =
  | { ok: true }
  | { ok: false; busy: false; notice: string };

/**
 * Save the extractor token. Failures become a notice and busy=false.
 * The token itself is never included in the notice.
 */
export async function persistExtractorToken(
  token: string | null,
  write: (value: string | null) => Promise<void>,
): Promise<TokenSaveResult> {
  try {
    await write(token);
    return { ok: true };
  } catch {
    return { ok: false, busy: false, notice: EXTRACTOR_TOKEN_SAVE_MESSAGE };
  }
}

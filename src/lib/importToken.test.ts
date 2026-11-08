/**
 * @jest-environment node
 */
import {
  EXTRACTOR_TOKEN_SAVE_MESSAGE,
  persistExtractorToken,
} from './importToken';

describe('persistExtractorToken', () => {
  it('returns ok when the write succeeds', async () => {
    const result = await persistExtractorToken('token', async () => {});
    expect(result).toEqual({ ok: true });
  });

  it('returns a notice and busy false when the write throws', async () => {
    const secret = 'secret-token-value';
    const result = await persistExtractorToken(secret, async () => {
      throw new Error(secret);
    });
    expect(result).toEqual({
      ok: false,
      busy: false,
      notice: EXTRACTOR_TOKEN_SAVE_MESSAGE,
    });
    if (!result.ok) {
      expect(result.notice).not.toContain(secret);
      expect(result.busy).toBe(false);
    }
  });
});

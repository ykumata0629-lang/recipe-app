import type { ExtractedDraft, ExtractResult } from '@/src/shared/extract/types';

import { videoTitleFromExtraction } from './videoAnalyzeTitle';

function draft(title: string): ExtractedDraft {
  return {
    title,
    description: '概要欄の本文。材料: 秘密の粉 1kg',
    servings: 4,
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    totalMinutes: 20,
    ingredients: [{ name: '秘密の粉', quantity: 1, unit: 'kg', note: '概要欄', raw: '秘密の粉 1kg' }],
    steps: [{ text: '概要欄の手順' }],
    provenance: null,
  };
}

describe('videoTitleFromExtraction', () => {
  it('returns only the first draft title', async () => {
    const title = await videoTitleFromExtraction(async () => ({ ok: true, drafts: [draft('  星空シチュー  ')] }));
    expect(title).toBe('星空シチュー');
  });

  it('returns null when extraction fails, times out, or has no title', async () => {
    const failed: ExtractResult = { ok: false, code: 'timeout', message: '取得がタイムアウトしました' };
    expect(await videoTitleFromExtraction(async () => failed)).toBeNull();
    expect(await videoTitleFromExtraction(async () => ({ ok: true, drafts: [draft('   ')] }))).toBeNull();
    expect(await videoTitleFromExtraction(async () => ({ ok: true, drafts: [] }))).toBeNull();
    expect(
      await videoTitleFromExtraction(async () => {
        throw new Error('timeout');
      }),
    ).toBeNull();
  });
});

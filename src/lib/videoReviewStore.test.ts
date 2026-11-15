import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import {
  clearVideoReviewSession,
  putVideoReviewSession,
  readCurrentVideoReviewSession,
  readVideoReviewSession,
} from './videoReviewStore';

function draft(name: string): ReconcileDraft {
  return {
    materials: [
      {
        name,
        group: null,
        candidates: [],
        selectedAmountText: null,
        status: 'video_only',
        flags: [],
      },
    ],
    steps: [],
    coverage: { processed: [], failed: [], unprocessed: [], complete: true },
    warnings: [],
    provenance: { video: { retrievedAt: '2026-06-01T00:00:00.000Z', expiresAt: null } },
  };
}

describe('videoReviewStore', () => {
  afterEach(() => {
    clearVideoReviewSession();
  });

  it('stores a review by id and replaces the previous handoff', () => {
    const first = putVideoReviewSession({
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
      modelId: GEMINI_MODEL_ID,
      draft: draft('塩'),
      title: '前',
    });
    const second = putVideoReviewSession({
      sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      videoId: 'abcdefghijk',
      modelId: GEMINI_MODEL_ID,
      draft: draft('胡椒'),
      title: null,
    });
    expect(first).not.toContain('塩');
    expect(readVideoReviewSession(first)).toBeNull();
    expect(readVideoReviewSession(second)?.draft.materials[0]?.name).toBe('胡椒');
    expect(readVideoReviewSession(second)?.modelId).toBe('gemini-4-hydrogen');
    expect(readCurrentVideoReviewSession()?.videoId).toBe('abcdefghijk');
    clearVideoReviewSession(second);
    expect(readVideoReviewSession(second)).toBeNull();
    expect(readCurrentVideoReviewSession()).toBeNull();
  });

  it('keeps a known Japanese failure phrase and drops free text', () => {
    const id = putVideoReviewSession({
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
      modelId: GEMINI_MODEL_ID,
      draft: draft('塩'),
      failedClips: [
        { start: 510, end: 608, reasonJa: 'Gemini 側で解析が失敗しました' },
        { start: 0, end: 30, reasonJa: 'https://leak.example/secret' },
      ],
    });
    expect(readVideoReviewSession(id)?.failedClips).toEqual([
      { start: 510, end: 608, reasonJa: 'Gemini 側で解析が失敗しました' },
    ]);
    expect(JSON.stringify(readVideoReviewSession(id)).includes('leak.example')).toBe(false);
  });
});

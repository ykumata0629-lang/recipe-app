import type { ExtractedDraft } from '../extract/types';
import { mergeRefreshedDraft, type RefreshBase } from './refresh';

function base(overrides: Partial<RefreshBase> = {}): RefreshBase {
  return {
    servings: 3,
    servingsUnknown: false,
    servingsOrigin: 'user',
    totalMinutes: 40,
    minutesOrigin: 'user',
    imageUri: 'file://mine.jpg',
    imageOrigin: 'user',
    notes: '塩は控えめ',
    ...overrides,
  };
}

function draft(overrides: Partial<ExtractedDraft> = {}): ExtractedDraft {
  return {
    title: '新しいタイトル',
    description: 'API',
    servings: null,
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    totalMinutes: null,
    ingredients: [],
    steps: [],
    provenance: null,
    ...overrides,
  };
}

describe('mergeRefreshedDraft', () => {
  it('keeps a user serving count when the refreshed draft does not know it', () => {
    const merged = mergeRefreshedDraft(base(), draft());
    expect(merged.servings).toBe(3);
    expect(merged.servingsUnknown).toBe(false);
    expect(merged.servingsOrigin).toBe('user');
    expect(merged.totalMinutes).toBe(40);
    expect(merged.minutesOrigin).toBe('user');
    expect(merged.imageUri).toBe('file://mine.jpg');
    expect(merged.imageOrigin).toBe('user');
    expect(merged.notes).toBe('塩は控えめ');
    expect(merged.title).toBe('新しいタイトル');
  });

  it('replaces servings when the API states a number and marks that origin api', () => {
    const merged = mergeRefreshedDraft(base(), draft({ servings: 2, totalMinutes: 15 }));
    expect(merged.servings).toBe(2);
    expect(merged.servingsOrigin).toBe('api');
    expect(merged.servingsUnknown).toBe(false);
    expect(merged.totalMinutes).toBe(15);
    expect(merged.minutesOrigin).toBe('api');
  });

  it('marks a preexisting manual number as user and does not launder an api number', () => {
    const merged = mergeRefreshedDraft(
      base({
        servingsOrigin: null,
        minutesOrigin: null,
        imageOrigin: null,
      }),
      draft(),
    );
    expect(merged.servingsOrigin).toBe('user');
    expect(merged.minutesOrigin).toBe('user');
    expect(merged.imageOrigin).toBe('user');

    const apiEdited = mergeRefreshedDraft(
      base({ servingsOrigin: 'api', minutesOrigin: 'api', imageOrigin: 'api', servings: 6 }),
      draft({ servings: 6, totalMinutes: 15 }),
    );
    expect(apiEdited.servingsOrigin).toBe('api');
    expect(apiEdited.totalMinutes).toBe(15);
    expect(apiEdited.minutesOrigin).toBe('api');
    expect(apiEdited.imageOrigin).toBeNull();
  });

  it('does not keep an API serving count that the new draft no longer states', () => {
    const merged = mergeRefreshedDraft(base({ servingsOrigin: 'api', minutesOrigin: 'api', imageOrigin: 'api' }), draft());
    expect(merged.servings).toBeNull();
    expect(merged.servingsUnknown).toBe(true);
    expect(merged.servingsOrigin).toBeNull();
    expect(merged.totalMinutes).toBeNull();
    expect(merged.imageUri).toBeNull();
    expect(merged.notes).toBe('塩は控えめ');
  });
});

describe('mergeRefreshedDraft fail-closed on API-sourced recipes', () => {
  it('does not promote unknown provenance to user when the recipe has YouTube data', () => {
    const merged = mergeRefreshedDraft(
      base({ servingsOrigin: null, minutesOrigin: null, imageOrigin: null, apiSourced: true }),
      draft(),
    );
    expect(merged.servingsOrigin).toBeNull();
    expect(merged.servingsUnknown).toBe(true);
    expect(merged.minutesOrigin).toBeNull();
    expect(merged.totalMinutes).toBeNull();
    expect(merged.imageOrigin).toBeNull();
    expect(merged.imageUri).toBeNull();
  });
  it('keeps explicit user origin on an API-sourced recipe', () => {
    const merged = mergeRefreshedDraft(base({ apiSourced: true }), draft());
    expect(merged.servingsOrigin).toBe('user');
    expect(merged.servings).toBe(3);
  });
  it('still treats unset origin on a manual (non-API) recipe as user-entered', () => {
    const merged = mergeRefreshedDraft(base({ servingsOrigin: null, apiSourced: false }), draft());
    expect(merged.servingsOrigin).toBe('user');
  });
});


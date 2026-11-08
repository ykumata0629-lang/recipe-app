import type { ExtractedDraft } from '@/src/shared/extract/types';

import {
  clearAllImportDrafts,
  clearImportSession,
  putImportSession,
  readImportSession,
} from './importDraftStore';

function draft(title: string): ExtractedDraft {
  return {
    title,
    description: null,
    servings: null,
    sourceUrl: 'https://example.com/r',
    totalMinutes: null,
    ingredients: [],
    steps: [],
    provenance: null,
  };
}

describe('importDraftStore', () => {
  afterEach(() => {
    clearAllImportDrafts();
  });

  it('stores a draft by id without putting the text in the id', () => {
    const id = putImportSession({
      sourceUrl: 'https://example.com/soup',
      drafts: [draft('Soup')],
      notice: '確認してください',
      recipeId: null,
      kind: 'draft',
    });
    expect(id).not.toContain('Soup');
    expect(id).not.toContain('example.com');
    const session = readImportSession(id);
    expect(session?.drafts[0]?.title).toBe('Soup');
    expect(session?.sourceUrl).toBe('https://example.com/soup');
  });

  it('clears on demand and treats a stale id as missing', () => {
    const id = putImportSession({
      sourceUrl: 'https://example.com/a',
      drafts: [],
      notice: null,
      recipeId: 'recipe-1',
      kind: 'url-only',
    });
    clearImportSession(id);
    expect(readImportSession(id)).toBeNull();
  });

  it('drops the previous session when a new import starts', () => {
    const first = putImportSession({
      sourceUrl: 'https://example.com/a',
      drafts: [draft('A')],
      notice: null,
      recipeId: null,
      kind: 'draft',
    });
    const second = putImportSession({
      sourceUrl: 'https://example.com/b',
      drafts: [draft('B')],
      notice: null,
      recipeId: null,
      kind: 'draft',
    });
    expect(readImportSession(first)).toBeNull();
    expect(readImportSession(second)?.drafts[0]?.title).toBe('B');
  });
});

import {
  clearAllConfirmedVideoDrafts,
  clearConfirmedVideoDraft,
  putConfirmedVideoDraft,
  readConfirmedVideoDraft,
  type ConfirmedVideoDraftInput,
} from './confirmedDraftStore';

function session(fingerprint: string): ConfirmedVideoDraftInput {
  return {
    draftFingerprint: fingerprint,
    recipeDraft: { ingredients: [], steps: [{ text: fingerprint }] },
    provenance: { earliestExpiresAt: '2026-07-01T00:00:00.000Z' },
    sourceUrl: null,
    videoId: null,
    modelId: null,
    fetchedAt: null,
    createdAtIso: '2026-06-01T00:00:00.000Z',
    label: 'synthetic',
  };
}

describe('confirmedDraftStore', () => {
  afterEach(() => {
    clearAllConfirmedVideoDrafts();
  });

  it('replaces the previous session on put', () => {
    const first = putConfirmedVideoDraft(session('first'));
    const second = putConfirmedVideoDraft(session('second'));
    expect(first).not.toBe(second);
    expect(readConfirmedVideoDraft(first)).toBeNull();
    expect(readConfirmedVideoDraft(second)?.draftFingerprint).toBe('second');
    expect(readConfirmedVideoDraft(second)?.recipeDraft.steps[0]?.text).toBe('second');
  });

  it('reads a miss as null', () => {
    expect(readConfirmedVideoDraft('missing')).toBeNull();
  });

  it('clears one session', () => {
    const id = putConfirmedVideoDraft(session('only'));
    clearConfirmedVideoDraft(id);
    expect(readConfirmedVideoDraft(id)).toBeNull();
  });
});

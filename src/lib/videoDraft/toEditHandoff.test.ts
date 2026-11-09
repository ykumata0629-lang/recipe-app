import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { initReviewState, provenanceForSave, reviewReducer, type ReviewState } from './reviewState';
import { buildConfirmedSession, ensureGroupPrefix } from './toEditHandoff';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const RETRIEVED = '2026-05-01T00:00:00.000Z';
const FRESH_EXPIRY = '2026-07-01T00:00:00.000Z';
const EXPIRED = '2026-05-15T00:00:00.000Z';

function freshMeta(expiresAt: string = FRESH_EXPIRY) {
  return { retrievedAt: RETRIEVED, expiresAt };
}

function baseDraft(overrides: Partial<ReconcileDraft> = {}): ReconcileDraft {
  return {
    materials: [
      {
        name: '架空ソース',
        group: 'ソース',
        candidates: [{ amountText: '大さじ１', source: 'video', provenance: 'in_process', absSec: 12 }],
        selectedAmountText: '大さじ１',
        status: 'video_only',
        flags: [],
      },
    ],
    steps: [
      {
        text: '架空の手順',
        absSec: 30,
        timeLabel: '目安',
        clipId: 'clip-kakuu',
        provenance: 'in_process',
        sources: [{ clipId: 'clip-kakuu', absSec: 30, provenance: 'in_process' }],
        flags: [],
      },
    ],
    coverage: { processed: [[0, 60]], failed: [], unprocessed: [], complete: true },
    warnings: [],
    provenance: { video: freshMeta(), description: freshMeta() },
    ...overrides,
  };
}

function readyState(overrides: Partial<ReconcileDraft> = {}): ReviewState {
  return initReviewState(baseDraft(overrides));
}

describe('toEditHandoff', () => {
  it('does not double a 【ソース】 prefix', () => {
    expect(ensureGroupPrefix('【ソース】大さじ１', 'ソース')).toBe('【ソース】大さじ１');
    expect(ensureGroupPrefix('大さじ１', 'ソース')).toBe('【ソース】大さじ１');

    const built = buildConfirmedSession(readyState(), NOW, {
      sourceUrl: null,
      label: 'synthetic',
      createdAtIso: '2026-06-01T00:00:00.000Z',
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.session.recipeDraft.ingredients[0]?.note).toBe('【ソース】大さじ１');
    expect(built.session.recipeDraft.ingredients[0]?.raw).toBe('【ソース】大さじ１');
    expect(built.session.recipeDraft.ingredients[0]?.note?.startsWith('【ソース】【ソース】')).toBe(false);
  });

  it('fails closed when video provenance is expired', () => {
    const state = readyState({ provenance: { video: freshMeta(EXPIRED), description: freshMeta() } });
    const built = buildConfirmedSession(state, NOW, {
      sourceUrl: 'https://example.invalid/video',
      label: 'production',
      createdAtIso: '2026-06-01T00:00:00.000Z',
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.reasons).toContain('video_source_expired_or_unknown');
  });

  it('fails closed when video provenance is unknown', () => {
    const state = readyState({ provenance: { description: freshMeta() } });
    const built = buildConfirmedSession(state, NOW, {
      sourceUrl: null,
      label: 'synthetic',
      createdAtIso: '2026-06-01T00:00:00.000Z',
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.reasons).toContain('video_source_expired_or_unknown');
  });

  it('includes the draft fingerprint, synthetic label, and unreset provenance', () => {
    const state = readyState();
    const edited = reviewReducer(state, { type: 'editName', rowId: state.materials[0]!.id, name: '架空ソース' });
    const built = buildConfirmedSession(edited, NOW, {
      sourceUrl: 'https://example.invalid/clip',
      label: 'synthetic',
      createdAtIso: '2026-06-01T12:00:00.000Z',
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.session.draftFingerprint).toBe(edited.draftFingerprint);
    expect(built.session.draftFingerprint.length).toBeGreaterThan(0);
    expect(built.session.label).toBe('synthetic');
    expect(built.session.createdAtIso).toBe('2026-06-01T12:00:00.000Z');
    expect(built.session.sourceUrl).toBe('https://example.invalid/clip');
    expect(JSON.stringify(built.session.provenance)).toBe(JSON.stringify(provenanceForSave(edited)));
    expect(built.session.provenance.video?.retrievedAt).toBe(RETRIEVED);
    expect(built.session.provenance.video?.expiresAt).toBe(FRESH_EXPIRY);
    expect(built.session.fetchedAt).toBe(RETRIEVED);
    expect(built.session.modelId).toBeNull();
    expect(built.session.videoId).toBeNull();
  });

  it('copies the video id from a watch URL and keeps a caller model id', () => {
    const built = buildConfirmedSession(readyState(), NOW, {
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      label: 'synthetic',
      createdAtIso: '2026-06-01T00:00:00.000Z',
      modelId: null,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.session.videoId).toBe('dQw4w9WgXcQ');
    expect(built.session.modelId).toBeNull();
    expect(built.session.fetchedAt).toBe(RETRIEVED);
  });
});

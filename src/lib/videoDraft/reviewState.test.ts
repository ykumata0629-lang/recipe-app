import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import {
  canConfirm,
  initReviewState,
  mergeKeepingEdits,
  parseStrictIso,
  provenanceForSave,
  reviewReducer,
  sourceFreshness,
  toRecipeDraftInput,
} from './reviewState';

/** 架空 fixtures. Times are absolute and not taken from a real video. */
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const RETRIEVED = '2026-05-01T00:00:00.000Z';
const FRESH_EXPIRY = '2026-07-01T00:00:00.000Z';
const SOONER_EXPIRY = '2026-06-15T00:00:00.000Z';

function freshMeta(expiresAt: string = FRESH_EXPIRY) {
  return { retrievedAt: RETRIEVED, expiresAt };
}

function baseDraft(overrides: Partial<ReconcileDraft> = {}): ReconcileDraft {
  return {
    materials: [
      {
        name: '架空醤油',
        group: '調味料',
        candidates: [
          { amountText: '大さじ１', source: 'video', provenance: 'in_process', absSec: 12 },
          { amountText: '大さじ2', source: 'description' },
        ],
        selectedAmountText: null,
        status: 'quantity_conflict',
        flags: [],
      },
    ],
    steps: [
      {
        text: '架空の手順で混ぜる',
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

describe('架空 reviewState', () => {
  it('keeps the chosen candidate raw text and does not autofill the first candidate', () => {
    const state = initReviewState(baseDraft());
    expect(state.materials[0].amountText).toBeNull();
    expect(state.materials[0].chosenSource).toBeNull();
    expect(state.steps[0].label).toBe('目安');
    expect(state.acknowledgedIncomplete).toBe(false);

    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: 'm0', candidateIndex: 0 });
    expect(chosen.materials[0].amountText).toBe('大さじ１');
    expect(chosen.materials[0].chosenSource).toBe('video');
    expect(state.materials[0].amountText).toBeNull();
  });

  it('requires an explicit choice for card-only amounts', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空砂糖',
          group: null,
          candidates: [{ amountText: '小さじ1', source: 'video', provenance: 'summary_card' }],
          selectedAmountText: null,
          status: 'video_only',
          flags: ['from_summary_card'],
        },
      ],
    });
    const state = initReviewState(draft);
    expect(state.materials[0].amountText).toBeNull();
    expect(canConfirm(state, NOW).ok).toBe(false);
    expect(canConfirm(state, NOW).reasons).toContain('from_summary_card:m0');

    const acked = reviewReducer(state, { type: 'acknowledgeRow', rowId: 'm0' });
    expect(canConfirm(acked, NOW).ok).toBe(false);

    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: 'm0', candidateIndex: 0 });
    expect(chosen.materials[0].amountText).toBe('小さじ1');
    expect(canConfirm(chosen, NOW).ok).toBe(true);
  });

  it('blocks a quantity conflict until it is resolved', () => {
    const state = initReviewState(baseDraft());
    expect(canConfirm(state, NOW).reasons).toContain('quantity_conflict:m0');
    const resolved = reviewReducer(state, { type: 'chooseCandidate', rowId: 'm0', candidateIndex: 1 });
    expect(resolved.materials[0].amountText).toBe('大さじ2');
    expect(canConfirm(resolved, NOW).ok).toBe(true);
  });

  it('blocks an alias row until it is acknowledged', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空葱',
          group: null,
          candidates: [{ amountText: '1本', source: 'video', provenance: 'in_process' }],
          selectedAmountText: '1本',
          status: 'alias_candidate',
          aliasOf: ['架空ネギ'],
          flags: [],
        },
      ],
    });
    const state = initReviewState(draft);
    expect(canConfirm(state, NOW).reasons).toContain('alias_candidate:m0');
    const touched = reviewReducer(state, { type: 'editAmount', rowId: 'm0', amountText: '2本' });
    expect(canConfirm(touched, NOW).reasons).toContain('alias_candidate:m0');
    const acked = reviewReducer(state, { type: 'acknowledgeRow', rowId: 'm0' });
    expect(canConfirm(acked, NOW).ok).toBe(true);
  });

  it('blocks incomplete coverage until acknowledged', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空塩',
          group: null,
          candidates: [{ amountText: '一つまみ', source: 'video', provenance: 'in_process' }],
          selectedAmountText: '一つまみ',
          status: 'matched',
          flags: [],
        },
      ],
      coverage: { processed: [[0, 10]], failed: [], unprocessed: [[10, 40]], complete: false },
    });
    const state = initReviewState(draft);
    expect(canConfirm(state, NOW).reasons).toContain('coverage_incomplete');
    const acked = reviewReducer(state, { type: 'acknowledgeIncomplete' });
    expect(canConfirm(acked, NOW).ok).toBe(true);
  });

  it('classifies expiry: invalid, inverted, fresh, then expired', () => {
    expect(parseStrictIso('1')).toBeNull();
    expect(parseStrictIso('2026')).toBeNull();
    expect(parseStrictIso('not-a-date')).toBeNull();
    expect(parseStrictIso('2026-06-01T00:00:00.000Z')).toBe(NOW);

    const inverted = sourceFreshness(
      { video: { retrievedAt: FRESH_EXPIRY, expiresAt: RETRIEVED } },
      NOW,
    );
    expect(inverted.video).toBe('unknown');

    const invalid = sourceFreshness({ video: { retrievedAt: RETRIEVED, expiresAt: '1' } }, NOW);
    expect(invalid.video).toBe('unknown');

    const window = sourceFreshness({ video: freshMeta(SOONER_EXPIRY) }, Date.parse(SOONER_EXPIRY) - 1);
    expect(window.video).toBe('fresh');
    const later = sourceFreshness({ video: freshMeta(SOONER_EXPIRY) }, Date.parse(SOONER_EXPIRY));
    expect(later.video).toBe('expired');
    expect(later.earliestExpiresAt).toBe(SOONER_EXPIRY);
  });

  it('does not change provenance timestamps after edits', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空塩',
          group: '味',
          candidates: [{ amountText: '少々', source: 'video', provenance: 'in_process' }],
          selectedAmountText: '少々',
          status: 'matched',
          flags: [],
        },
      ],
      provenance: {
        video: freshMeta(SOONER_EXPIRY),
        description: freshMeta(FRESH_EXPIRY),
      },
    });
    const edited = reviewReducer(initReviewState(draft), { type: 'editName', rowId: 'm0', name: '架空塩（変更）' });
    const saved = provenanceForSave(edited);
    expect(saved.video).toEqual(freshMeta(SOONER_EXPIRY));
    expect(saved.description).toEqual(freshMeta(FRESH_EXPIRY));
    expect(saved.earliestExpiresAt).toBe(SOONER_EXPIRY);
  });

  it('keeps user edits when the same draft is merged again', () => {
    const draft = baseDraft();
    const edited = reviewReducer(initReviewState(draft), { type: 'editName', rowId: 'm0', name: '架空たまり' });
    const removed = reviewReducer(edited, { type: 'editStep', rowId: 's0', text: '架空の火を止める' });
    const merged = mergeKeepingEdits(removed, draft);
    expect(merged.materials[0].name).toBe('架空たまり');
    expect(merged.steps[0].text).toBe('架空の火を止める');
    expect(merged.materials[0].amountText).toBeNull();
  });

  it('stores an empty amount as null and refuses a blocked draft input', () => {
    const state = initReviewState(baseDraft());
    const cleared = reviewReducer(state, { type: 'editAmount', rowId: 'm0', amountText: '   ' });
    expect(cleared.materials[0].amountText).toBeNull();
    expect(cleared.materials[0].chosenSource).toBe('user');

    expect(() => toRecipeDraftInput(state, NOW)).toThrow(/confirm_blocked/);

    const ready = reviewReducer(cleared, { type: 'editAmount', rowId: 'm0', amountText: '大さじ１' });
    const input = toRecipeDraftInput(ready, NOW);
    expect(input.ingredients[0]).toEqual({
      name: '架空醤油',
      quantity: null,
      unit: null,
      note: '【調味料】大さじ１',
      raw: '【調味料】大さじ１',
    });
    expect(input.steps).toEqual([{ text: '架空の手順で混ぜる' }]);

    const expired = toRecipeDraftInput;
    const past = reviewReducer(ready, { type: 'editName', rowId: 'm0', name: '架空醤油' });
    expect(() => expired(past, Date.parse(FRESH_EXPIRY))).toThrow(/video_source_expired_or_unknown/);
  });
});

import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import {
  applyableSummaryCardCount,
  canConfirm,
  draftFingerprint,
  initReviewState,
  quantityMissingBatchCount,
  mergeKeepingEdits,
  parseStrictIso,
  provenanceForSave,
  reviewReducer,
  rowFingerprint,
  sourceFreshness,
  toRecipeDraftInput,
  type ReviewState,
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

function materialId(state: ReviewState, index = 0): string {
  return state.materials[index]!.id;
}

function stepId(state: ReviewState, index = 0): string {
  return state.steps[index]!.id;
}

describe('架空 reviewState', () => {
  it('keeps the chosen candidate raw text and does not autofill the first candidate', () => {
    const state = initReviewState(baseDraft());
    expect(state.materials[0].amountText).toBeNull();
    expect(state.materials[0].chosenSource).toBeNull();
    expect(state.steps[0].label).toBe('目安');
    expect(state.acknowledgedIncomplete).toBe(false);
    expect(state.draftFingerprint).toBe(draftFingerprint(baseDraft()));

    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: materialId(state), candidateIndex: 0 });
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
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'from_summary_card', rowId: materialId(state) });

    const acked = reviewReducer(state, { type: 'acknowledgeRow', rowId: materialId(state) });
    expect(canConfirm(acked, NOW).ok).toBe(false);

    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: materialId(state), candidateIndex: 0 });
    expect(chosen.materials[0].amountText).toBe('小さじ1');
    expect(canConfirm(chosen, NOW).ok).toBe(true);
  });

  it('blocks a quantity conflict until it is resolved', () => {
    const state = initReviewState(baseDraft());
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'quantity_conflict', rowId: materialId(state) });
    const resolved = reviewReducer(state, { type: 'chooseCandidate', rowId: materialId(state), candidateIndex: 1 });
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
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'alias_candidate', rowId: materialId(state) });
    const touched = reviewReducer(state, { type: 'editAmount', rowId: materialId(state), amountText: '2本' });
    expect(canConfirm(touched, NOW).reasons).toContainEqual({ code: 'alias_candidate', rowId: materialId(state) });
    const acked = reviewReducer(state, { type: 'acknowledgeRow', rowId: materialId(state) });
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
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'coverage_incomplete' });
    const acked = reviewReducer(state, { type: 'acknowledgeIncomplete' });
    expect(canConfirm(acked, NOW).ok).toBe(true);
  });

  it('classifies expiry: invalid, inverted, fresh, then expired', () => {
    expect(parseStrictIso('1')).toBeNull();
    expect(parseStrictIso('2026')).toBeNull();
    expect(parseStrictIso('not-a-date')).toBeNull();
    expect(parseStrictIso('2026-06-01T00:00:00.000Z')).toBe(NOW);
    expect(parseStrictIso('2024-02-29T00:00:00Z')).toBe(Date.parse('2024-02-29T00:00:00Z'));
    expect(parseStrictIso('2026-02-29T00:00:00Z')).toBeNull();
    expect(parseStrictIso('2026-02-30T12:00:00Z')).toBeNull();
    expect(parseStrictIso('2026-13-01T00:00:00Z')).toBeNull();
    expect(parseStrictIso('2026-06-01T24:00:00Z')).toBeNull();
    expect(parseStrictIso('2026-06-01T23:60:00Z')).toBeNull();
    expect(parseStrictIso('2026-06-01T23:59:60Z')).toBeNull();
    expect(parseStrictIso('2026-06-01T00:00:00+15:00')).toBeNull();
    expect(parseStrictIso('2026-06-01T00:00:00+14:60')).toBeNull();
    expect(parseStrictIso('2026-06-01T09:00:00+09:00')).toBe(Date.parse('2026-06-01T00:00:00Z'));
    expect(parseStrictIso('2026-05-31T20:30:00-03:30')).toBe(Date.parse('2026-06-01T00:00:00Z'));
    expect(parseStrictIso('2026-06-01T00:00:00Z')).toBe(NOW);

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

    const open = sourceFreshness({ video: { retrievedAt: RETRIEVED, expiresAt: null } }, NOW);
    expect(open.video).toBe('fresh');
    expect(open.earliestExpiresAt).toBeNull();
    const missingRetrieved = sourceFreshness({ video: { retrievedAt: 'nope', expiresAt: null } }, NOW);
    expect(missingRetrieved.video).toBe('unknown');
  });

  it('can confirm video content when expiresAt is null and retrievedAt is valid', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空塩',
          group: null,
          candidates: [{ amountText: '少々', source: 'video', provenance: 'in_process' }],
          selectedAmountText: '少々',
          status: 'matched',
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
      provenance: { video: { retrievedAt: RETRIEVED, expiresAt: null } },
    });
    expect(canConfirm(initReviewState(draft), NOW)).toEqual({ ok: true, reasons: [] });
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
    const edited = reviewReducer(initReviewState(draft), {
      type: 'editName',
      rowId: materialId(initReviewState(draft)),
      name: '架空塩（変更）',
    });
    const saved = provenanceForSave(edited);
    expect(saved.video).toEqual(freshMeta(SOONER_EXPIRY));
    expect(saved.description).toEqual(freshMeta(FRESH_EXPIRY));
    expect(saved.earliestExpiresAt).toBe(SOONER_EXPIRY);
  });

  it('keeps user edits when the same draft is merged again', () => {
    const draft = baseDraft();
    const edited = reviewReducer(initReviewState(draft), {
      type: 'editName',
      rowId: materialId(initReviewState(draft)),
      name: '架空たまり',
    });
    const removed = reviewReducer(edited, { type: 'editStep', rowId: stepId(edited), text: '架空の火を止める' });
    const merged = mergeKeepingEdits(removed, draft);
    expect(merged.materials[0].name).toBe('架空たまり');
    expect(merged.steps[0].text).toBe('架空の火を止める');
    expect(merged.materials[0].amountText).toBeNull();
  });

  it('stores an empty amount as null and refuses a blocked draft input', () => {
    const state = initReviewState(baseDraft());
    const cleared = reviewReducer(state, { type: 'editAmount', rowId: materialId(state), amountText: '   ' });
    expect(cleared.materials[0].amountText).toBeNull();
    expect(cleared.materials[0].chosenSource).toBe('user');

    expect(() => toRecipeDraftInput(state, NOW)).toThrow(/confirm_blocked/);

    const ready = reviewReducer(cleared, { type: 'editAmount', rowId: materialId(state), amountText: '大さじ１' });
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
    const past = reviewReducer(ready, { type: 'editName', rowId: materialId(state), name: '架空醤油' });
    expect(() => expired(past, Date.parse(FRESH_EXPIRY))).toThrow(/video_source_expired_or_unknown/);
  });

  it('does not let a swapped 塩/砂糖 row inherit the other row’s edits', () => {
    const salt = {
      name: '塩',
      group: null,
      candidates: [{ amountText: '一つまみ', source: 'video' as const, provenance: 'in_process' as const, absSec: 3 }],
      selectedAmountText: null,
      status: 'quantity_conflict' as const,
      flags: [],
    };
    const sugar = {
      name: '砂糖',
      group: null,
      candidates: [{ amountText: '大さじ1', source: 'video' as const, provenance: 'in_process' as const, absSec: 8 }],
      selectedAmountText: null,
      status: 'quantity_conflict' as const,
      flags: [],
    };
    const draft = baseDraft({ materials: [salt, sugar] });
    const state = initReviewState(draft);
    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: materialId(state, 0), candidateIndex: 0 });
    const acked = reviewReducer(chosen, { type: 'acknowledgeRow', rowId: materialId(state, 0) });
    const swapped = mergeKeepingEdits(acked, baseDraft({ materials: [sugar, salt] }));
    const saltRow = swapped.materials.find((row) => row.name === '塩');
    const sugarRow = swapped.materials.find((row) => row.name === '砂糖');
    expect(swapped.materials.map((row) => row.name)).toEqual(['砂糖', '塩']);
    expect(saltRow?.amountText).toBe('一つまみ');
    expect(saltRow?.acknowledged).toBe(true);
    expect(sugarRow?.amountText).toBeNull();
    expect(sugarRow?.acknowledged).toBe(false);
    expect(sugarRow?.id).not.toBe(saltRow?.id);
  });

  it('keeps edits on an unchanged row and drops ack when candidates change', () => {
    const original = {
      name: '塩',
      group: '味',
      candidates: [{ amountText: '少々', source: 'video' as const, provenance: 'in_process' as const, absSec: 1, evidence: 'audio' as const }],
      selectedAmountText: '少々',
      status: 'alias_candidate' as const,
      aliasOf: ['しお'],
      flags: ['from_summary_card'],
    };
    const unchanged = {
      name: '砂糖',
      group: null,
      candidates: [{ amountText: '大さじ1', source: 'description' as const }],
      selectedAmountText: '大さじ1',
      status: 'matched' as const,
      flags: [],
    };
    const draft = baseDraft({ materials: [original, unchanged] });
    const state = initReviewState(draft);
    const named = reviewReducer(state, { type: 'editName', rowId: materialId(state, 1), name: 'きび砂糖' });
    const picked = reviewReducer(named, { type: 'editAmount', rowId: materialId(state, 0), amountText: 'たくさん' });
    const acked = reviewReducer(picked, { type: 'acknowledgeRow', rowId: materialId(state, 0) });
    const changedCandidates = {
      ...original,
      candidates: [{ amountText: '小さじ2', source: 'video' as const, provenance: 'in_process' as const, absSec: 1, evidence: 'audio' as const }],
    };
    expect(rowFingerprint(changedCandidates)).not.toBe(rowFingerprint(original));
    const merged = mergeKeepingEdits(acked, baseDraft({ materials: [changedCandidates, unchanged] }));
    expect(merged.materials[1]?.name).toBe('きび砂糖');
    expect(merged.materials[1]?.amountText).toBe('大さじ1');
    expect(merged.materials[0]?.name).toBe('塩');
    expect(merged.materials[0]?.acknowledged).toBe(false);
    expect(merged.materials[0]?.amountTouched).toBe(false);
    expect(merged.materials[0]?.chosenSource).toBe('video');
    expect(merged.materials[0]?.amountText).toBe('少々');
    expect(merged.draftFingerprint).toBe(draftFingerprint(baseDraft({ materials: [changedCandidates, unchanged] })));
  });

  it('keeps a single description amount until the user picks 概要欄 or acknowledges unknown', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空胡椒',
          group: null,
          candidates: [{ amountText: '少々', source: 'description' }],
          selectedAmountText: null,
          status: 'description_only',
          flags: [],
        },
      ],
    });
    const state = initReviewState(draft);
    expect(state.materials[0].amountText).toBeNull();
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'description_only', rowId: materialId(state) });

    const unknown = reviewReducer(state, { type: 'acknowledgeRow', rowId: materialId(state) });
    expect(unknown.materials[0].amountText).toBeNull();
    expect(canConfirm(unknown, NOW).ok).toBe(true);
    expect(toRecipeDraftInput(unknown, NOW).ingredients[0]).toEqual({
      name: '架空胡椒',
      quantity: null,
      unit: null,
      note: '架空胡椒',
      raw: '架空胡椒',
    });

    const chosen = reviewReducer(state, { type: 'chooseCandidate', rowId: materialId(state), candidateIndex: 0 });
    expect(chosen.materials[0].chosenSource).toBe('description');
    expect(chosen.materials[0].amountText).toBe('少々');
    expect(canConfirm(chosen, NOW).ok).toBe(true);
    const input = toRecipeDraftInput(chosen, NOW);
    expect(input.ingredients[0].raw).toBe('少々');
    expect(input.ingredients[0].note).toBe('少々');
  });

  it('requires acknowledgement for integrity warnings and unknown codes, and resets when they change', () => {
    const settled = {
      name: '架空塩',
      group: null,
      candidates: [{ amountText: '少々', source: 'video' as const, provenance: 'in_process' as const }],
      selectedAmountText: '少々',
      status: 'matched' as const,
      flags: [],
    };
    const optional = initReviewState(baseDraft({ materials: [settled], warnings: ['video_incomplete', 'aliases_present'] }));
    expect(canConfirm(optional, NOW).ok).toBe(true);

    const draft = baseDraft({
      materials: [settled],
      warnings: ['input_truncated', 'invalid_observation', 'made_up_warning'],
    });
    const state = initReviewState(draft);
    expect(canConfirm(state, NOW).reasons).toContainEqual({ code: 'draft_warnings' });
    expect(() => toRecipeDraftInput(state, NOW)).toThrow(/draft_warnings/);

    const acked = reviewReducer(state, { type: 'acknowledgeDraftWarnings' });
    expect(acked.acknowledgedDraftWarnings).toEqual(['input_truncated', 'invalid_observation', 'made_up_warning']);
    expect(canConfirm(acked, NOW).ok).toBe(true);

    const changed = mergeKeepingEdits(
      acked,
      baseDraft({ materials: [settled], warnings: ['invalid_meta', 'expiry_before_retrieved'] }),
    );
    expect(changed.acknowledgedDraftWarnings).toBeNull();
    expect(canConfirm(changed, NOW).reasons).toContainEqual({ code: 'draft_warnings' });

    const again = reviewReducer(changed, { type: 'acknowledgeDraftWarnings' });
    expect(again.acknowledgedDraftWarnings).toEqual(['invalid_meta', 'expiry_before_retrieved']);
    const same = mergeKeepingEdits(
      again,
      baseDraft({ materials: [settled], warnings: ['invalid_meta', 'expiry_before_retrieved'] }),
    );
    expect(same.acknowledgedDraftWarnings).toEqual(['invalid_meta', 'expiry_before_retrieved']);
    expect(canConfirm(same, NOW).ok).toBe(true);

    const coverage = initReviewState(baseDraft({ materials: [settled], warnings: ['invalid_coverage'] }));
    expect(canConfirm(coverage, NOW).reasons).toContainEqual({ code: 'draft_warnings' });
  });

  it('keeps a JSON-like material id intact on a from_summary_card reason', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空砂糖',
          group: null,
          candidates: [{ amountText: '小さじ1', source: 'video', provenance: 'summary_card' }],
          selectedAmountText: null,
          status: 'video_only',
          aliasOf: ['さとう'],
          flags: ['from_summary_card'],
        },
      ],
    });
    const state = initReviewState(draft);
    const rowId = materialId(state);
    expect(rowId).toContain(':');
    expect(rowId).toContain('"aliasOf"');
    expect(canConfirm(state, NOW).reasons).toEqual([{ code: 'from_summary_card', rowId }]);
  });

  it('applies each single summary_card amount and drops those confirm blockers', () => {
    const draft = baseDraft({
      materials: [cardOnly('架空砂糖', '小さじ１'), cardOnly('架空塩', '大さじ２')],
    });
    const state = initReviewState(draft);
    const acked = reviewReducer(state, { type: 'acknowledgeRow', rowId: materialId(state, 0) });
    expect(canConfirm(acked, NOW).reasons.filter((reason) => reason.code === 'from_summary_card')).toHaveLength(2);
    expect(canConfirm(acked, NOW).ok).toBe(false);

    const applied = reviewReducer(acked, { type: 'applySummaryCardAmounts' });
    expect(applied.materials[0]).toMatchObject({
      amountText: '小さじ１',
      chosenSource: 'video',
      amountTouched: true,
      acknowledged: true,
    });
    expect(applied.materials[1]).toMatchObject({
      amountText: '大さじ２',
      chosenSource: 'video',
      amountTouched: true,
    });
    expect(applied.steps).toBe(acked.steps);
    expect(applied.coverage).toBe(acked.coverage);
    expect(applied.warnings).toBe(acked.warnings);
    expect(applied.draftFingerprint).toBe(acked.draftFingerprint);
    expect(canConfirm(applied, NOW).reasons.some((reason) => reason.code === 'from_summary_card')).toBe(false);
    expect(canConfirm(applied, NOW).ok).toBe(true);
    expect(reviewReducer(applied, { type: 'applySummaryCardAmounts' })).toBe(applied);
  });

  it('skips ambiguous, empty, chosen, and non-card rows and does not invent amounts', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空砂糖',
          group: null,
          candidates: [
            { amountText: 'カップ1', source: 'video', provenance: 'in_process' },
            { amountText: '小さじ１', source: 'video', provenance: 'summary_card' },
          ],
          selectedAmountText: null,
          status: 'video_only',
          flags: ['from_summary_card'],
        },
        {
          name: '架空二枚',
          group: null,
          candidates: [
            { amountText: '大さじ1', source: 'video', provenance: 'summary_card' },
            { amountText: '大さじ2', source: 'video', provenance: 'summary_card' },
          ],
          selectedAmountText: null,
          status: 'video_only',
          flags: ['from_summary_card'],
        },
        {
          name: '架空味噌',
          group: null,
          candidates: [{ amountText: '一つまみ', source: 'video', provenance: 'in_process' }],
          selectedAmountText: null,
          status: 'video_only',
          flags: ['from_summary_card'],
        },
        {
          name: '架空塩',
          group: null,
          candidates: [
            { amountText: '5g', source: 'video', provenance: 'in_process' },
            { amountText: '10g', source: 'description' },
          ],
          selectedAmountText: null,
          status: 'quantity_conflict',
          flags: ['from_summary_card'],
        },
        cardOnly('架空胡椒', '適量'),
      ],
    });
    const state = initReviewState(draft);
    const pepperId = state.materials.find((row) => row.name === '架空胡椒')!.id;
    const edited = reviewReducer(state, { type: 'editAmount', rowId: pepperId, amountText: '好きなだけ' });
    const applied = reviewReducer(edited, { type: 'applySummaryCardAmounts' });

    const sugar = applied.materials.find((row) => row.name === '架空砂糖')!;
    const ambiguous = applied.materials.find((row) => row.name === '架空二枚')!;
    const miso = applied.materials.find((row) => row.name === '架空味噌')!;
    const salt = applied.materials.find((row) => row.name === '架空塩')!;
    const pepper = applied.materials.find((row) => row.name === '架空胡椒')!;

    expect(sugar).toMatchObject({ amountText: '小さじ１', chosenSource: 'video', amountTouched: true });
    expect(sugar.amountText).not.toBe('カップ1');
    expect(ambiguous).toBe(edited.materials.find((row) => row.name === '架空二枚'));
    expect(ambiguous.amountText).toBeNull();
    expect(ambiguous.amountTouched).toBe(false);
    expect(miso).toBe(edited.materials.find((row) => row.name === '架空味噌'));
    expect(miso.amountText).toBeNull();
    expect(salt).toBe(edited.materials.find((row) => row.name === '架空塩'));
    expect(salt).toMatchObject({ amountText: null, amountTouched: false, chosenSource: null });
    expect(pepper).toBe(edited.materials.find((row) => row.name === '架空胡椒'));
    expect(pepper).toMatchObject({ amountText: '好きなだけ', chosenSource: 'user', amountTouched: true });

    const amounts = applied.materials.map((row) => row.amountText);
    expect(amounts).toEqual(['小さじ１', null, null, null, '好きなだけ']);
    expect(amounts).not.toContain('カップ1');
    expect(amounts).not.toContain('大さじ1');
    expect(amounts).not.toContain('大さじ2');
    expect(amounts).not.toContain('一つまみ');
    expect(amounts).not.toContain('5g');
    expect(amounts).not.toContain('10g');
    expect(amounts).not.toContain('適量');

    const reasons = canConfirm(applied, NOW).reasons;
    expect(reasons).toContainEqual({ code: 'from_summary_card', rowId: ambiguous.id });
    expect(reasons).toContainEqual({ code: 'from_summary_card', rowId: miso.id });
    expect(reasons).toContainEqual({ code: 'quantity_conflict', rowId: salt.id });
    expect(reasons).not.toContainEqual({ code: 'from_summary_card', rowId: sugar.id });
    expect(reasons).not.toContainEqual({ code: 'from_summary_card', rowId: pepper.id });
    expect(reviewReducer(applied, { type: 'applySummaryCardAmounts' })).toBe(applied);
  });

  it('copies a null summary_card amount instead of inventing one', () => {
    const draft = baseDraft({
      materials: [cardOnly('架空水', null)],
    });
    const state = initReviewState(draft);
    const applied = reviewReducer(state, { type: 'applySummaryCardAmounts' });
    expect(applied.materials[0]).toMatchObject({ amountText: null, chosenSource: 'video', amountTouched: true });
    expect(canConfirm(applied, NOW).reasons.some((reason) => reason.code === 'from_summary_card')).toBe(false);
    expect(canConfirm(applied, NOW).ok).toBe(true);
  });

  it('returns the same state when no summary-card row can be applied', () => {
    const state = initReviewState(baseDraft());
    expect(reviewReducer(state, { type: 'applySummaryCardAmounts' })).toBe(state);
    const ambiguous = initReviewState(
      baseDraft({
        materials: [
          {
            name: '架空二枚',
            group: null,
            candidates: [
              { amountText: '大さじ1', source: 'video', provenance: 'summary_card' },
              { amountText: '大さじ2', source: 'video', provenance: 'summary_card' },
            ],
            selectedAmountText: null,
            status: 'video_only',
            flags: ['from_summary_card'],
          },
        ],
      }),
    );
    expect(reviewReducer(ambiguous, { type: 'applySummaryCardAmounts' })).toBe(ambiguous);
  });
  it('does not let a null summary_card amount erase a visible amount', () => {
    const draft = baseDraft({
      materials: [
        {
          name: '架空醤油',
          group: null,
          candidates: [
            { amountText: '大さじ1', source: 'video', provenance: 'in_process' },
            { amountText: null, source: 'video', provenance: 'summary_card' },
          ],
          selectedAmountText: '大さじ1',
          status: 'video_only',
          flags: ['from_summary_card'],
        },
        cardOnly('架空塩', '少々'),
      ],
    });
    const state = initReviewState(draft);
    expect(state.materials[0]).toMatchObject({ amountText: '大さじ1', amountTouched: false });
    expect(applyableSummaryCardCount(state)).toBe(1);
    const applied = reviewReducer(state, { type: 'applySummaryCardAmounts' });
    expect(applied.materials[0]).toBe(state.materials[0]);
    expect(applied.materials[0]).toMatchObject({ amountText: '大さじ1', amountTouched: false });
    expect(applied.materials[1]).toMatchObject({ amountText: '少々', amountTouched: true });
    expect(canConfirm(applied, NOW).reasons).toContainEqual({
      code: 'from_summary_card',
      rowId: materialId(state, 0),
    });
  });

  it('counts only rows that bulk apply will actually change', () => {
    const draft = baseDraft({
      materials: [
        cardOnly('架空砂糖', '小さじ１'),
        {
          name: '架空二枚',
          group: null,
          candidates: [
            { amountText: '大さじ1', source: 'video', provenance: 'summary_card' },
            { amountText: '大さじ2', source: 'video', provenance: 'summary_card' },
          ],
          selectedAmountText: null,
          status: 'video_only',
          flags: ['from_summary_card'],
        },
        cardOnly('架空塩', '一つまみ'),
      ],
    });
    const state = initReviewState(draft);
    expect(canConfirm(state, NOW).reasons.filter((reason) => reason.code === 'from_summary_card')).toHaveLength(3);
    expect(applyableSummaryCardCount(state)).toBe(2);
  });
});

describe('quantity_missing batch acknowledge', () => {
  function missing(name: string, amount: string | null, group: string | null = null) {
    return {
      name,
      group,
      candidates: [] as ReconcileDraft['materials'][number]['candidates'],
      selectedAmountText: amount,
      status: 'quantity_missing' as const,
      flags: [] as string[],
    };
  }

  it('acknowledges every quantity_missing row in one action and leaves amounts unchanged', () => {
    const draft = baseDraft({
      materials: [
        missing('架空塩', null, '調味料'),
        missing('架空砂糖', '一つまみ'),
        baseDraft().materials[0]!,
        {
          name: '架空別名',
          group: null,
          candidates: [{ amountText: '少々', source: 'video', provenance: 'in_process', absSec: 4 }],
          selectedAmountText: null,
          status: 'alias_candidate',
          aliasOf: ['塩'],
          flags: [],
        },
        {
          name: '架空概要',
          group: null,
          candidates: [{ amountText: '小さじ1', source: 'description' }],
          selectedAmountText: null,
          status: 'description_only',
          flags: [],
        },
        cardOnly('架空材料表', '大さじ1'),
      ],
    });
    const state = initReviewState(draft);
    expect(quantityMissingBatchCount(state)).toBe(2);
    expect(canConfirm(state, NOW).reasons.filter((reason) => reason.code === 'quantity_missing')).toHaveLength(2);

    const acked = reviewReducer(state, { type: 'acknowledgeQuantityMissing' });
    expect(acked).not.toBe(state);
    expect(acked.materials[0]).toMatchObject({ acknowledged: true, amountText: null });
    expect(acked.materials[1]).toMatchObject({ acknowledged: true, amountText: '一つまみ' });
    expect(acked.materials[0]?.amountText).not.toBe('適量');
    expect(acked.materials[1]?.amountText).not.toMatch(/\d/);
    expect(quantityMissingBatchCount(acked)).toBe(0);
    expect(canConfirm(acked, NOW).reasons.map((reason) => reason.code)).toEqual([
      'quantity_conflict',
      'alias_candidate',
      'description_only',
      'from_summary_card',
    ]);
    expect(acked.materials[2]?.acknowledged).toBe(false);
    expect(acked.materials[2]?.amountText).toBeNull();
    expect(acked.materials[3]?.acknowledged).toBe(false);
    expect(acked.materials[4]?.acknowledged).toBe(false);
    expect(acked.materials[5]?.acknowledged).toBe(false);
    expect(reviewReducer(acked, { type: 'acknowledgeQuantityMissing' })).toBe(acked);
  });

  it('counts a single quantity_missing row and still acknowledges only that row', () => {
    const state = initReviewState(baseDraft({ materials: [missing('架空塩', null)] }));
    expect(quantityMissingBatchCount(state)).toBe(1);
    const acked = reviewReducer(state, { type: 'acknowledgeQuantityMissing' });
    expect(acked.materials[0]?.acknowledged).toBe(true);
    expect(acked.materials[0]?.amountText).toBeNull();
    expect(quantityMissingBatchCount(acked)).toBe(0);
    expect(canConfirm(acked, NOW).ok).toBe(true);
  });
});

function cardOnly(name: string, amountText: string | null) {
  return {
    name,
    group: null,
    candidates: [{ amountText, source: 'video' as const, provenance: 'summary_card' as const }],
    selectedAmountText: null,
    status: 'video_only' as const,
    flags: ['from_summary_card'],
  };
}

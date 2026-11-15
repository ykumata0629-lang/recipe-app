import { canConfirm, initReviewState, reviewReducer, type ReviewState } from '@/src/lib/videoDraft/reviewState';

import {
  VIDEO_DRAFT_DEMO_VIDEO_EXPIRES_AT,
  videoDraftDemo,
} from './videoDraftDemo';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');

function byName(state: ReviewState, name: string, group?: string | null) {
  const row = state.materials.find((item) => item.name === name && (group === undefined || item.group === group));
  if (!row) throw new Error(`missing ${name}`);
  return row;
}

describe('架空 videoDraftDemo', () => {
  const draft = videoDraftDemo();
  const state = initReviewState(draft);

  it('builds the synthetic warning set from reconcile', () => {
    expect(draft.provenance.video?.expiresAt).toBe(VIDEO_DRAFT_DEMO_VIDEO_EXPIRES_AT);
    expect(draft.coverage.complete).toBe(false);
    expect(draft.coverage.failed).toEqual([[300, 420]]);
    expect(draft.coverage.unprocessed.length).toBeGreaterThan(0);
    expect(draft.warnings).toEqual(expect.arrayContaining(['video_incomplete', 'quantity_conflicts', 'aliases_present']));

    const conflict = byName(state, '架空みりん');
    expect(conflict.status).toBe('quantity_conflict');
    expect(conflict.amountText).toBeNull();

    const card = byName(state, '架空バター');
    expect(card.status).toBe('video_only');
    expect(card.flags).toContain('from_summary_card');
    expect(card.candidates.every((candidate) => candidate.provenance === 'summary_card')).toBe(true);
    expect(card.amountText).toBeNull();

    const flour = byName(state, '小麦粉');
    const cake = byName(state, '薄力粉');
    expect(flour.status).toBe('alias_candidate');
    expect(cake.status).toBe('alias_candidate');
    expect(flour.aliasOf).toContain('薄力粉');
    expect(cake.aliasOf).toContain('小麦粉');

    const milk = byName(state, '架空牛乳');
    expect(milk.status).toBe('quantity_missing');
    expect(milk.flags).toContain('fill_from_description_available');

    const doughWater = byName(state, '水', '生地');
    const soupWater = byName(state, '水', 'つゆ');
    expect(doughWater.id).not.toBe(soupWater.id);
    expect(doughWater.amountText).toBe('100ml');
    expect(soupWater.amountText).toBe('50ml');

    expect(byName(state, '架空胡椒').status).toBe('description_only');
    expect(state.steps[0].label).toBe('目安');
  });

  it('stays blocked until every row is resolved and incomplete coverage is acknowledged', () => {
    expect(canConfirm(state, NOW).ok).toBe(false);

    let next = state;
    const conflict = byName(next, '架空みりん');
    next = reviewReducer(next, { type: 'chooseCandidate', rowId: conflict.id, candidateIndex: 0 });
    expect(canConfirm(next, NOW).ok).toBe(false);

    const card = byName(next, '架空バター');
    const cardIndex = card.candidates.findIndex((candidate) => candidate.provenance === 'summary_card');
    next = reviewReducer(next, { type: 'chooseCandidate', rowId: card.id, candidateIndex: cardIndex });
    expect(canConfirm(next, NOW).ok).toBe(false);

    next = reviewReducer(next, { type: 'acknowledgeRow', rowId: byName(next, '小麦粉').id });
    expect(canConfirm(next, NOW).ok).toBe(false);
    next = reviewReducer(next, { type: 'acknowledgeRow', rowId: byName(next, '薄力粉').id });
    expect(canConfirm(next, NOW).ok).toBe(false);

    const milk = byName(next, '架空牛乳');
    const fill = milk.candidates.findIndex((candidate) => candidate.source === 'description' && candidate.amountText === '200ml');
    next = reviewReducer(next, { type: 'chooseCandidate', rowId: milk.id, candidateIndex: fill });
    expect(canConfirm(next, NOW).ok).toBe(false);
    expect(canConfirm(next, NOW).reasons).toContainEqual({ code: 'coverage_incomplete' });

    const pepper = byName(next, '架空胡椒');
    const pepperAmount = pepper.candidates.findIndex(
      (candidate) => candidate.source === 'description' && candidate.amountText === '少々',
    );
    next = reviewReducer(next, { type: 'chooseCandidate', rowId: pepper.id, candidateIndex: pepperAmount });
    expect(byName(next, '架空胡椒').chosenSource).toBe('description');
    expect(byName(next, '架空胡椒').amountText).toBe('少々');
    expect(canConfirm(next, NOW).reasons).toEqual([{ code: 'coverage_incomplete' }]);

    next = reviewReducer(next, { type: 'acknowledgeIncomplete' });
    expect(canConfirm(next, NOW).ok).toBe(true);
    expect(canConfirm(next, NOW).reasons).toEqual([]);
  });
});

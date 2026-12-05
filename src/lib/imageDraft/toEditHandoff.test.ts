import { buildConfirmedImageSession, imageEditorNotes } from './toEditHandoff';
import type { ImageReviewState } from './reviewState';

function state(overrides: Partial<ImageReviewState> = {}): ImageReviewState {
  return {
    title: '肉じゃが',
    servings: null,
    servingsText: '2〜3人分',
    ingredients: [
      {
        id: 'm0',
        name: '醤油',
        amountText: '大さじ1',
        group: 'たれ',
        note: '少々',
        imageIndex: 0,
        acknowledged: true,
      },
    ],
    steps: [{ id: 's0', heading: null, text: '煮る', imageIndex: 0 }],
    uncertain: ['写真が暗い'],
    uncertainAcknowledged: true,
    ...overrides,
  };
}

describe('image draft handoff', () => {
  it('joins the group, amount, and note with spaces and does not parse a serving range', () => {
    const session = buildConfirmedImageSession(state(), {
      modelId: 'magazine-model-id',
      createdAtIso: '2026-06-01T00:00:00.000Z',
      batchId: 'imgBatch001',
    });
    expect(session.ingredients[0]).toEqual(
      expect.objectContaining({
        name: '醤油',
        quantity: null,
        unit: null,
        note: '【たれ】 大さじ1 少々',
        raw: '【たれ】 大さじ1 少々',
      }),
    );
    expect(session.servings).toBeNull();
    expect(session.servingsText).toBe('2〜3人分');
    expect(imageEditorNotes(session)).toBe('写真が暗い\n人数（写真の表記）: 2〜3人分');
  });

  it('keeps a group prefix that is already printed and skips empty parts', () => {
    const prefixed = buildConfirmedImageSession(
      state({
        ingredients: [
          {
            id: 'm0',
            name: '醤油',
            amountText: '【たれ】大さじ1',
            group: 'たれ',
            note: '少々',
            imageIndex: null,
            acknowledged: true,
          },
        ],
      }),
      { modelId: null, createdAtIso: '2026-06-01T00:00:00.000Z' },
    );
    expect(prefixed.ingredients[0]?.note).toBe('【たれ】大さじ1 少々');

    const groupOnly = buildConfirmedImageSession(
      state({
        servings: 2,
        servingsText: '2人分',
        uncertain: [],
        ingredients: [
          {
            id: 'm0',
            name: '塩',
            amountText: null,
            group: '調味料',
            note: null,
            imageIndex: null,
            acknowledged: true,
          },
        ],
      }),
      { modelId: null, createdAtIso: '2026-06-01T00:00:00.000Z' },
    );
    expect(groupOnly.ingredients[0]?.note).toBe('【調味料】');
    expect(imageEditorNotes(groupOnly)).toBe('');
  });
});

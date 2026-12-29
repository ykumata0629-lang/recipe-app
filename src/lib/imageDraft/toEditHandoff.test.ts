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
  it('splits one clear amount and keeps the group and prep note out of the quantity', () => {
    const session = buildConfirmedImageSession(state(), {
      modelId: 'magazine-model-id',
      createdAtIso: '2026-06-01T00:00:00.000Z',
      batchId: 'imgBatch001',
    });
    expect(session.ingredients[0]).toEqual(
      expect.objectContaining({
        name: '醤油',
        quantity: 1,
        unit: '大さじ',
        note: '【たれ】 少々',
        raw: '【たれ】 少々',
      }),
    );
    expect(session.servings).toBeNull();
    expect(session.servingsText).toBe('2〜3人分');
    expect(imageEditorNotes(session)).toBe('写真が暗い\n人数（写真の表記）: 2〜3人分');
  });

  it.each([
    ['200g', 200, 'g'],
    ['大さじ1', 1, '大さじ'],
    ['1/2個', 0.5, '個'],
    ['2本', 2, '本'],
  ] as const)(
    'splits a single printed amount %s into a number and a unit',
    (amountText, quantity, unit) => {
      const session = buildConfirmedImageSession(
        state({
          ingredients: [
            {
              id: 'm0',
              name: '材料',
              amountText,
              group: '下ごしらえ',
              note: '皮つき',
              imageIndex: 0,
              acknowledged: true,
            },
          ],
        }),
        { modelId: null, createdAtIso: '2026-06-01T00:00:00.000Z' },
      );
      const row = session.ingredients[0];
      expect(row?.name).toBe('材料');
      expect(row?.quantity).toBe(quantity);
      expect(row?.unit).toBe(unit);
      expect(row?.note).toBe('【下ごしらえ】 皮つき');
      expect(row?.raw).toBe('【下ごしらえ】 皮つき');
      expect(row?.note).not.toContain(amountText);
    },
  );

  it.each([
    ['適量', '適量'],
    ['少々', '少々'],
    ['2〜3個', '2〜3個'],
    ['約200g', '約200g'],
    ['2', '2'],
    ['', null],
    ['???', '???'],
  ] as const)('leaves an ambiguous amount %s as printed text', (amountText, shown) => {
    const session = buildConfirmedImageSession(
      state({
        ingredients: [
          {
            id: 'm0',
            name: '塩',
            amountText: amountText === '' ? null : amountText,
            group: null,
            note: null,
            imageIndex: null,
            acknowledged: true,
          },
        ],
      }),
      { modelId: null, createdAtIso: '2026-06-01T00:00:00.000Z' },
    );
    expect(session.ingredients[0]).toEqual(
      expect.objectContaining({
        name: '塩',
        quantity: null,
        unit: null,
        note: shown,
        raw: shown ?? '',
      }),
    );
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

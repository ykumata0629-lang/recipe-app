import { formatRecipeShareText } from './recipeShareText';

describe('formatRecipeShareText', () => {
  it('includes the scaled servings, amounts, notes, numbered steps, and source', () => {
    const text = formatRecipeShareText({
      title: '肉じゃが',
      servingsLabel: '4人分',
      ingredients: [
        { name: '牛肉', quantityLabel: '400', unit: 'g', note: '薄切り' },
        { name: '塩', quantityLabel: '', unit: null, note: '少々' },
        { name: '水', quantityLabel: '', unit: null, note: null },
      ],
      steps: ['切る', '煮る'],
      sourceUrl: 'https://example.com/niku',
    });
    expect(text).toBe(
      [
        '肉じゃが',
        '',
        '4人分',
        '',
        '材料',
        '・牛肉 400 g 薄切り',
        '・塩 少々',
        '・水',
        '',
        '手順',
        '1. 切る',
        '2. 煮る',
        '',
        '出典',
        'https://example.com/niku',
      ].join('\n'),
    );
    expect(text).not.toContain('適量');
    expect(text).not.toContain('分量不明');
  });

  it('says 人数不明 and omits an empty source', () => {
    const text = formatRecipeShareText({
      title: 'メモ',
      servingsLabel: '人数不明',
      ingredients: [],
      steps: [],
      sourceUrl: '  ',
    });
    expect(text).toBe(['メモ', '', '人数不明', '', '材料', 'なし', '', '手順', 'なし'].join('\n'));
    expect(text).not.toContain('出典');
  });
});

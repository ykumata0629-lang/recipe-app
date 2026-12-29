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
        '・水 分量不明',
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

  });

  it('adds the YouTube attribution under 出典 for YouTube Data API rows', () => {
    const text = formatRecipeShareText({
      title: '動画の料理',
      servingsLabel: '2人分',
      ingredients: [{ name: '塩', quantityLabel: '', unit: null, note: '少々' }],
      steps: ['振る'],
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      attribution: 'YouTube提供のデータ',
    });
    expect(text.endsWith(['出典', 'YouTube提供のデータ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'].join('\n'))).toBe(true);
    const noUrl = formatRecipeShareText({
      title: '動画の料理',
      servingsLabel: '2人分',
      ingredients: [],
      steps: [],
      sourceUrl: null,
      attribution: 'YouTube提供のデータ',
    });
    expect(noUrl.endsWith(['出典', 'YouTube提供のデータ'].join('\n'))).toBe(true);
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

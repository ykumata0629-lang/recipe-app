import { parseIngredientLine } from './ingredientLine';
import { parseRecipeDescription, stripStepNumber, unambiguousServingsFromTexts } from './description';

describe('parseRecipeDescription', () => {
  it('returns empty lists when there are no section headers', () => {
    const text = [
      'おいしい唐揚げのレシピです。',
      '鶏もも肉 300g',
      '1. 切って揚げる',
      '2人分',
    ].join('\n');
    expect(parseRecipeDescription(text)).toEqual({
      ingredients: [],
      steps: [],
      servings: null,
    });
  });

  it('parses headed sections, keeps uncertain quantities null, and strips step numbers', () => {
    const text = [
      '【材料】（2人分）',
      '鶏もも肉 300g',
      '塩 少々',
      '砂糖 1〜2個',
      'こしょう 適量',
      '',
      '【作り方】',
      '1. 肉を一口大に切る',
      '2) 塩をふる',
      '（3） 揚げる',
      'Step 1: 休ませる',
      '',
      '#唐揚げ #recipe',
      'https://example.com/watch',
      '4. これはハッシュタグの後なので含めない',
    ].join('\n');

    const parsed = parseRecipeDescription(text);
    expect(parsed.servings).toBe(2);
    expect(parsed.ingredients.map((item) => [item.name, item.quantity, item.raw])).toEqual([
      ['鶏もも肉', 300, '鶏もも肉 300g'],
      ['塩', null, '塩 少々'],
      ['砂糖', null, '砂糖 1〜2個'],
      ['こしょう', null, 'こしょう 適量'],
    ]);
    expect(parsed.steps.map((step) => step.text)).toEqual([
      '肉を一口大に切る',
      '塩をふる',
      '揚げる',
      '休ませる',
    ]);
  });

  it('does not guess English lines that lack headers, and parses headed English text', () => {
    expect(
      parseRecipeDescription('2 tbsp sugar\n1. Mix\n').ingredients,
    ).toEqual([]);

    const parsed = parseRecipeDescription(
      ['Ingredients', '1-2 cups flour', 'salt to taste', '2 tbsp sugar', '', 'Instructions', '1. Mix', '2. Bake'].join(
        '\n',
      ),
    );
    expect(parsed.ingredients.map((item) => [item.name, item.quantity, item.unit])).toEqual([
      ['flour', null, null],
      ['salt', null, null],
      ['sugar', 2, 'tbsp'],
    ]);
    expect(parsed.steps.map((step) => step.text)).toEqual(['Mix', 'Bake']);
  });

  it('stops a section on a blank-run, a timestamp-only line, or a link', () => {
    const blankRun = ['材料', '卵 2個', '', '', 'にんにく 1片', '作り方', '1. 混ぜる'].join('\n');
    const parsedBlank = parseRecipeDescription(blankRun);
    expect(parsedBlank.ingredients.map((item) => item.name)).toEqual(['卵']);
    expect(parsedBlank.steps.map((step) => step.text)).toEqual(['混ぜる']);

    const timed = ['手順', '1. 切る', '0:00', '2. 焼く'].join('\n');
    expect(parseRecipeDescription(timed).steps.map((step) => step.text)).toEqual(['切る']);

    const linked = ['材料', '卵 2個', 'https://example.com/promo', '塩 少々'].join('\n');
    expect(parseRecipeDescription(linked).ingredients.map((item) => item.name)).toEqual(['卵']);
  });

  it('reads parenthetical servings only when they agree', () => {
    expect(unambiguousServingsFromTexts(['唐揚げ（2人分）', '【材料】（2人分）'])).toBe(2);
    expect(unambiguousServingsFromTexts(['（4人分）', '（2人分）'])).toBeNull();
    expect(unambiguousServingsFromTexts(['（2〜3人分）'])).toBeNull();
    expect(unambiguousServingsFromTexts(['（約2人分）'])).toBeNull();
    expect(unambiguousServingsFromTexts(['2人分'])).toBeNull();
    expect(unambiguousServingsFromTexts(['(4 servings)'])).toBe(4);
    expect(parseRecipeDescription('材料（2人分）\n卵 1個\n作り方（4人分）\n1. 割る').servings).toBeNull();
  });
});

describe('parseIngredientLine', () => {
  it('keeps quantity null for ranges and 少々 and keeps raw', () => {
    const few = parseIngredientLine('塩 少々');
    expect(few).toMatchObject({ name: '塩', quantity: null, raw: '塩 少々' });
    const range = parseIngredientLine('砂糖 1〜2個');
    expect(range).toMatchObject({ name: '砂糖', quantity: null, raw: '砂糖 1〜2個' });
    const cups = parseIngredientLine('1-2 cups flour');
    expect(cups).toMatchObject({ name: 'flour', quantity: null, raw: '1-2 cups flour' });
  });

  it('parses a single unambiguous amount', () => {
    expect(parseIngredientLine('鶏もも肉 300g')).toMatchObject({
      name: '鶏もも肉',
      quantity: 300,
      unit: 'g',
    });
    expect(parseIngredientLine('醤油 大さじ2')).toMatchObject({
      name: '醤油',
      quantity: 2,
      unit: '大さじ',
    });
    expect(parseIngredientLine('1/2 cup milk')).toMatchObject({
      name: 'milk',
      quantity: 0.5,
      unit: 'cup',
    });
  });
});

describe('stripStepNumber', () => {
  it('strips leading numbering and keeps the instruction', () => {
    expect(stripStepNumber('1. 肉を切る')).toBe('肉を切る');
    expect(stripStepNumber('2) 塩をふる')).toBe('塩をふる');
    expect(stripStepNumber('（3） 揚げる')).toBe('揚げる');
    expect(stripStepNumber('Step 1: Rest')).toBe('Rest');
    expect(stripStepNumber('１．切る')).toBe('切る');
    expect(stripStepNumber('200mlを加える')).toBe('200mlを加える');
  });
});

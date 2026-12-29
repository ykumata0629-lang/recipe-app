import { formatIngredientLine } from './ingredientLineDisplay';

describe('formatIngredientLine', () => {
  it('shows the note under a real amount', () => {
    expect(formatIngredientLine({ quantityLabel: '200', unit: 'g', note: '皮つき' })).toEqual({
      amount: '200 g',
      note: '皮つき',
      missing: null,
    });
  });

  it('shows a note when there is no amount', () => {
    expect(formatIngredientLine({ quantityLabel: '', unit: null, note: '少々' })).toEqual({
      amount: null,
      note: '少々',
      missing: null,
    });
  });

  it('says the amount is unknown when nothing was written', () => {
    expect(formatIngredientLine({ quantityLabel: '', unit: '  ', note: '  ' })).toEqual({
      amount: null,
      note: null,
      missing: '分量不明',
    });
    expect(formatIngredientLine({ quantityLabel: '', unit: null, note: null }).missing).not.toBe('適量');
  });

  it('keeps a unit that has no number', () => {
    expect(formatIngredientLine({ quantityLabel: '', unit: '本', note: null })).toEqual({
      amount: '本',
      note: null,
      missing: null,
    });
  });
});

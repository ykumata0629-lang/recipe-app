import { parseIngredientLine } from './ingredientLine';

describe('parseIngredientLine time budget', () => {
  it('finishes long adversarial lines in well under a second', () => {
    for (const n of [5000, 20000]) {
      const samples = ['1 '.repeat(n / 2) + 'x', 'a'.repeat(n) + ' 1/', ' '.repeat(n) + '1x'];
      for (const sample of samples) {
        const started = Date.now();
        parseIngredientLine(sample);
        expect(Date.now() - started).toBeLessThan(500);
      }
    }
  });
});

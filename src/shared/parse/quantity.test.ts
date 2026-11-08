import { commitDecimalQuantity, parseDecimalQuantity } from './quantity';

describe('parseDecimalQuantity', () => {
  it('accepts halves and one comma as a decimal point', () => {
    expect(parseDecimalQuantity('0.5')).toBe(0.5);
    expect(parseDecimalQuantity('1.5')).toBe(1.5);
    expect(parseDecimalQuantity('1,5')).toBe(1.5);
    expect(parseDecimalQuantity(' 2 ')).toBe(2);
  });

  it('rejects exponents, trailing dots, and extra commas', () => {
    expect(parseDecimalQuantity('1e2')).toBeNull();
    expect(parseDecimalQuantity('0.')).toBeNull();
    expect(parseDecimalQuantity('1.')).toBeNull();
    expect(parseDecimalQuantity('1,5,0')).toBeNull();
    expect(parseDecimalQuantity('0')).toBeNull();
    expect(parseDecimalQuantity('-1')).toBeNull();
    expect(commitDecimalQuantity('')).toEqual({ ok: true, value: null });
    expect(commitDecimalQuantity('0.5')).toEqual({ ok: true, value: 0.5 });
    expect(commitDecimalQuantity('1e2')).toEqual({ ok: false });
  });
});

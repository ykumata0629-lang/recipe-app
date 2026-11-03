import { formatQuantity, scaleAndFormat, scaleQuantity } from './scale';

describe('scaleQuantity', () => {
  it('returns null for null/undefined', () => {
    expect(scaleQuantity(null, 2, 4)).toBeNull();
    expect(scaleQuantity(undefined, 2, 4)).toBeNull();
  });

  it('doubles when servings double', () => {
    expect(scaleQuantity(100, 2, 4)).toBe(200);
  });

  it('halves when servings half', () => {
    expect(scaleQuantity(100, 4, 2)).toBe(50);
  });

  it('leaves quantity when base servings invalid', () => {
    expect(scaleQuantity(10, 0, 4)).toBe(10);
    expect(scaleQuantity(10, -1, 4)).toBe(10);
  });
});

describe('formatQuantity', () => {
  it('formats common fractions', () => {
    expect(formatQuantity(0.5)).toBe('1/2');
    expect(formatQuantity(0.25)).toBe('1/4');
    expect(formatQuantity(0.75)).toBe('3/4');
    expect(formatQuantity(1 / 3)).toBe('1/3');
    expect(formatQuantity(2 / 3)).toBe('2/3');
  });

  it('formats mixed numbers', () => {
    expect(formatQuantity(1.5)).toBe('1 1/2');
    expect(formatQuantity(1 + 1 / 3)).toBe('1 1/3');
    expect(formatQuantity(2.25)).toBe('2 1/4');
  });

  it('formats whole numbers', () => {
    expect(formatQuantity(0)).toBe('0');
    expect(formatQuantity(2)).toBe('2');
    expect(formatQuantity(2.001)).toBe('2');
  });

  it('returns empty for null', () => {
    expect(formatQuantity(null)).toBe('');
    expect(formatQuantity(undefined)).toBe('');
  });
});

describe('scaleAndFormat', () => {
  it('scales and formats', () => {
    expect(scaleAndFormat(0.5, 2, 4)).toBe('1');
    expect(scaleAndFormat(1, 3, 1)).toBe('1/3');
  });

  it('leaves null quantities unchanged (empty display)', () => {
    expect(scaleAndFormat(null, 2, 4)).toBe('');
  });
});

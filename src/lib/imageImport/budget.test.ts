import {
  COMPRESSION_STEPS,
  decodedBase64Bytes,
  exceedsBudget,
  IMAGE_MAX_DECODED_BYTES,
  IMAGE_MAX_TOTAL_DECODED_BYTES,
  resizeForLongSide,
} from './budget';

function base64ForBytes(bytes: number): string {
  const groups = Math.floor(bytes / 3);
  const rem = bytes % 3;
  let out = 'A'.repeat(groups * 4);
  if (rem === 1) out += 'AA==';
  else if (rem === 2) out += 'AAA=';
  return out;
}

describe('image import budget', () => {
  it('keeps aspect, does not upscale, and skips unknown dimensions', () => {
    expect(resizeForLongSide(4000, 2000, 2000)).toEqual({ resize: { width: 2000 } });
    expect(resizeForLongSide(2000, 4000, 2000)).toEqual({ resize: { height: 2000 } });
    expect(resizeForLongSide(800, 600, 2000)).toBeNull();
    expect(resizeForLongSide(0, 4000, 2000)).toBeNull();
    expect(resizeForLongSide(Number.NaN, 10, 2000)).toBeNull();
  });

  it('counts decoded base64 bytes and the server budget', () => {
    expect(decodedBase64Bytes('')).toBe(0);
    expect(decodedBase64Bytes('AA==')).toBe(1);
    expect(decodedBase64Bytes('AAA=')).toBe(2);
    expect(decodedBase64Bytes('AAAA')).toBe(3);
    expect(decodedBase64Bytes(base64ForBytes(1_500_000))).toBe(1_500_000);
    expect(exceedsBudget([IMAGE_MAX_DECODED_BYTES])).toBe(false);
    expect(exceedsBudget([IMAGE_MAX_DECODED_BYTES + 1])).toBe(true);
    expect(exceedsBudget([1_450_000, 1_450_000])).toBe(false);
    expect(exceedsBudget([1_450_000, 1_450_001])).toBe(true);
    expect(IMAGE_MAX_TOTAL_DECODED_BYTES).toBe(2_900_000);
  });

  it('tries 2000/0.8, then 1600/0.7, then 1400/0.6', () => {
    expect(COMPRESSION_STEPS).toEqual([
      { longSide: 2000, quality: 0.8 },
      { longSide: 1600, quality: 0.7 },
      { longSide: 1400, quality: 0.6 },
    ]);
  });
});

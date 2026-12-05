/** Match the image-analyze server limits. Do not import the extractor package. */
export const IMAGE_MAX_DECODED_BYTES = 1_500_000;
export const IMAGE_MAX_TOTAL_DECODED_BYTES = 2_900_000;
export const IMAGE_MAX_COUNT = 4;

/** Try the largest long side first. Later steps only run when the budget fails. */
export const COMPRESSION_STEPS = [
  { longSide: 2000, quality: 0.8 },
  { longSide: 1600, quality: 0.7 },
  { longSide: 1400, quality: 0.6 },
] as const;

export type ResizeAction = { resize: { width: number } } | { resize: { height: number } };

/**
 * Long side at most `longSide`, aspect kept. A smaller image is not enlarged.
 * Unknown dimensions return null so the caller compresses without a resize.
 */
export function resizeForLongSide(width: number, height: number, longSide: number): ResizeAction | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!Number.isFinite(longSide) || longSide <= 0) return null;
  const longEdge = Math.max(width, height);
  if (longEdge <= longSide) return null;
  if (width >= height) return { resize: { width: longSide } };
  return { resize: { height: longSide } };
}

/** Decoded byte length of standard base64. Invalid padding is treated as the floor length. */
export function decodedBase64Bytes(data: string): number {
  const cleaned = data.replace(/\s+/g, '');
  if (cleaned.length === 0) return 0;
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad);
}

/** True when one page or the set exceeds the server body budget. */
export function exceedsBudget(sizes: readonly number[]): boolean {
  let total = 0;
  for (const size of sizes) {
    if (!Number.isFinite(size) || size < 0) return true;
    if (size > IMAGE_MAX_DECODED_BYTES) return true;
    total += size;
  }
  return total > IMAGE_MAX_TOTAL_DECODED_BYTES;
}

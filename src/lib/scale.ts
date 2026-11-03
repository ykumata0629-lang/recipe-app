/**
 * Scale ingredient quantities from base servings to target servings,
 * with friendly fraction display. Null quantities stay null (e.g. 「少々」/to taste).
 */

const FRACTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '0' },
  { value: 1 / 8, label: '1/8' },
  { value: 1 / 6, label: '1/6' },
  { value: 1 / 5, label: '1/5' },
  { value: 1 / 4, label: '1/4' },
  { value: 1 / 3, label: '1/3' },
  { value: 3 / 8, label: '3/8' },
  { value: 2 / 5, label: '2/5' },
  { value: 1 / 2, label: '1/2' },
  { value: 3 / 5, label: '3/5' },
  { value: 5 / 8, label: '5/8' },
  { value: 2 / 3, label: '2/3' },
  { value: 3 / 4, label: '3/4' },
  { value: 4 / 5, label: '4/5' },
  { value: 5 / 6, label: '5/6' },
  { value: 7 / 8, label: '7/8' },
  { value: 1, label: '1' },
];

const TOLERANCE = 0.02;

/**
 * Scale a quantity. Returns null when quantity is null/undefined.
 */
export function scaleQuantity(
  quantity: number | null | undefined,
  baseServings: number,
  targetServings: number,
): number | null {
  if (quantity == null) return null;
  if (!Number.isFinite(quantity)) return null;
  if (!Number.isFinite(baseServings) || baseServings <= 0) return quantity;
  if (!Number.isFinite(targetServings) || targetServings <= 0) return quantity;
  return quantity * (targetServings / baseServings);
}

/**
 * Format a number as a mixed number with common cooking fractions.
 * Examples: 0.5 -> "1/2", 0.25 -> "1/4", 1.333... -> "1 1/3", 1.5 -> "1 1/2"
 */
export function formatQuantity(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '';
  if (value === 0) return '0';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const whole = Math.floor(abs + 1e-9);
  let frac = abs - whole;

  // Snap near-integers
  if (frac < TOLERANCE) {
    return sign + String(whole);
  }
  if (1 - frac < TOLERANCE) {
    return sign + String(whole + 1);
  }

  let best = FRACTIONS[0];
  let bestDiff = Math.abs(frac - best.value);
  for (const f of FRACTIONS) {
    const d = Math.abs(frac - f.value);
    if (d < bestDiff) {
      best = f;
      bestDiff = d;
    }
  }

  if (bestDiff <= TOLERANCE || best.value === 0 || best.value === 1) {
    if (best.value === 0) return sign + String(whole);
    if (best.value === 1) return sign + String(whole + 1);
    if (whole === 0) return sign + best.label;
    return sign + `${whole} ${best.label}`;
  }

  // Fallback: trim trailing zeros
  const rounded = Math.round(abs * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded);
  return sign + text;
}

/**
 * Scale then format in one step. Empty string when quantity is null.
 */
export function scaleAndFormat(
  quantity: number | null | undefined,
  baseServings: number,
  targetServings: number,
): string {
  const scaled = scaleQuantity(quantity, baseServings, targetServings);
  return formatQuantity(scaled);
}

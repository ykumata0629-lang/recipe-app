/**
 * Positive decimal quantity. `0.5` and `1.5` are accepted.
 * A single comma is treated as a decimal point. `1e2`, `0.`, and `1.` are rejected.
 */
export function parseDecimalQuantity(raw: string): number | null {
  const text = raw.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Empty input is a null quantity. Anything else must be a positive decimal. */
export function commitDecimalQuantity(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  if (raw.trim() === '') return { ok: true, value: null };
  const value = parseDecimalQuantity(raw);
  if (value == null) return { ok: false };
  return { ok: true, value };
}

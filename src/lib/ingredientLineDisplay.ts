export type IngredientLineDisplay = {
  /** Quantity and unit. Null when both are blank. */
  amount: string | null;
  /** Prep note, shown even when an amount is present. */
  note: string | null;
  /** Shown only when the amount and the note are both blank. */
  missing: '分量不明' | null;
};

function trimmed(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

/**
 * Detail-screen amount. A blank quantity is not replaced with 適量.
 * The note stays visible beside a real amount.
 */
export function formatIngredientLine(input: {
  quantityLabel: string;
  unit?: string | null;
  note?: string | null;
}): IngredientLineDisplay {
  const amount = [trimmed(input.quantityLabel), trimmed(input.unit)].filter((part) => part !== '').join(' ') || null;
  const note = trimmed(input.note) || null;
  return {
    amount,
    note,
    missing: amount || note ? null : '分量不明',
  };
}

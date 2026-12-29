export type ShareIngredient = {
  name: string;
  quantityLabel: string;
  unit: string | null;
  note: string | null;
};

function piece(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

function ingredientLine(item: ShareIngredient): string {
  const amount = [piece(item.quantityLabel), piece(item.unit)].filter((part) => part !== '').join(' ');
  const note = piece(item.note);
  // Same rule as the detail screen: no amount and no note is shown as 分量不明.
  const missing = amount === '' && note === '' ? '分量不明' : '';
  const parts = [piece(item.name), amount, note, missing].filter((part) => part !== '');
  return `・${parts.join(' ')}`;
}

/**
 * Plain text for one recipe. Servings and amounts are the ones on screen.
 * An ingredient with no amount and no note is listed as 分量不明, like the detail screen.
 */
export function formatRecipeShareText(input: {
  title: string;
  servingsLabel: string;
  ingredients: readonly ShareIngredient[];
  steps: readonly string[];
  sourceUrl: string | null;
  /** Attribution shown on the detail screen for YouTube Data API rows. */
  attribution?: string | null;
}): string {
  const lines = [input.title.trim(), '', input.servingsLabel, '', '材料'];
  if (input.ingredients.length === 0) lines.push('なし');
  else for (const item of input.ingredients) lines.push(ingredientLine(item));
  lines.push('', '手順');
  if (input.steps.length === 0) lines.push('なし');
  else {
    input.steps.forEach((text, index) => {
      lines.push(`${index + 1}. ${text}`);
    });
  }
  const url = piece(input.sourceUrl);
  const attribution = piece(input.attribution);
  if (url || attribution) {
    lines.push('', '出典');
    if (attribution) lines.push(attribution);
    if (url) lines.push(url);
  }
  return lines.join('\n');
}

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
  const parts = [piece(item.name), amount, piece(item.note)].filter((part) => part !== '');
  return `・${parts.join(' ')}`;
}

/**
 * Plain text for one recipe. Servings and amounts are the ones on screen.
 * An ingredient with no amount is listed by name and note only.
 */
export function formatRecipeShareText(input: {
  title: string;
  servingsLabel: string;
  ingredients: readonly ShareIngredient[];
  steps: readonly string[];
  sourceUrl: string | null;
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
  if (url) lines.push('', '出典', url);
  return lines.join('\n');
}

import { parseIngredientLine, type ParsedIngredient } from './ingredientLine';
import { foldAsciiWidth } from '../text/normalize';

export type ParsedDescription = {
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
  /** Parenthetical 「（2人分）」/「(4 servings)」 only, and only when a single number is found. */
  servings: number | null;
};

const INGREDIENT_LABELS = ['ingredients', 'ingredient', '材料', '食材'];
const STEP_LABELS = [
  'how to make',
  'instructions',
  'instruction',
  'directions',
  'direction',
  'steps',
  'step',
  'method',
  '作り方',
  '調理手順',
  '調理方法',
  '手順',
];
const OTHER_LABELS = [
  'ポイント',
  'コツ',
  '注意',
  '備考',
  '栄養成分',
  '栄養',
  'tips',
  'notes',
  'note',
  'nutrition',
];

type SectionKind = 'ingredients' | 'steps' | 'other';

function headerCore(line: string): string {
  let s = foldAsciiWidth(line).trim();
  s = s.replace(/^[\s\-–—・●○■□▶►★☆※*]+/, '');
  s = s.replace(/[【】[\]「」『』＜＞<>]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function matchesLabel(core: string, label: string): boolean {
  const src = /[a-z]/i.test(label) ? core.toLowerCase() : core;
  const lab = label.toLowerCase();
  if (src === lab) return true;
  if (!src.startsWith(lab)) return false;
  const rest = src.slice(lab.length).trim();
  if (!rest) return true;
  if (/^[:：]$/.test(rest)) return true;
  if (/^[（(][^）)]{0,40}[）)]$/.test(rest)) return true;
  if (/^[:：]\s*[（(][^）)]{0,40}[）)]$/.test(rest)) return true;
  return false;
}

function classifyHeader(line: string): SectionKind | null {
  const core = headerCore(line);
  if (!core || core.length > 40) return null;
  if (INGREDIENT_LABELS.some((label) => matchesLabel(core, label))) return 'ingredients';
  if (STEP_LABELS.some((label) => matchesLabel(core, label))) return 'steps';
  if (OTHER_LABELS.some((label) => matchesLabel(core, label))) return 'other';
  return null;
}

function isTimestampOnly(line: string): boolean {
  return /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/.test(line.trim());
}

function isHashtagLine(line: string): boolean {
  const parts = line.trim().split(/\s+/);
  return parts.length > 0 && parts.every((part) => /^[#＃][^\s#＃]+$/.test(part));
}

function isLinkLine(line: string): boolean {
  return /https?:\/\/|www\./i.test(line);
}

export function stripStepNumber(line: string): string {
  let s = foldAsciiWidth(line).trim();
  s = s.replace(/^[・●○■□▶►★☆※*-]\s*/, '');
  s = s.replace(/^(?:step|手順)\s*\d+\s*[:：.．、)）\-–—]\s*/i, '');
  s = s.replace(/^[（(]?\d+[）).．、:：\-–—]\s*/, '');
  const circled = '①②③④⑤⑥⑦⑧⑨⑩';
  if (s.length > 0 && circled.includes(s[0])) {
    s = s.slice(1).trim();
  }
  return s.trim();
}

/**
 * Parenthetical servings only: （2人分） or (4 servings).
 * A range, 約, or two different numbers => null. Bare 「2人分」 without parentheses is ignored.
 */
export function unambiguousServingsFromTexts(texts: readonly string[]): number | null {
  const found = new Set<number>();
  let ambiguous = false;

  for (const text of texts) {
    const norm = foldAsciiWidth(text);
    for (const match of norm.matchAll(/[（(]([^）)]{0,80})[）)]/g)) {
      const inner = match[1].trim();
      if (!/(人分|servings?)/i.test(inner)) continue;
      if (/(約|およそ|about|approx)/i.test(inner) || /\d\s*[-~〜～]\s*\d/.test(inner) || /\d\s+to\s+\d/i.test(inner)) {
        ambiguous = true;
        continue;
      }
      const exact = inner.match(/^(\d+)\s*(?:人分|servings?)$/i);
      if (!exact) {
        ambiguous = true;
        continue;
      }
      const n = Number(exact[1]);
      if (!Number.isInteger(n) || n <= 0 || n > 500) {
        ambiguous = true;
        continue;
      }
      found.add(n);
    }
  }

  if (ambiguous || found.size !== 1) return null;
  return [...found][0];
}

/**
 * Conservative description parser.
 * Ingredient and step lines are taken only after a recognized header, and only until
 * the next header, a blank-run (two blank lines), a link, a hashtag line, or a timestamp-only line.
 * If a section header is missing, that list stays empty — lines are not guessed.
 */
export function parseRecipeDescription(description: string): ParsedDescription {
  const lines = description.replace(/\r\n/g, '\n').split('\n');
  let mode: SectionKind | null = null;
  let blankStreak = 0;
  const ingredients: ParsedIngredient[] = [];
  const steps: { text: string }[] = [];

  for (const original of lines) {
    const trimmed = original.trim();
    if (!trimmed) {
      blankStreak += 1;
      if (mode && blankStreak >= 2) mode = null;
      continue;
    }
    blankStreak = 0;

    const header = classifyHeader(trimmed);
    if (header) {
      mode = header === 'other' ? null : header;
      continue;
    }
    if (!mode) continue;
    if (trimmed.length > 180 || isLinkLine(trimmed) || isHashtagLine(trimmed) || isTimestampOnly(trimmed)) {
      mode = null;
      continue;
    }
    if (/^[-─=＝*_]{3,}$/.test(trimmed)) continue;
    if (/^[（(]\s*\d+\s*(?:人分|servings?)\s*[）)]$/i.test(foldAsciiWidth(trimmed))) continue;

    if (mode === 'ingredients') {
      const parsed = parseIngredientLine(trimmed);
      if (parsed) ingredients.push(parsed);
      continue;
    }

    const text = stripStepNumber(trimmed);
    if (text) steps.push({ text });
  }

  return {
    ingredients,
    steps,
    servings: unambiguousServingsFromTexts([description]),
  };
}

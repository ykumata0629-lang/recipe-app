import { foldAsciiWidth } from '../text/normalize';

export type ParsedIngredient = {
  name: string;
  quantity: number | null;
  unit: string | null;
  /** Uncertain amount phrase (少々, a range, …). Null when the amount was parsed or absent. */
  note: string | null;
  raw: string;
};

const QTY = String.raw`(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)`;
const EN_UNIT = String.raw`(?:tbsp|tsp|tablespoons?|teaspoons?|cups?|g|kg|mg|ml|l|oz|lb|cloves?|slices?|pieces?)`;
const JP_UNIT = String.raw`(?:g|kg|mg|ml|cc|l|個|本|枚|片|杯|合|大さじ|小さじ|カップ|玉|袋|缶|パック)`;
const RANGE_UNIT = String.raw`(?:tbsp|tsp|tablespoons?|teaspoons?|cups?|g|kg|mg|ml|l|cc|個|本|枚|片|杯|大さじ|小さじ|カップ)?`;

const RANGE_RE = new RegExp(
  String.raw`(\d+(?:\.\d+)?|\d+\/\d+)\s*[-~〜～]\s*(\d+(?:\.\d+)?|\d+\/\d+)\s*${RANGE_UNIT}`,
  'i',
);
const WORD_RE =
  /少々|適量|お好みで|お好み|適宜|適当|ひとつまみ|ひとかけ|to taste|as needed|a pinch of|a pinch|pinch/i;
const APPROX_RE = new RegExp(
  String.raw`(?:約|およそ|about|approx(?:oximately)?)\s*\d+(?:\.\d+)?\s*${RANGE_UNIT}`,
  'i',
);

function stripBullet(line: string): string {
  return line.replace(/^(?:[-*・●○■□▶►★☆※]|\d+[.)）、])\s*/, '').trim();
}

function parseQtyToken(token: string): number | null {
  const mixed = token.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (mixed) {
    const denom = Number(mixed[3]);
    if (denom === 0) return null;
    return Number(mixed[1]) + Number(mixed[2]) / denom;
  }
  const frac = token.match(/^(\d+)\/(\d+)$/);
  if (frac) {
    const denom = Number(frac[2]);
    if (denom === 0) return null;
    return Number(frac[1]) / denom;
  }
  const n = Number(token);
  return Number.isFinite(n) ? n : null;
}

function plausibleName(name: string): boolean {
  return /[A-Za-z\u3040-\u30ff\u3400-\u9fff]/.test(name);
}

function cleanName(name: string): string {
  return name.replace(/[、,，]/g, ' ').replace(/\s+/g, ' ').trim();
}

function splitUncertain(work: string): { name: string; note: string } | null {
  const range = work.match(RANGE_RE);
  const approx = work.match(APPROX_RE);
  const word = work.match(WORD_RE);
  const match = range ?? approx ?? word;
  if (!match || match.index == null) return null;
  const note = match[0].trim();
  const name = cleanName(`${work.slice(0, match.index)} ${work.slice(match.index + match[0].length)}`);
  return { name: name || cleanName(work), note };
}

function fromCertain(name: string, qtyRaw: string, unit: string | undefined, raw: string): ParsedIngredient | null {
  const quantity = parseQtyToken(qtyRaw.trim());
  const cleaned = cleanName(name);
  if (quantity == null || !plausibleName(cleaned)) return null;
  return {
    name: cleaned,
    quantity,
    unit: unit ? unit : null,
    note: null,
    raw,
  };
}

/**
 * Conservative ingredient line parser.
 * Ranges, 少々, 適量, and approximations keep quantity null and preserve `raw`.
 * Returns null for bullets-only lines and bare group labels.
 */
export function parseIngredientLine(line: string): ParsedIngredient | null {
  const raw = line.trim();
  if (!raw) return null;
  const work = stripBullet(foldAsciiWidth(raw));
  if (!work) return null;
  // Long lines never occur in a real ingredient. Skip the ambiguous regexes
  // so a repeated "1 " or an unfinished fraction cannot backtrack.
  if (work.length > 400) {
    const head = cleanName(work.slice(0, 80));
    if (!plausibleName(head)) return null;
    return { name: head, quantity: null, unit: null, note: null, raw };
  }

  if (
    /^[（(\[【<＜「『][^）)\]】>＞」』]{1,24}[）)\]】>＞」』]$/.test(work) &&
    !/\d/.test(work)
  ) {
    return null;
  }

  const uncertain = splitUncertain(work);
  if (uncertain) {
    const name = plausibleName(uncertain.name) ? uncertain.name : raw;
    return {
      name,
      quantity: null,
      unit: null,
      note: uncertain.note,
      raw,
    };
  }

  if (/^\d/.test(work)) {
    const en = work.match(new RegExp(`^${QTY}\\s*(${EN_UNIT})?\\s+(.+)$`, 'i'));
    if (en) {
      const parsed = fromCertain(en[3], en[1], en[2], raw);
      if (parsed) return parsed;
    }
    const prefix = work.match(new RegExp(`^(大さじ|小さじ|カップ)\\s*${QTY}\\s+(.+)$`, 'i'));
    if (prefix) {
      const parsed = fromCertain(prefix[3], prefix[2], prefix[1], raw);
      if (parsed) return parsed;
    }
  }

  const unitFirst = work.match(new RegExp(`^(.+?)\\s*(大さじ|小さじ|カップ)\\s*${QTY}$`, 'i'));
  if (unitFirst) {
    const parsed = fromCertain(unitFirst[1], unitFirst[3], unitFirst[2], raw);
    if (parsed) return parsed;
  }

  const jp = work.match(new RegExp(`^(.+?)\\s*${QTY}\\s*(${JP_UNIT})?$`, 'i'));
  if (jp) {
    const parsed = fromCertain(jp[1], jp[2], jp[3], raw);
    if (parsed) return parsed;
  }

  if (!plausibleName(work)) return null;
  return {
    name: cleanName(work),
    quantity: null,
    unit: null,
    note: null,
    raw,
  };
}

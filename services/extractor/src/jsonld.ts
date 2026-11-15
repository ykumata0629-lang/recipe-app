import {
  parseRecipeDescription,
  stripStepNumber,
  type ParsedDescription,
} from '../shared-generated/parse/description';
import { parseIngredientLine, type ParsedIngredient } from '../shared-generated/parse/ingredientLine';

export type JsonLdRecipe = {
  title: string;
  description: string | null;
  servings: number | null;
  totalMinutes: number | null;
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
};

const MAX_LDJSON_CANDIDATES = 20;
const MAX_LDJSON_BLOCK = 500_000;
const MAX_SCRIPT_ATTRS = 4096;

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Same result as `.replace(/<[^>]+>/g, ' ')`, in linear time. The regex
 * rescans to the end of the input from every `<` that has no closing `>`.
 */
function replaceTagsWithSpace(value: string): string {
  let out = '';
  let from = 0;
  let i = value.indexOf('<');
  while (i !== -1) {
    const close = value.indexOf('>', i + 1);
    // No `>` after this `<` means no later `<` can close either.
    if (close === -1) break;
    if (close === i + 1) {
      i = value.indexOf('<', i + 1);
      continue;
    }
    out += value.slice(from, i) + ' ';
    from = close + 1;
    i = value.indexOf('<', from);
  }
  return out + value.slice(from);
}

/**
 * Same result as `.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ')`,
 * in linear time. Each maximal run of spaces and tabs is visited once.
 */
function collapseHorizontalSpace(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch !== ' ' && ch !== '\t') {
      out += ch;
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < value.length && (value[end] === ' ' || value[end] === '\t')) end += 1;
    if (value[end] !== '\n') out += end - i >= 2 ? ' ' : ch;
    i = end;
  }
  return out;
}

function stripTags(value: string): string {
  const withBreaks = decodeEntities(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n');
  return collapseHorizontalSpace(replaceTagsWithSpace(withBreaks)).trim();
}

function isRecipeType(value: unknown): boolean {
  const types = Array.isArray(value) ? value : [value];
  return types.some((type) => {
    if (typeof type !== 'string') return false;
    return type === 'Recipe' || type.endsWith('/Recipe');
  });
}

function collectRecipes(node: unknown, acc: Record<string, unknown>[], depth: number): void {
  if (depth > 8 || node == null) return;
  if (Array.isArray(node)) {
    for (const item of node) collectRecipes(item, acc, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (isRecipeType(obj['@type'])) acc.push(obj);
  if ('@graph' in obj) collectRecipes(obj['@graph'], acc, depth + 1);
  if ('mainEntity' in obj) collectRecipes(obj.mainEntity, acc, depth + 1);
}

function asLines(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\r?\n/);
  if (Array.isArray(value)) {
    return value.flatMap((item) => (typeof item === 'string' ? item.split(/\r?\n/) : []));
  }
  return [];
}

function ingredientsFrom(value: unknown): ParsedIngredient[] {
  const out: ParsedIngredient[] = [];
  for (const line of asLines(value)) {
    const trimmed = stripTags(line);
    if (!trimmed) continue;
    const parsed = parseIngredientLine(trimmed);
    if (parsed) out.push(parsed);
  }
  return out;
}

function stepsFrom(value: unknown): { text: string }[] {
  const out: { text: string }[] = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') {
      for (const line of stripTags(node).split(/\n+/)) {
        const text = stripStepNumber(line);
        if (text) out.push({ text });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (typeof obj.text === 'string') {
        visit(obj.text);
        return;
      }
      if (obj.itemListElement != null) {
        visit(obj.itemListElement);
      }
    }
  };
  visit(value);
  return out;
}

function parseYield(value: unknown): number | null {
  const parts: string[] = [];
  const push = (item: unknown) => {
    if (typeof item === 'number' && Number.isFinite(item)) parts.push(String(item));
    else if (typeof item === 'string') parts.push(item.trim());
  };
  if (Array.isArray(value)) value.forEach(push);
  else push(value);
  const text = parts.join(' ').trim();
  if (!text) return null;
  if (/\d\s*[-~〜～]\s*\d/.test(text) || /(約|about|approx)/i.test(text)) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n > 0 && n <= 500 ? n : null;
  }
  const match = text.match(/^(?:serves\s+)?(\d+)\s*(?:人分|人前|servings?)?$/i);
  if (!match) return null;
  const n = Number(match[1]);
  return n > 0 && n <= 500 ? n : null;
}

function parseDurationMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = days * 24 * 60 + hours * 60 + minutes + (seconds >= 30 ? 1 : 0);
  return total > 0 ? total : null;
}

function recipeFromObject(obj: Record<string, unknown>): JsonLdRecipe | null {
  if (typeof obj.name !== 'string') return null;
  const title = stripTags(obj.name);
  if (!title) return null;
  const description =
    typeof obj.description === 'string'
      ? stripTags(obj.description).replace(/\s+/g, ' ').trim() || null
      : null;
  return {
    title,
    description,
    servings: parseYield(obj.recipeYield),
    totalMinutes: parseDurationMinutes(obj.totalTime),
    ingredients: ingredientsFrom(obj.recipeIngredient),
    steps: stepsFrom(obj.recipeInstructions),
  };
}

const LD_JSON_MIME = 'application/ld+json';

/** Fold A-Z only. Other characters, including İ, keep their code and length. */
function foldAscii(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isAsciiWs(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
}

function startsWithAsciiCi(value: string, index: number, needleLower: string): boolean {
  if (index < 0 || index + needleLower.length > value.length) return false;
  for (let i = 0; i < needleLower.length; i++) {
    if (foldAscii(value.charCodeAt(index + i)) !== needleLower.charCodeAt(i)) return false;
  }
  return true;
}

/** Case-insensitive for ASCII letters. Indexes refer to the original string. */
function indexOfAsciiCi(haystack: string, needleLower: string, from: number): number {
  const start = from > 0 ? from : 0;
  const last = haystack.length - needleLower.length;
  for (let i = start; i <= last; i++) {
    if (startsWithAsciiCi(haystack, i, needleLower)) return i;
  }
  return -1;
}

function isAttrNameChar(code: number): boolean {
  if (isAsciiWs(code)) return false;
  return code !== 34 && code !== 39 && code !== 60 && code !== 61 && code !== 62 && code !== 47;
}

function isScriptNameChar(code: number): boolean {
  const folded = foldAscii(code);
  return (folded >= 48 && folded <= 57) || (folded >= 97 && folded <= 122) || folded === 95;
}

/** application/ld+json, optionally followed by MIME parameters. */
function mimeIsLdJson(value: string): boolean {
  let i = 0;
  while (i < value.length && isAsciiWs(value.charCodeAt(i))) i++;
  if (!startsWithAsciiCi(value, i, LD_JSON_MIME)) return false;
  i += LD_JSON_MIME.length;
  while (i < value.length && isAsciiWs(value.charCodeAt(i))) i++;
  return i >= value.length || value.charCodeAt(i) === 59;
}

function readAttrValue(attrs: string, start: number): { value: string; next: number } | null {
  let j = start;
  while (j < attrs.length && isAsciiWs(attrs.charCodeAt(j))) j++;
  if (j >= attrs.length) return null;
  const quote = attrs[j];
  if (quote === '"' || quote === "'") {
    const end = attrs.indexOf(quote, j + 1);
    if (end < 0) return { value: attrs.slice(j + 1), next: attrs.length };
    return { value: attrs.slice(j + 1, end), next: end + 1 };
  }
  const valueStart = j;
  while (j < attrs.length) {
    const code = attrs.charCodeAt(j);
    if (isAsciiWs(code) || code === 60 || code === 62) break;
    j++;
  }
  return { value: attrs.slice(valueStart, j), next: j };
}

/** True when the opening tag declares type=application/ld+json. Bounded scan. */
function attrsDeclareLdJson(attrs: string): boolean {
  const slice = attrs.length > MAX_SCRIPT_ATTRS ? attrs.slice(0, MAX_SCRIPT_ATTRS) : attrs;
  let from = 0;
  while (from < slice.length) {
    const at = indexOfAsciiCi(slice, 'type', from);
    if (at < 0) return false;
    const prev = at === 0 ? 32 : slice.charCodeAt(at - 1);
    const nextCode = at + 4 < slice.length ? slice.charCodeAt(at + 4) : 32;
    if (isAttrNameChar(prev) || isAttrNameChar(nextCode)) {
      from = at + 4;
      continue;
    }
    let j = at + 4;
    while (j < slice.length && isAsciiWs(slice.charCodeAt(j))) j++;
    if (slice.charCodeAt(j) !== 61) {
      from = at + 4;
      continue;
    }
    const read = readAttrValue(slice, j + 1);
    if (!read) return false;
    if (mimeIsLdJson(read.value)) return true;
    from = read.next;
  }
  return false;
}

/**
 * Find script bodies without copying or case-folding the document.
 * An unclosed tag stops the scan.
 * Only application/ld+json blocks count toward the candidate cap.
 * The script text is parsed as raw JSON. Entities are decoded later, on fields.
 */
function recipesInHtml(html: string): JsonLdRecipe[] {
  const recipes: Record<string, unknown>[] = [];
  const openTag = '<script';
  const closeTag = '</script>';
  let cursor = 0;
  let candidates = 0;
  while (cursor < html.length) {
    const start = indexOfAsciiCi(html, openTag, cursor);
    if (start < 0) break;
    const afterName = start + openTag.length;
    const boundary = html.charCodeAt(afterName);
    if (Number.isFinite(boundary) && isScriptNameChar(boundary)) {
      cursor = afterName;
      continue;
    }
    const gt = html.indexOf('>', afterName);
    if (gt < 0) break;
    const contentStart = gt + 1;
    const close = indexOfAsciiCi(html, closeTag, contentStart);
    if (close < 0) break;
    cursor = close + closeTag.length;
    const attrs = html.slice(afterName, gt);
    if (!attrsDeclareLdJson(attrs)) continue;
    candidates += 1;
    if (candidates > MAX_LDJSON_CANDIDATES) break;
    const raw = html.slice(contentStart, close);
    if (raw.length > MAX_LDJSON_BLOCK) continue;
    try {
      const parsed = JSON.parse(raw.trim()) as unknown;
      collectRecipes(parsed, recipes, 0);
    } catch {
      // Ignore malformed blocks.
    }
  }
  const mapped: JsonLdRecipe[] = [];
  for (const recipe of recipes) {
    const item = recipeFromObject(recipe);
    if (item) mapped.push(item);
  }
  return mapped;
}

/** Every schema.org Recipe in JSON-LD, in document order. They are not merged. */
export function parseJsonLdRecipes(html: string): JsonLdRecipe[] {
  return recipesInHtml(html);
}

/** First schema.org Recipe from JSON-LD script tags. No network. */
export function parseJsonLdRecipe(html: string): JsonLdRecipe | null {
  return recipesInHtml(html)[0] ?? null;
}

/** Re-export so callers can run the same conservative text parser on a description. */
export function parseDescriptionText(description: string): ParsedDescription {
  return parseRecipeDescription(description);
}

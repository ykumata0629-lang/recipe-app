/**
 * Wire format for POST /recipe-chat, shared by the app and the extractor.
 * Pure: no I/O, no platform APIs.
 *
 * The app sends the current recipe and the conversation so far. The server
 * keeps nothing between requests. The reply is a short text and, when the
 * model proposes an edit, the whole revised recipe. The app shows the
 * difference and only an explicit tap moves it into the editor.
 */

export type ChatIngredient = {
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
};

/** The parts of a recipe the assistant may read and change. Notes, tags, image, and URL are not sent. */
export type ChatRecipe = {
  title: string;
  description: string | null;
  /** null when the count is unknown. */
  servings: number | null;
  totalMinutes: number | null;
  ingredients: ChatIngredient[];
  steps: string[];
};

export type ChatRole = 'user' | 'assistant';

export type ChatMessage = { role: ChatRole; text: string };

export type RecipeChatRequest = {
  geminiConsent: true;
  recipe: ChatRecipe;
  messages: ChatMessage[];
};

export type RecipeChatReply = {
  ok: true;
  reply: string;
  /** Present only when the assistant proposes a change. */
  proposal: ChatRecipe | null;
};

export const CHAT_LIMITS = {
  titleChars: 200,
  descriptionChars: 1000,
  ingredientCount: 60,
  ingredientNameChars: 100,
  unitChars: 30,
  noteChars: 200,
  stepCount: 40,
  stepChars: 500,
  /** Turns kept in one request, counting both sides. The app drops the oldest. */
  messageCount: 20,
  messageChars: 1000,
  replyChars: 2000,
  servingsMax: 100,
  minutesMax: 24 * 60,
  quantityMax: 100000,
} as const;

/** Upper bound for the JSON request body. Worst case of the limits above in UTF-8 fits under it. */
export const CHAT_MAX_BODY_BYTES = 256 * 1024;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > max) return null;
  return trimmed;
}

function optionalText(value: unknown, max: number): { ok: true; value: string | null } | { ok: false } {
  if (value == null) return { ok: true, value: null };
  const out = text(value, max);
  if (out == null) return { ok: false };
  return { ok: true, value: out === '' ? null : out };
}

function positiveNumber(
  value: unknown,
  max: number,
  integer: boolean,
): { ok: true; value: number | null } | { ok: false } {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) return { ok: false };
  if (integer && !Number.isInteger(value)) return { ok: false };
  return { ok: true, value };
}

/**
 * Strict check of a recipe from either side of the wire.
 * Returns null for anything out of shape or over a limit. Blank ingredient
 * names and blank steps are dropped, not rejected.
 */
export function parseChatRecipe(value: unknown): ChatRecipe | null {
  const raw = record(value);
  if (!raw) return null;
  const title = text(raw.title, CHAT_LIMITS.titleChars);
  if (title == null || title === '') return null;
  const description = optionalText(raw.description, CHAT_LIMITS.descriptionChars);
  if (!description.ok) return null;
  const servings = positiveNumber(raw.servings, CHAT_LIMITS.servingsMax, false);
  if (!servings.ok) return null;
  const minutes = positiveNumber(raw.totalMinutes, CHAT_LIMITS.minutesMax, true);
  if (!minutes.ok) return null;

  if (!Array.isArray(raw.ingredients) || raw.ingredients.length > CHAT_LIMITS.ingredientCount) return null;
  const ingredients: ChatIngredient[] = [];
  for (const item of raw.ingredients) {
    const row = record(item);
    if (!row) return null;
    const name = text(row.name, CHAT_LIMITS.ingredientNameChars);
    if (name == null) return null;
    const quantity = positiveNumber(row.quantity, CHAT_LIMITS.quantityMax, false);
    const unit = optionalText(row.unit, CHAT_LIMITS.unitChars);
    const note = optionalText(row.note, CHAT_LIMITS.noteChars);
    if (!quantity.ok || !unit.ok || !note.ok) return null;
    if (name === '') continue;
    ingredients.push({ name, quantity: quantity.value, unit: unit.value, note: note.value });
  }

  if (!Array.isArray(raw.steps) || raw.steps.length > CHAT_LIMITS.stepCount) return null;
  const steps: string[] = [];
  for (const item of raw.steps) {
    const step = text(item, CHAT_LIMITS.stepChars);
    if (step == null) return null;
    if (step !== '') steps.push(step);
  }

  return {
    title,
    description: description.value,
    servings: servings.value,
    totalMinutes: minutes.value,
    ingredients,
    steps,
  };
}

/** Conversation check. Must be non-empty, alternate freely, and end with a user turn. */
export function parseChatMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > CHAT_LIMITS.messageCount) return null;
  const out: ChatMessage[] = [];
  for (const item of value) {
    const row = record(item);
    if (!row || (row.role !== 'user' && row.role !== 'assistant')) return null;
    const body = text(row.text, row.role === 'user' ? CHAT_LIMITS.messageChars : CHAT_LIMITS.replyChars);
    if (body == null || body === '') return null;
    out.push({ role: row.role, text: body });
  }
  if (out[out.length - 1]?.role !== 'user') return null;
  return out;
}

/** Oldest turns dropped so the request fits; the result still starts with a user turn. */
export function trimChatHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  let kept = messages.slice(-CHAT_LIMITS.messageCount);
  while (kept.length > 0 && kept[0]?.role !== 'user') kept = kept.slice(1);
  return kept;
}

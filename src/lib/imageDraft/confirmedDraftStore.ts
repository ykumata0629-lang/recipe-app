import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';

/**
 * Ephemeral in-memory handoff from photo review to the editor.
 * Not a route param and not a database row. No image bytes.
 */
export type ConfirmedImageDraftSession = {
  id: string;
  title: string;
  servings: number | null;
  servingsText: string | null;
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
  /** Printed uncertain notes. Shown on the editor, not sent as an image. */
  uncertain: string[];
  batchId: string;
  modelId: string | null;
  createdAtIso: string;
};

export type ConfirmedImageDraftInput = Omit<ConfirmedImageDraftSession, 'id'>;

const sessions = new Map<string, ConfirmedImageDraftSession>();

let seq = 0;

function nextId(): string {
  seq += 1;
  return `p${seq.toString(36)}`;
}

/** A new confirmed draft replaces any session still sitting in memory. */
export function putConfirmedImageDraft(input: ConfirmedImageDraftInput): string {
  sessions.clear();
  const id = nextId();
  sessions.set(id, { ...input, id });
  return id;
}

export function readConfirmedImageDraft(id: string): ConfirmedImageDraftSession | null {
  return sessions.get(id) ?? null;
}

export function clearConfirmedImageDraft(id: string): void {
  sessions.delete(id);
}

export function clearAllConfirmedImageDrafts(): void {
  sessions.clear();
}

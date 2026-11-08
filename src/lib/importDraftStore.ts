import type { ExtractedDraft } from '@/src/shared/extract/types';

export type ImportSessionKind = 'draft' | 'url-only';

/** In-memory handoff from the import screen to the editor. Not a route param. */
export type ImportSession = {
  id: string;
  sourceUrl: string;
  drafts: ExtractedDraft[];
  notice: string | null;
  recipeId: string | null;
  kind: ImportSessionKind;
};

const sessions = new Map<string, ImportSession>();

let seq = 0;

function nextId(): string {
  seq += 1;
  return `d${seq.toString(36)}`;
}

/** A new import replaces any session still sitting in memory. */
export function putImportSession(input: Omit<ImportSession, 'id'>): string {
  sessions.clear();
  const id = nextId();
  sessions.set(id, { ...input, id });
  return id;
}

export function readImportSession(id: string): ImportSession | null {
  return sessions.get(id) ?? null;
}

export function clearImportSession(id: string): void {
  sessions.delete(id);
}

export function clearAllImportDrafts(): void {
  sessions.clear();
}

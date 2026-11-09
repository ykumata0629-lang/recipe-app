import type { provenanceForSave, RecipeDraftInput } from './reviewState';

export type ConfirmedVideoDraftLabel = 'synthetic' | 'production';

/**
 * Ephemeral in-memory handoff from video review to the editor.
 * Not a route param and not a database row.
 */
export type ConfirmedVideoDraftSession = {
  id: string;
  draftFingerprint: string;
  recipeDraft: RecipeDraftInput;
  provenance: ReturnType<typeof provenanceForSave>;
  sourceUrl: string | null;
  /**
   * YouTube video id for a gemini_video save. Null when the handoff has no
   * video source. Not an API column by itself.
   */
  videoId: string | null;
  /** Model id may be null until the caller knows which model produced the draft. */
  modelId: string | null;
  /** Copied from review video provenance `retrievedAt`. Null without a video source. */
  fetchedAt: string | null;
  createdAtIso: string;
  label: ConfirmedVideoDraftLabel;
};

export type ConfirmedVideoDraftInput = Omit<ConfirmedVideoDraftSession, 'id'>;

const sessions = new Map<string, ConfirmedVideoDraftSession>();

let seq = 0;

function nextId(): string {
  seq += 1;
  return `v${seq.toString(36)}`;
}

/** A new confirmed draft replaces any session still sitting in memory. */
export function putConfirmedVideoDraft(input: ConfirmedVideoDraftInput): string {
  sessions.clear();
  const id = nextId();
  sessions.set(id, { ...input, id });
  return id;
}

export function readConfirmedVideoDraft(id: string): ConfirmedVideoDraftSession | null {
  return sessions.get(id) ?? null;
}

export function clearConfirmedVideoDraft(id: string): void {
  sessions.delete(id);
}

export function clearAllConfirmedVideoDrafts(): void {
  sessions.clear();
}

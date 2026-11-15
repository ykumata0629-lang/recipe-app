import type { ChatRecipe } from '@/src/shared/chat/recipeChat';

/**
 * In-memory handoff from the chat screen to the editor. Not a route param and
 * never written to disk. One at a time: a new handoff replaces the old one.
 */
export type ChatDraft = {
  id: string;
  recipeId: string;
  proposal: ChatRecipe;
  /**
   * The recipe held YouTube API data when the chat opened. The editor asks
   * before saving even if that data expired (and was purged) in the meantime.
   */
  fromYoutube: boolean;
};

const drafts = new Map<string, ChatDraft>();
let seq = 0;

export function putChatDraft(input: Omit<ChatDraft, 'id'>): string {
  drafts.clear();
  seq += 1;
  const id = `c${seq.toString(36)}`;
  drafts.set(id, { ...input, id });
  return id;
}

export function readChatDraft(id: string): ChatDraft | null {
  return drafts.get(id) ?? null;
}

export function clearChatDraft(id: string): void {
  drafts.delete(id);
}

export function clearAllChatDrafts(): void {
  drafts.clear();
}

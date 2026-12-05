import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';
import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';

import type { ImageRecipeDraft } from './imageImport/types';

/** SecureStore key. Alphanumeric, ".", "-", and "_" only. Not a secret. */
export const IMAGE_ANALYZE_SESSION_KEY = 'image_analyze_session';

export type ImageAnalyzeSession = {
  handle: string;
  issuedAtIso: string;
  role: 'primary' | 'fallback';
  modelId: string;
  pageCount: number;
  fallbackUsed: boolean;
  status: 'in_progress' | 'completed';
  /** SHA-256 of the extractor token that minted the handle. Not the token. */
  tokenHash?: string;
  /**
   * Memory only. Set when this process opens the completed result.
   * Not written to SecureStore, so a process restart protects the result again.
   */
  opened?: boolean;
  /** Text drafts only. Present after a completed status. Never image bytes. */
  recipes?: ImageRecipeDraft[];
};

let current: ImageAnalyzeSession | null = null;
let revision = 0;
let tail: Promise<void> = Promise.resolve();
let suppressHydrate = false;

function enqueue(task: () => Promise<void>): void {
  tail = tail.then(task, task).then(
    () => undefined,
    () => undefined,
  );
}

export function flushImageAnalyzeSessionStore(): Promise<void> {
  return tail;
}

function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function copyRecipe(recipe: ImageRecipeDraft): ImageRecipeDraft {
  return {
    title: recipe.title,
    servingsText: recipe.servingsText,
    servings: recipe.servings,
    ingredients: recipe.ingredients.map((item) => ({
      name: item.name,
      amountText: item.amountText,
      group: item.group,
      note: item.note,
      imageIndex: item.imageIndex,
    })),
    steps: recipe.steps.map((step) => ({
      heading: step.heading,
      text: step.text,
      imageIndex: step.imageIndex,
    })),
    uncertain: recipe.uncertain.slice(),
  };
}

function copySession(session: ImageAnalyzeSession): ImageAnalyzeSession {
  return {
    handle: session.handle,
    issuedAtIso: session.issuedAtIso,
    role: session.role,
    modelId: session.modelId,
    pageCount: session.pageCount,
    fallbackUsed: session.fallbackUsed,
    status: session.status,
    ...(session.tokenHash ? { tokenHash: session.tokenHash } : {}),
    ...(session.opened ? { opened: true } : {}),
    ...(session.recipes ? { recipes: session.recipes.map(copyRecipe) } : {}),
  };
}

function compactRecord(session: ImageAnalyzeSession): Record<string, unknown> {
  const snapshot = copySession(session);
  return {
    handle: snapshot.handle,
    issuedAtIso: snapshot.issuedAtIso,
    role: snapshot.role,
    modelId: snapshot.modelId,
    pageCount: snapshot.pageCount,
    fallbackUsed: snapshot.fallbackUsed,
    status: snapshot.status,
    ...(snapshot.tokenHash ? { tokenHash: snapshot.tokenHash } : {}),
    ...(snapshot.recipes ? { recipes: snapshot.recipes } : {}),
  };
}

async function deleteStored(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await secureDelete(IMAGE_ANALYZE_SESSION_KEY);
      const still = await secureGet(IMAGE_ANALYZE_SESSION_KEY);
      if (still == null || still === '') return true;
    } catch {
      // The record can contain a handle. Do not log it.
    }
  }
  return false;
}

function persistSnapshot(rev: number, snapshot: ImageAnalyzeSession): void {
  enqueue(async () => {
    if (revision !== rev) return;
    if (!isImageSessionKept(snapshot, Date.now())) {
      const removed = await deleteStored();
      if (!removed && revision === rev) suppressHydrate = true;
      return;
    }
    try {
      if (revision !== rev) return;
      await secureSet(IMAGE_ANALYZE_SESSION_KEY, JSON.stringify(compactRecord(snapshot)));
    } catch {
      // Keep the in-memory session. Do not log the value.
    }
  });
}

export function putImageAnalyzeSession(session: ImageAnalyzeSession): void {
  current = copySession(session);
  suppressHydrate = false;
  const rev = ++revision;
  persistSnapshot(rev, copySession(current));
}

export function readImageAnalyzeSession(): ImageAnalyzeSession | null {
  return current ? copySession(current) : null;
}

export function clearImageAnalyzeSession(): void {
  current = null;
  suppressHydrate = true;
  const rev = ++revision;
  enqueue(async () => {
    if (revision !== rev) return;
    const removed = await deleteStored();
    if (revision !== rev) return;
    if (removed) suppressHydrate = false;
  });
}

function parseRecipe(value: unknown): ImageRecipeDraft | null {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!row || typeof row.title !== 'string') return null;
  if (!Array.isArray(row.ingredients) || !Array.isArray(row.steps)) return null;
  const ingredients: ImageRecipeDraft['ingredients'] = [];
  for (const item of row.ingredients) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const ing = item as Record<string, unknown>;
    if (typeof ing.name !== 'string') return null;
    if (ing.amountText != null && typeof ing.amountText !== 'string') return null;
    if (ing.group != null && typeof ing.group !== 'string') return null;
    if (ing.note != null && typeof ing.note !== 'string') return null;
    if (ing.imageIndex != null && (typeof ing.imageIndex !== 'number' || !Number.isInteger(ing.imageIndex))) return null;
    ingredients.push({
      name: ing.name,
      amountText: typeof ing.amountText === 'string' ? emptyToNull(ing.amountText) : null,
      group: typeof ing.group === 'string' ? emptyToNull(ing.group) : null,
      note: typeof ing.note === 'string' ? emptyToNull(ing.note) : null,
      imageIndex: typeof ing.imageIndex === 'number' ? ing.imageIndex : null,
    });
  }
  const steps: ImageRecipeDraft['steps'] = [];
  for (const item of row.steps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const step = item as Record<string, unknown>;
    if (typeof step.text !== 'string') return null;
    if (step.heading != null && typeof step.heading !== 'string') return null;
    if (step.imageIndex != null && (typeof step.imageIndex !== 'number' || !Number.isInteger(step.imageIndex))) {
      return null;
    }
    steps.push({
      heading: typeof step.heading === 'string' ? emptyToNull(step.heading) : null,
      text: step.text,
      imageIndex: typeof step.imageIndex === 'number' ? step.imageIndex : null,
    });
  }
  const uncertain: string[] = [];
  if (Array.isArray(row.uncertain)) {
    for (const item of row.uncertain) {
      if (typeof item !== 'string') return null;
      if (item.trim()) uncertain.push(item.trim());
    }
  }
  if (row.servingsText != null && typeof row.servingsText !== 'string') return null;
  const servingsText = typeof row.servingsText === 'string' ? emptyToNull(row.servingsText) : null;
  if (row.servings != null && typeof row.servings !== 'number') return null;
  const servings =
    typeof row.servings === 'number' && Number.isInteger(row.servings) && row.servings > 0 ? row.servings : null;
  return { title: row.title, servingsText, servings, ingredients, steps, uncertain };
}

function parseStored(raw: string): ImageAnalyzeSession | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.handle !== 'string' || record.handle.length === 0) return null;
  if (typeof record.issuedAtIso !== 'string') return null;
  if (record.role !== 'primary' && record.role !== 'fallback') return null;
  if (typeof record.modelId !== 'string') return null;
  if (typeof record.pageCount !== 'number' || !Number.isInteger(record.pageCount) || record.pageCount < 1) return null;
  if (typeof record.fallbackUsed !== 'boolean') return null;
  if (record.status !== 'in_progress' && record.status !== 'completed') return null;
  if (record.tokenHash != null && typeof record.tokenHash !== 'string') return null;
  const tokenHash = typeof record.tokenHash === 'string' ? record.tokenHash : '';
  const session: ImageAnalyzeSession = {
    handle: record.handle,
    issuedAtIso: record.issuedAtIso,
    role: record.role,
    modelId: record.modelId,
    pageCount: record.pageCount,
    fallbackUsed: record.fallbackUsed,
    status: record.status,
    ...(tokenHash ? { tokenHash } : {}),
  };
  if (record.recipes != null) {
    if (!Array.isArray(record.recipes)) return null;
    const recipes: ImageRecipeDraft[] = [];
    for (const item of record.recipes) {
      const recipe = parseRecipe(item);
      if (!recipe) return null;
      recipes.push(recipe);
    }
    session.recipes = recipes;
  }
  return session;
}

/** In progress, or a completed text result, inside the 24h window. */
export function isImageSessionKept(session: ImageAnalyzeSession, nowMs: number): boolean {
  const issued = Date.parse(session.issuedAtIso);
  if (!Number.isFinite(issued) || issued > nowMs) return false;
  if (nowMs - issued > SESSION_TTL_MS) return false;
  if (session.status === 'in_progress') return session.handle.length > 0;
  return session.status === 'completed' && Array.isArray(session.recipes) && session.recipes.length >= 1;
}

/** A completed text result the user has not opened in this process. */
export function isUnopenedImageResult(session: ImageAnalyzeSession, nowMs: number): boolean {
  return session.opened !== true && isImageSessionKept(session, nowMs) && session.status === 'completed';
}

/** Remember that this process showed the completed result. Not persisted. */
export function markImageResultOpened(): void {
  const session = readImageAnalyzeSession();
  if (!session || session.opened === true) return;
  putImageAnalyzeSession({ ...session, opened: true });
}

/** Poll again only while the interaction is still running. */
export function isImageSessionResumable(session: ImageAnalyzeSession, nowMs: number): boolean {
  return isImageSessionKept(session, nowMs) && session.status === 'in_progress';
}

export async function hydrateImageAnalyzeSession(nowMs = Date.now()): Promise<ImageAnalyzeSession | null> {
  if (suppressHydrate) return null;
  if (current) {
    if (!isImageSessionKept(current, nowMs)) {
      clearImageAnalyzeSession();
      return null;
    }
    return copySession(current);
  }
  const revAtStart = revision;
  let raw: string | null = null;
  try {
    raw = await secureGet(IMAGE_ANALYZE_SESSION_KEY);
  } catch {
    return current && !suppressHydrate ? copySession(current) : null;
  }
  if (suppressHydrate || revision !== revAtStart) {
    return current && isImageSessionKept(current, nowMs) ? copySession(current) : null;
  }
  if (current) return copySession(current);
  if (raw == null || raw === '') return null;
  const parsed = parseStored(raw);
  if (!parsed || !isImageSessionKept(parsed, nowMs)) {
    if (revision === revAtStart && !current) clearImageAnalyzeSession();
    return null;
  }
  if (suppressHydrate || revision !== revAtStart || current) {
    return current && isImageSessionKept(current, nowMs) ? copySession(current) : null;
  }
  current = copySession(parsed);
  return copySession(current);
}

/** Test-only. Simulates process death without deleting the stored record. */
export function forgetImageAnalyzeSessionMemoryForTests(): void {
  current = null;
}

/** Test-only. Drops memory and the suppress flag without touching storage. */
export function resetImageAnalyzeSessionMemoryForTests(): void {
  current = null;
  suppressHydrate = false;
  revision += 1;
}

import type { ImageRecipeDraft } from './imageImport/types';

/** In-memory handoff from photo analysis to the review screen. Not a route body. */
export type ImageReviewSession = {
  id: string;
  recipes: ImageRecipeDraft[];
  modelId: string;
  selectedIndex: number;
};

const sessions = new Map<string, ImageReviewSession>();

let seq = 0;
let currentId: string | null = null;

function nextId(): string {
  seq += 1;
  return `i${seq.toString(36)}`;
}

function copyRecipe(recipe: ImageRecipeDraft): ImageRecipeDraft {
  return {
    title: recipe.title,
    servingsText: recipe.servingsText,
    servings: recipe.servings,
    ingredients: recipe.ingredients.map((item) => ({ ...item })),
    steps: recipe.steps.map((step) => ({ ...step })),
    uncertain: recipe.uncertain.slice(),
  };
}

/** A new review replaces any session still sitting in memory. */
export function putImageReviewSession(input: Omit<ImageReviewSession, 'id'>): string {
  sessions.clear();
  const id = nextId();
  const recipes = input.recipes.map(copyRecipe);
  const selectedIndex =
    Number.isInteger(input.selectedIndex) && input.selectedIndex >= 0 && input.selectedIndex < recipes.length
      ? input.selectedIndex
      : 0;
  const session: ImageReviewSession = {
    id,
    recipes,
    modelId: input.modelId,
    selectedIndex,
  };
  sessions.set(id, session);
  currentId = id;
  return id;
}

export function readImageReviewSession(id: string): ImageReviewSession | null {
  const session = sessions.get(id);
  if (!session) return null;
  return {
    ...session,
    recipes: session.recipes.map(copyRecipe),
  };
}

export function readCurrentImageReviewSession(): ImageReviewSession | null {
  if (!currentId) return null;
  return readImageReviewSession(currentId);
}

export function selectImageReviewRecipe(id: string, index: number): void {
  const session = sessions.get(id);
  if (!session) return;
  if (!Number.isInteger(index) || index < 0 || index >= session.recipes.length) return;
  session.selectedIndex = index;
}

export function clearImageReviewSession(id?: string): void {
  if (id == null) {
    sessions.clear();
    currentId = null;
    return;
  }
  sessions.delete(id);
  if (currentId === id) currentId = null;
}

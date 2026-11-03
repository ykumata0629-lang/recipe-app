export type Recipe = {
  id: string;
  title: string;
  description: string | null;
  servings: number;
  source_url: string | null;
  image_uri: string | null;
  notes: string | null;
  /** Total cooking time in minutes; null/undefined when unset. */
  total_minutes: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type Ingredient = {
  id: string;
  recipe_id: string;
  position: number;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
};

export type Step = {
  id: string;
  recipe_id: string;
  position: number;
  text: string;
};

export type Tag = {
  id: string;
  name: string;
};

export type RecipeListItem = Recipe & {
  tags: Tag[];
};

export type RecipeDetail = Recipe & {
  ingredients: Ingredient[];
  steps: Step[];
  tags: Tag[];
};

export type IngredientInput = {
  name: string;
  quantity?: number | null;
  unit?: string | null;
  note?: string | null;
};

export type StepInput = {
  text: string;
};

export type RecipeInput = {
  title: string;
  description?: string | null;
  servings: number;
  source_url?: string | null;
  image_uri?: string | null;
  notes?: string | null;
  total_minutes?: number | null;
  ingredients: IngredientInput[];
  steps: StepInput[];
  /** Tag names (created if missing). */
  tags: string[];
};

export type ListRecipesOptions = {
  search?: string;
  tagIds?: string[];
};

export type ListViewMode = 'card' | 'list';

import type { ParsedIngredient } from '../parse/ingredientLine';
import type { YoutubeDataApiProvenance } from '../youtube/provenance';

export type ExtractedDraft = {
  title: string;
  description: string | null;
  servings: number | null;
  sourceUrl: string;
  totalMinutes: number | null;
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
  provenance: YoutubeDataApiProvenance | null;
};

export type ExtractResult =
  | { ok: true; drafts: ExtractedDraft[] }
  | { ok: false; code: string; message: string; videoUrl?: string };

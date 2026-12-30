import type { ExtractResult } from '@/src/shared/extract/types';

/**
 * YouTube title for the editor. Ingredients, steps, description, and provenance
 * from the extraction are discarded here so they cannot become a draft.
 * A failure or a timeout becomes null. Callers must not invent a title.
 */
export async function videoTitleFromExtraction(extract: () => Promise<ExtractResult>): Promise<string | null> {
  try {
    const result = await extract();
    if (!result.ok) return null;
    const title = result.drafts[0]?.title;
    if (typeof title !== 'string') return null;
    const trimmed = title.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

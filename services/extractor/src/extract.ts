import type { ExtractedDraft, ExtractResult } from '../shared-generated/extract/types';
import { buildYoutubeProvenance } from '../shared-generated/youtube/provenance';
import {
  canonicalYoutubeWatchUrl,
  classifyYoutubeUrl,
  isYoutubeOwnedHost,
} from '../shared-generated/youtube/videoId';
import type { FetchLike } from './httpUtil';
import { parseJsonLdRecipes } from './jsonld';
import { failure } from './messages';
import { safeFetch, type SafeFetchTestHooks } from './safeFetch';
import { fetchYoutubeSnippet } from './youtube';

export type ExtractDeps = {
  apiKey: string | undefined;
  /** YouTube Data API only. Page fetches do not use this. */
  fetchImpl?: FetchLike;
  lookup: (hostname: string) => Promise<string[]>;
  now?: () => Date;
  log?: (event: string) => void;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Strict true only. The YouTube Data API runs only when this is true and
   * the request URL itself is a YouTube video URL.
   */
  youtubeConsent?: boolean;
  /**
   * Test-only. The HTTP server and the Vercel entry never set this.
   * It is not read from the environment.
   */
  testHooks?: SafeFetchTestHooks;
};

function sourceForVideo(pageUrl: string, videoId: string): string {
  const kind = classifyYoutubeUrl(pageUrl);
  if (kind.kind === 'video' && kind.videoId === videoId) return pageUrl.trim();
  return canonicalYoutubeWatchUrl(videoId);
}

async function fromYoutube(videoId: string, pageUrl: string, deps: ExtractDeps): Promise<ExtractResult> {
  const snippet = await fetchYoutubeSnippet({
    videoId,
    apiKey: deps.apiKey,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    maxBytes: deps.maxBytes,
    log: deps.log,
  });
  if (!snippet.ok) return snippet;

  const fetchedAt = (deps.now ?? (() => new Date()))().toISOString();
  let provenance;
  try {
    provenance = buildYoutubeProvenance({
      videoId: snippet.videoId,
      channelTitle: snippet.channelTitle,
      fetchedAt,
    });
  } catch {
    deps.log?.('youtube_api_error');
    return failure('youtube_api_error');
  }

  const draft: ExtractedDraft = {
    title: snippet.title,
    description: snippet.description.trim() ? snippet.description : null,
    servings: snippet.servings,
    sourceUrl: sourceForVideo(pageUrl, snippet.videoId),
    totalMinutes: null,
    ingredients: snippet.ingredients,
    steps: snippet.steps,
    provenance,
  };
  return { ok: true, drafts: [draft] };
}

/**
 * Import recipes from a URL.
 * YouTube video URLs use only the Data API. YouTube HTML is never requested.
 * Several JSON-LD Recipe objects are returned separately and are not merged.
 */
export async function extractRecipeFromUrl(rawUrl: string, deps: ExtractDeps): Promise<ExtractResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return failure('invalid_url');

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return failure('invalid_url');
  }

  const kind = classifyYoutubeUrl(trimmed);
  if (kind.kind === 'video') {
    if (deps.youtubeConsent !== true) return failure('youtube_consent_required');
    return fromYoutube(kind.videoId, trimmed, deps);
  }
  if (kind.kind === 'unsupported' || isYoutubeOwnedHost(parsed.hostname)) {
    return failure('youtube_unsupported');
  }

  const fetched = await safeFetch(trimmed, {
    lookup: deps.lookup,
    timeoutMs: deps.timeoutMs,
    maxBytes: deps.maxBytes,
    testHooks: deps.testHooks,
  });
  if (!fetched.ok) {
    if (fetched.code === 'use_youtube_api' && 'pageUrl' in fetched) {
      const again = classifyYoutubeUrl(fetched.pageUrl);
      if (again.kind === 'video') {
        return {
          ok: false,
          code: 'redirected_to_youtube',
          message: failure('redirected_to_youtube').message,
          videoUrl: canonicalYoutubeWatchUrl(again.videoId),
        };
      }
      return failure('youtube_unsupported');
    }
    return { ok: false, code: fetched.code, message: fetched.message };
  }

  const recipes = parseJsonLdRecipes(fetched.body);
  if (recipes.length === 0) return failure('no_recipe');

  const drafts: ExtractedDraft[] = recipes.map((recipe) => ({
    title: recipe.title,
    description: recipe.description,
    servings: recipe.servings,
    sourceUrl: trimmed,
    totalMinutes: recipe.totalMinutes,
    ingredients: recipe.ingredients,
    steps: recipe.steps,
    provenance: null,
  }));
  return { ok: true, drafts };
}

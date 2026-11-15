import {
  parseRecipeDescription,
  unambiguousServingsFromTexts,
} from '../shared-generated/parse/description';
import type { ParsedIngredient } from '../shared-generated/parse/ingredientLine';
import { VIDEO_ID_PATTERN } from '../shared-generated/youtube/constants';
import {
  emitEvent,
  fetchWithTimeout,
  isTimeoutError,
  readBodyLimited,
  type FetchLike,
} from './httpUtil';
import { failure } from './messages';

/** Fixed endpoint. The host is never taken from the user URL. */
export const YOUTUBE_VIDEOS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 512_000;

export type YoutubeSnippetSuccess = {
  ok: true;
  videoId: string;
  title: string;
  description: string;
  channelTitle: string;
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
  servings: number | null;
};

export type YoutubeSnippetResult = YoutubeSnippetSuccess | { ok: false; code: string; message: string };

function fixedVideosUrl(videoId: string, apiKey: string): URL {
  const url = new URL(YOUTUBE_VIDEOS_ENDPOINT);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'www.googleapis.com' ||
    url.pathname !== '/youtube/v3/videos'
  ) {
    throw new Error('fixed endpoint mismatch');
  }
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('id', videoId);
  url.searchParams.set('key', apiKey);
  return url;
}

function snippetText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * videos.list?part=snippet for one video id.
 * The API key stays in the query string of the outbound request and is never copied into
 * errors or log events.
 */
export async function fetchYoutubeSnippet(options: {
  videoId: string;
  apiKey: string | undefined;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  log?: (event: string) => void;
}): Promise<YoutubeSnippetResult> {
  const apiKey = options.apiKey?.trim() ?? '';
  if (!apiKey) {
    emitEvent(options.log, 'youtube_not_configured');
    return failure('youtube_not_configured');
  }
  if (!VIDEO_ID_PATTERN.test(options.videoId)) {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let requestUrl: URL;
  try {
    requestUrl = fixedVideosUrl(options.videoId, apiKey);
  } catch {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      requestUrl.toString(),
      { redirect: 'manual', headers: { accept: 'application/json' } },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  } catch (error) {
    if (isTimeoutError(error)) {
      emitEvent(options.log, 'timeout');
      return failure('timeout');
    }
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }

  if (response.status >= 300 && response.status < 400) {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }
  if (response.status < 200 || response.status >= 300) {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }

  const body = await readBodyLimited(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
  if (!body.ok) {
    const code = body.code === 'too_large' ? 'too_large' : body.code === 'timeout' ? 'timeout' : 'youtube_api_error';
    emitEvent(options.log, code);
    return failure(code);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text) as unknown;
  } catch {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    emitEvent(options.log, 'youtube_api_error');
    return failure('youtube_api_error');
  }

  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) {
    emitEvent(options.log, 'youtube_not_found');
    return failure('youtube_not_found');
  }

  const first = items[0];
  if (!first || typeof first !== 'object') {
    emitEvent(options.log, 'youtube_not_found');
    return failure('youtube_not_found');
  }
  const record = first as { id?: unknown; snippet?: unknown };
  if (record.id !== options.videoId || !record.snippet || typeof record.snippet !== 'object') {
    emitEvent(options.log, 'youtube_not_found');
    return failure('youtube_not_found');
  }

  const snippet = record.snippet as {
    title?: unknown;
    description?: unknown;
    channelTitle?: unknown;
  };
  const title = snippetText(snippet.title).trim();
  if (!title) {
    emitEvent(options.log, 'youtube_not_found');
    return failure('youtube_not_found');
  }
  const description = snippetText(snippet.description);
  const channelTitle = snippetText(snippet.channelTitle).trim();
  const parsedDescription = parseRecipeDescription(description);

  return {
    ok: true,
    videoId: options.videoId,
    title,
    description,
    channelTitle,
    ingredients: parsedDescription.ingredients,
    steps: parsedDescription.steps,
    servings: unambiguousServingsFromTexts([title, description]),
  };
}

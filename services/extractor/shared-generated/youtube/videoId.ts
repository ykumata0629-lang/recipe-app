import { VIDEO_ID_PATTERN } from './constants';

/**
 * Hosts whose video URLs we accept for ID extraction.
 * Subdomains and lookalike hosts are intentionally absent.
 */
const VIDEO_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

/** Suffixes we never fetch as HTML (official YouTube properties, including subdomains). */
const OWNED_SUFFIXES = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'youtubekids.com',
];

export type YoutubeUrlKind =
  | { kind: 'video'; videoId: string }
  | { kind: 'unsupported' }
  | { kind: 'not_youtube' };

function normalizeHost(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

export function isYoutubeOwnedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return OWNED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function isAllowedVideoHost(hostname: string): boolean {
  return VIDEO_HOSTS.has(normalizeHost(hostname));
}

function matchId(value: string | null | undefined): string | null {
  if (!value) return null;
  return VIDEO_ID_PATTERN.test(value) ? value : null;
}

function idFromOfficialUrl(url: URL): string | null {
  const host = normalizeHost(url.hostname);
  const parts = url.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    if (parts.length !== 1) return null;
    return matchId(parts[0]);
  }

  if (parts.length === 1 && parts[0] === 'watch') {
    return matchId(url.searchParams.get('v'));
  }

  if (
    parts.length === 2 &&
    (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live')
  ) {
    return matchId(parts[1]);
  }

  return null;
}

/**
 * Strict YouTube video URL classification.
 * Accepts only watch?v=, youtu.be/<id>, /shorts/<id>, /embed/<id>, /live/<id>
 * on an exact host allowlist. Spoofed hosts are `not_youtube` (never an ID).
 * Official hosts without a strict ID are `unsupported` (do not scrape).
 */
export function classifyYoutubeUrl(input: string): YoutubeUrlKind {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { kind: 'not_youtube' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'not_youtube' };
  }

  const owned = isYoutubeOwnedHost(url.hostname);
  const allowed = isAllowedVideoHost(url.hostname);
  if (!owned && !allowed) return { kind: 'not_youtube' };

  if (url.username || url.password) return { kind: 'unsupported' };
  if (!allowed) return { kind: 'unsupported' };

  const videoId = idFromOfficialUrl(url);
  if (!videoId) return { kind: 'unsupported' };
  return { kind: 'video', videoId };
}

export function extractYouTubeVideoId(input: string): string | null {
  const kind = classifyYoutubeUrl(input);
  return kind.kind === 'video' ? kind.videoId : null;
}

export function canonicalYoutubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

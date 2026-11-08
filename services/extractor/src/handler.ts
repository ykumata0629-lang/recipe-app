import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createRateLimiter } from './abuse';
import { lookupAddresses } from './dnsLookup';
import { extractRecipeFromUrl } from './extract';
import { emitEvent } from './httpUtil';
import { failure } from './messages';

const MAX_BODY = 4 * 1024;

/**
 * Per-instance best-effort limiter. Not shared across processes or isolates.
 * See createRateLimiter.
 */
const limiter = createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 });

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(json);
}

function logCode(event: string): void {
  emitEvent((code) => {
    console.error(JSON.stringify({ event: code }));
  }, event);
}

function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? '/';
  try {
    const path = new URL(raw, 'http://127.0.0.1').pathname.replace(/\/$/, '');
    return path || '/';
  } catch {
    return '/';
  }
}

function routeOf(path: string): 'health' | 'extract' | 'other' {
  if (path === '/health') return 'health';
  if (path === '/extract' || path === '/api/extract' || path === '/') return 'extract';
  return 'other';
}

/** Fail closed: missing, empty, or any non-sha256 entry disables the service. */
export function parseTokenHashList(raw: string | undefined): string[] | null {
  if (raw == null || raw.trim() === '') return null;
  const parts = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every((part) => /^[0-9a-f]{64}$/.test(part))) return null;
  return parts;
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer (\S+)$/.exec(value.trim());
  return match?.[1] ?? null;
}

/** Compare the token digest with every configured hash. Do not return early. */
export function tokenMatchesList(token: string | null, hashes: readonly string[]): boolean {
  const presented = createHash('sha256')
    .update(token ?? '', 'utf8')
    .digest();
  let matched = false;
  for (const hex of hashes) {
    const expected = Buffer.from(hex, 'hex');
    if (expected.length === presented.length && timingSafeEqual(presented, expected)) {
      matched = true;
    }
  }
  return token != null && token.length > 0 && matched;
}

function jsonContentType(req: IncomingMessage): boolean {
  const header = req.headers['content-type'];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  const media = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'application/json';
}

function readLimited(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > max) {
        req.pause();
        fail(Object.assign(new Error('too_large'), { code: 'too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => fail(new Error('read_error')));
  });
}

function configuredHashes(): { enabled: boolean; hashes: string[] | null } {
  return {
    enabled: process.env.EXTRACTOR_ENABLED === '1',
    hashes: parseTokenHashList(process.env.EXTRACTOR_TOKEN_SHA256_LIST),
  };
}

/**
 * Shared by the local server and the Vercel Node function.
 * Never logs the URL, query, body, bearer token, or API key.
 */
export async function handleExtractorRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const route = routeOf(pathnameOf(req));
    if (route === 'health' && req.method === 'GET') {
      send(res, 200, { ok: true });
      return;
    }
    if (route !== 'extract') {
      send(res, 404, failure('invalid_url'));
      return;
    }

    const config = configuredHashes();
    if (!config.enabled || !config.hashes) {
      send(res, 503, failure('not_configured'));
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, failure('method_not_allowed'));
      return;
    }
    if (!jsonContentType(req)) {
      send(res, 415, failure('unsupported_media_type'));
      return;
    }

    const advertised = Number(req.headers['content-length'] ?? '');
    if (Number.isFinite(advertised) && advertised > MAX_BODY) {
      send(res, 413, failure('request_too_large'));
      req.destroy();
      return;
    }

    let raw: string;
    try {
      raw = await readLimited(req, MAX_BODY);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'too_large') {
        send(res, 413, failure('request_too_large'));
        req.destroy();
        return;
      }
      send(res, 400, failure('invalid_json'));
      return;
    }

    if (!tokenMatchesList(bearerToken(req), config.hashes)) {
      send(res, 401, failure('unauthorized'));
      return;
    }

    const ip = req.socket.remoteAddress ?? 'unknown';
    const gate = limiter.check(ip, Date.now());
    if (!gate.ok) {
      send(res, 429, failure('rate_limited'));
      return;
    }

    let body: { url?: unknown; youtubeConsent?: unknown };
    try {
      body = JSON.parse(raw) as { url?: unknown; youtubeConsent?: unknown };
    } catch {
      send(res, 400, failure('invalid_json'));
      return;
    }
    if (!body || typeof body.url !== 'string') {
      send(res, 400, failure('invalid_url'));
      return;
    }

    const result = await extractRecipeFromUrl(body.url, {
      apiKey: process.env.YOUTUBE_API_KEY,
      lookup: lookupAddresses,
      log: logCode,
      youtubeConsent: body.youtubeConsent === true,
    });
    if (result.ok) {
      send(res, 200, { ok: true, drafts: result.drafts });
      return;
    }
    send(res, 422, result);
  } catch {
    logCode('internal_error');
    send(res, 500, { ok: false, code: 'internal_error', message: '取得に失敗しました' });
  }
}

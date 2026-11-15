import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import zlib from 'node:zlib';

import { isYoutubeOwnedHost } from '../shared-generated/youtube/videoId';
import { addressesArePublic, assessUrl, ipLiteralRisk } from '../shared-generated/net/ssrf';
import { isTimeoutError } from './httpUtil';
import { failure } from './messages';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

const ACCEPT = 'text/html,application/xhtml+xml,application/json,application/ld+json';
const USER_AGENT = 'recipe-extractor/1.0';

export type SafeFetchResult =
  | { ok: true; body: string; finalUrl: string }
  | { ok: false; code: string; message: string }
  | { ok: false; code: 'use_youtube_api'; pageUrl: string; message: string };

export type PinnedAddress = {
  hostname: string;
  address: string;
  family: number;
};

/**
 * Test-only dial controls. Production never passes this object and never
 * enables it from the environment. `allowNonPublicAddress` / `allowPort`
 * exist so a unit test can point a fake hostname at a local server.
 */
export type SafeFetchTestHooks = {
  allowNonPublicAddress?: (address: string) => boolean;
  allowPort?: (port: number) => boolean;
  onPin?: (pin: PinnedAddress) => void;
};

export type SafeFetchOptions = {
  /** Every resolved address. Reject the host if any address is non-public. */
  lookup: (hostname: string) => Promise<string[]>;
  /** Total deadline for every hop, not a per-hop budget. */
  timeoutMs?: number;
  /** Cap for both the compressed and the decompressed body. */
  maxBytes?: number;
  maxRedirects?: number;
  testHooks?: SafeFetchTestHooks;
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

function timeoutError(): Error {
  const error = new Error('timeout');
  error.name = 'TimeoutError';
  return error;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function contentTypeAllowed(value: string | string[] | undefined): boolean {
  const media = headerValue(value).split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    media === 'text/html' ||
    media === 'application/xhtml+xml' ||
    media === 'application/json' ||
    media === 'application/ld+json'
  );
}

function hostHeader(url: URL, port: number): string {
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  if (port === defaultPort) return url.hostname;
  return `${url.hostname}:${port}`;
}

function addressesPermitted(addresses: readonly string[], hooks: SafeFetchTestHooks | undefined): boolean {
  if (addressesArePublic(addresses)) return true;
  const allow = hooks?.allowNonPublicAddress;
  if (!allow || addresses.length === 0) return false;
  return addresses.every((address) => allow(address));
}

type Destroyable = { destroy: () => void };

/**
 * One timer for DNS, connect, headers, body, decompression, and redirects.
 * Socket inactivity timeouts are not used: a trickle of bytes must not reset it.
 */
class AbsoluteDeadline {
  expired = false;
  private readonly waiters = new Set<() => void>();
  private readonly resources = new Set<Destroyable>();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number) {
    this.timer = setTimeout(() => this.fire(), Math.max(0, timeoutMs));
    this.timer.unref?.();
  }

  track(resource: Destroyable): void {
    this.resources.add(resource);
    if (this.expired) resource.destroy();
  }

  untrack(resource: Destroyable): void {
    this.resources.delete(resource);
  }

  addWaiter(fn: () => void): void {
    if (this.expired) fn();
    else this.waiters.add(fn);
  }

  removeWaiter(fn: () => void): void {
    this.waiters.delete(fn);
  }

  fire(): void {
    if (this.expired) return;
    this.expired = true;
    for (const resource of this.resources) {
      try {
        resource.destroy();
      } catch {
        // Already closed.
      }
    }
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const waiter of pending) waiter();
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}

function raceDeadline<T>(work: Promise<T>, deadline: AbsoluteDeadline): Promise<T> {
  if (deadline.expired) return Promise.reject(timeoutError());
  return new Promise((resolve, reject) => {
    const onFire = () => reject(timeoutError());
    deadline.addWaiter(onFire);
    work.then(
      (value) => {
        deadline.removeWaiter(onFire);
        if (deadline.expired) reject(timeoutError());
        else resolve(value);
      },
      (error: unknown) => {
        deadline.removeWaiter(onFire);
        reject(deadline.expired ? timeoutError() : error);
      },
    );
  });
}

async function choosePin(
  url: URL,
  options: SafeFetchOptions,
  deadline: AbsoluteDeadline,
): Promise<{ ok: true; address: string; family: number } | { ok: false; code: string; message: string }> {
  const literal = ipLiteralRisk(url.hostname);
  let addresses: string[];
  if (literal === 'public') {
    addresses = [normalizeIp(url.hostname)];
  } else if (literal === 'blocked') {
    return failure('ssrf_blocked');
  } else {
    try {
      addresses = await raceDeadline(options.lookup(url.hostname), deadline);
    } catch (error) {
      if (isTimeoutError(error) || deadline.expired) return failure('timeout');
      return failure('fetch_failed');
    }
  }
  if (deadline.expired) return failure('timeout');
  if (!addressesPermitted(addresses, options.testHooks)) return failure('ssrf_blocked');
  const address = preferredAddress(addresses);
  if (!address) return failure('ssrf_blocked');
  return { ok: true, address, family: isIP(address) === 6 ? 6 : 4 };
}

/**
 * Every candidate is already checked. Prefer the first IPv4 address, since
 * many serverless hosts have no IPv6 route; fall back to the first IPv6.
 */
export function preferredAddress(addresses: readonly string[]): string | null {
  const v4 = addresses.find((address) => isIP(address) === 4);
  if (v4) return v4;
  const v6 = addresses.find((address) => isIP(address) === 6);
  return v6 ?? null;
}

/** SNI must not carry an IP address (RFC 6066). Returns undefined for an IP literal. */
export function tlsServername(hostname: string): string | undefined {
  if (!hostname || isIP(normalizeIp(hostname)) !== 0) return undefined;
  return hostname;
}

/** Resolve a Location header. An https hop never follows a redirect to plain http. */
export function redirectTarget(
  location: string,
  from: URL,
): { ok: true; href: string } | { ok: false; code: 'invalid_url' | 'ssrf_blocked' } {
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    return { ok: false, code: 'invalid_url' };
  }
  if (from.protocol === 'https:' && next.protocol !== 'https:') return { ok: false, code: 'ssrf_blocked' };
  return { ok: true, href: next.toString() };
}

function normalizeIp(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function pinnedLookup(url: URL, pin: string, family: number, hooks: SafeFetchTestHooks | undefined) {
  return (hostname: string, options: unknown, callback?: LookupCallback) => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
    const all = typeof options === 'object' && options != null && (options as { all?: boolean }).all === true;
    hooks?.onPin?.({ hostname: url.hostname, address: pin, family });
    if (all) {
      cb(null, [{ address: pin, family }]);
      return;
    }
    cb(null, pin, family);
  };
}

function requestPinned(
  url: URL,
  pin: string,
  family: number,
  deadline: AbsoluteDeadline,
  hooks: SafeFetchTestHooks | undefined,
): Promise<http.IncomingMessage> {
  if (deadline.expired) return Promise.reject(timeoutError());
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const lib = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let request: http.ClientRequest | undefined;
    const handlers: {
      fail: (error: Error) => void;
      onFire: () => void;
    } = {
      fail: () => undefined,
      onFire: () => undefined,
    };
    handlers.onFire = () => {
      request?.destroy();
      handlers.fail(timeoutError());
    };
    handlers.fail = (error: Error) => {
      if (settled) return;
      settled = true;
      deadline.removeWaiter(handlers.onFire);
      reject(error);
    };
    const requestOptions: http.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port,
      family,
      method: 'GET',
      path: `${url.pathname}${url.search}`,
      headers: {
        accept: ACCEPT,
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': USER_AGENT,
        host: hostHeader(url, port),
        connection: 'close',
      },
      agent: false,
      lookup: pinnedLookup(url, pin, family, hooks) as http.RequestOptions['lookup'],
    };
    if (url.protocol === 'https:') {
      const servername = tlsServername(url.hostname);
      if (servername) (requestOptions as https.RequestOptions).servername = servername;
    }
    request = lib.request(requestOptions, (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        deadline.removeWaiter(handlers.onFire);
        if (request) deadline.untrack(request);
        resolve(res);
      },
    );
    deadline.track(request);
    deadline.addWaiter(handlers.onFire);
    request.on('error', (error: NodeJS.ErrnoException) => {
      if (deadline.expired || error.name === 'TimeoutError') {
        handlers.fail(timeoutError());
        return;
      }
      handlers.fail(error);
    });
    request.end();
  });
}

type BodyRead = string | 'too_large' | 'timeout' | 'fetch_failed';

function readBody(
  res: http.IncomingMessage,
  maxBytes: number,
  deadline: AbsoluteDeadline,
): Promise<BodyRead> {
  if (deadline.expired) {
    res.destroy();
    return Promise.resolve('timeout');
  }
  const advertised = Number(headerValue(res.headers['content-length']));
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    res.destroy();
    return Promise.resolve('too_large');
  }

  const encoding = headerValue(res.headers['content-encoding']).trim().toLowerCase();
  let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
  else if (encoding === 'deflate') decoder = zlib.createInflate();
  else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
  else if (encoding !== '' && encoding !== 'identity') {
    res.destroy();
    return Promise.resolve('fetch_failed');
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let compressed = 0;
    let decompressed = 0;
    let settled = false;
    const handlers: { onFire: () => void } = { onFire: () => undefined };
    const finish = (value: BodyRead) => {
      if (settled) return;
      settled = true;
      deadline.removeWaiter(handlers.onFire);
      deadline.untrack(res);
      if (decoder) deadline.untrack(decoder);
      decoder?.destroy();
      res.destroy();
      resolve(value);
    };
    handlers.onFire = () => {
      res.destroy();
      decoder?.destroy();
      finish('timeout');
    };

    const takeText = (buf: Buffer) => {
      decompressed += buf.length;
      if (decompressed > maxBytes) {
        finish('too_large');
        return;
      }
      chunks.push(buf);
    };

    deadline.track(res);
    if (decoder) deadline.track(decoder);
    deadline.addWaiter(handlers.onFire);

    res.on('data', (buf: Buffer) => {
      compressed += buf.length;
      if (compressed > maxBytes) {
        finish('too_large');
        return;
      }
      if (decoder) decoder.write(buf);
      else takeText(buf);
    });
    res.on('error', () => finish(deadline.expired ? 'timeout' : 'fetch_failed'));
    res.on('aborted', () => finish('timeout'));
    res.on('end', () => {
      if (decoder) {
        decoder.end();
        return;
      }
      if (!settled) finish(Buffer.concat(chunks).toString('utf8'));
    });

    if (decoder) {
      decoder.on('data', (buf: Buffer) => takeText(buf));
      decoder.on('error', () => finish(deadline.expired ? 'timeout' : 'fetch_failed'));
      decoder.on('end', () => {
        if (!settled) finish(Buffer.concat(chunks).toString('utf8'));
      });
    }
  });
}

/**
 * Fetch a user URL with SSRF checks on every hop.
 * The TCP connection uses a custom lookup that returns only the address
 * already checked, so a DNS change after the check cannot retarget it.
 * Host and TLS servername stay the original hostname.
 * Official YouTube hosts are not fetched.
 * Fixed headers only. Cookies are never sent.
 * Nothing in this function reads the environment to weaken those checks.
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const deadline = new AbsoluteDeadline(timeoutMs);
  const hooks = options.testHooks;
  let current = rawUrl.trim();
  let followed = 0;

  try {
    for (;;) {
      if (deadline.expired) return failure('timeout');

      const assessed = assessUrl(current, hooks?.allowPort ? { allowPort: hooks.allowPort } : undefined);
      if (!assessed.ok) return assessed;
      const url = assessed.url;

      if (isYoutubeOwnedHost(url.hostname)) {
        return {
          ok: false,
          code: 'use_youtube_api',
          pageUrl: url.toString(),
          message: failure('youtube_unsupported').message,
        };
      }

      const pin = await choosePin(url, options, deadline);
      if (!pin.ok) return pin;

      let response: http.IncomingMessage;
      try {
        response = await requestPinned(url, pin.address, pin.family, deadline, hooks);
      } catch (error) {
        if (isTimeoutError(error) || deadline.expired) return failure('timeout');
        return failure('fetch_failed');
      }

      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && status !== 304) {
        const location = headerValue(response.headers.location);
        response.destroy();
        if (!location || followed >= maxRedirects) return failure('fetch_failed');
        followed += 1;
        const next = redirectTarget(location, url);
        if (!next.ok) return failure(next.code);
        current = next.href;
        continue;
      }

      if (status < 200 || status >= 300) {
        response.destroy();
        return failure('fetch_failed');
      }
      if (!contentTypeAllowed(response.headers['content-type'])) {
        response.destroy();
        return failure('unsupported_type');
      }

      const body = await readBody(response, maxBytes, deadline);
      if (body === 'too_large') return failure('too_large');
      if (body === 'timeout') return failure('timeout');
      if (body === 'fetch_failed') return failure('fetch_failed');
      return { ok: true, body, finalUrl: url.toString() };
    }
  } finally {
    deadline.clear();
  }
}

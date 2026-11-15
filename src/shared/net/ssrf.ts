export type AssessedUrl =
  | { ok: true; url: URL }
  | { ok: false; code: 'invalid_url' | 'ssrf_blocked'; message: string };

const MESSAGES = {
  invalid_url: 'URLの形式が正しくありません',
  ssrf_blocked: 'このURLは安全上の理由で取得できません',
} as const;

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.google.com',
  'metadata',
  'instance-data',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

function failure<C extends keyof typeof MESSAGES>(code: C): { ok: false; code: C; message: string } {
  return { ok: false, code, message: MESSAGES[code] };
}

function normalizeHost(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function parseIpPart(part: string): number | null {
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = parseInt(part, 16);
    return Number.isFinite(n) ? n : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = parseInt(part, 8);
    return Number.isFinite(n) ? n : null;
  }
  if (/^0\d+$/.test(part)) return null;
  if (/^\d+$/.test(part)) {
    const n = parseInt(part, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** inet_aton-style parser so decimal, hex, octal, and short forms cannot bypass checks. */
export function parseIPv4(host: string): number | null {
  if (/^0x[0-9a-f]+$/i.test(host)) {
    const n = parseInt(host, 16);
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) return null;
    return n >>> 0;
  }
  if (/^\d+$/.test(host)) {
    const n = Number(host);
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
    return n >>> 0;
  }
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = parts.map(parseIpPart);
  if (nums.some((n) => n == null)) return null;
  const values = nums as number[];
  let raw: number;
  if (values.length === 1) {
    raw = values[0];
  } else if (values.length === 2) {
    const [a, b] = values;
    if (a > 0xff || b > 0xffffff) return null;
    raw = a * 2 ** 24 + b;
  } else if (values.length === 3) {
    const [a, b, c] = values;
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    raw = a * 2 ** 24 + b * 2 ** 16 + c;
  } else {
    const [a, b, c, d] = values;
    if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
    raw = ((a * 256 + b) * 256 + c) * 256 + d;
  }
  if (raw < 0 || raw > 0xffffffff) return null;
  return raw >>> 0;
}

function parseIPv6(input: string): number[] | null {
  let host = input.toLowerCase();
  if (host.includes('%')) return null;
  const dotted = host.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = parseIPv4(dotted[2]);
    if (v4 == null) return null;
    const hi = (v4 >>> 16) & 0xffff;
    const lo = v4 & 0xffff;
    host = `${dotted[1]}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 1) return null;
  const zeros = halves.length === 2 ? missing : 0;
  const groups = [...head, ...Array(zeros).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const nums = groups.map((group) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return Number.NaN;
    return parseInt(group, 16);
  });
  if (nums.some((n) => Number.isNaN(n))) return null;
  return nums;
}

export function isPublicIPv4(n: number): boolean {
  const u = n >>> 0;
  const a = (u >>> 24) & 255;
  const b = (u >>> 16) & 255;
  const c = (u >>> 8) & 255;
  if (a === 0) return false;
  if (a === 10) return false;
  if (a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  // 6to4 relay anycast 192.88.99.0/24 (deprecated, RFC 7526).
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function embeddedIPv4(hi: number, lo: number): number {
  return ((hi << 16) + lo) >>> 0;
}

function isPublicIPv6(groups: number[]): boolean {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false;
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  if ((groups[0] & 0xffc0) === 0xfe80) return false;
  if ((groups[0] & 0xffc0) === 0xfec0) return false;
  if ((groups[0] & 0xff00) === 0xff00) return false;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  // Documentation 3fff::/20 (RFC 9637).
  if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0) return false;
  // SRv6 SIDs 5f00::/16 (RFC 9602).
  if (groups[0] === 0x5f00) return false;
  // Benchmarking 2001:2::/48 (RFC 5180).
  if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0) return false;
  // IPv4-mapped ::ffff:0:0/96. The embedded address is checked as IPv4.
  const v4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (v4Mapped) return isPublicIPv4(embeddedIPv4(groups[6], groups[7]));
  // IPv4-translated ::ffff:0:a.b.c.d (group 4 is ffff, group 5 is 0).
  const v4Translated =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0;
  if (v4Translated) return isPublicIPv4(embeddedIPv4(groups[6], groups[7]));
  // IPv4-compatible ::/96, including [::127.0.0.1]. The whole prefix is blocked.
  if (groups.slice(0, 6).every((group) => group === 0)) return false;
  // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48. The whole prefixes are blocked.
  const nat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (nat64) return false;
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return false;
  // Teredo 2001::/32.
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return false;
  // Discard-only 100::/64.
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false;
  // 6to4 2002::/16. The embedded IPv4 is groups 1 and 2.
  if (groups[0] === 0x2002) return isPublicIPv4(embeddedIPv4(groups[1], groups[2]));
  return true;
}

function looksLikeIp(host: string): boolean {
  if (host.includes(':')) return true;
  if (/^\d+$/.test(host)) return true;
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  return /^[\d.]+$/.test(host) && host.includes('.');
}

export function ipLiteralRisk(hostname: string): 'public' | 'blocked' | 'not_literal' {
  const host = normalizeHost(hostname);
  if (!host || host.includes('%')) return 'blocked';
  if (!looksLikeIp(host)) return 'not_literal';
  if (host.includes(':')) {
    const v6 = parseIPv6(host);
    if (!v6) return 'blocked';
    return isPublicIPv6(v6) ? 'public' : 'blocked';
  }
  const v4 = parseIPv4(host);
  if (v4 == null) return 'blocked';
  return isPublicIPv4(v4) ? 'public' : 'blocked';
}

function isBlockedHostname(host: string): boolean {
  if (BLOCKED_HOSTS.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) return true;
  return false;
}

/**
 * Accept only http(s) URLs that are safe to consider.
 * Ports other than 80/443 are rejected unless `allowPort` is passed by a test.
 * Production callers do not pass `allowPort`, and nothing here reads the environment.
 */
export function assessUrl(
  raw: string,
  options?: { allowPort?: (port: number) => boolean },
): AssessedUrl {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return failure('invalid_url');
  if (trimmed.includes('\\')) return failure('ssrf_blocked');

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return failure('invalid_url');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return failure('ssrf_blocked');
  if (url.username || url.password) return failure('ssrf_blocked');

  const portNum = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const standardPort = portNum === 80 || portNum === 443;
  if (!standardPort && !options?.allowPort?.(portNum)) return failure('ssrf_blocked');

  const host = normalizeHost(url.hostname);
  if (!host || isBlockedHostname(host)) return failure('ssrf_blocked');
  const risk = ipLiteralRisk(host);
  if (risk === 'blocked') return failure('ssrf_blocked');
  return { ok: true, url };
}

/** True only when every address is a public IP. An empty list is not public. */
export function addressesArePublic(addresses: readonly string[]): boolean {
  if (addresses.length === 0) return false;
  return addresses.every((address) => ipLiteralRisk(address) === 'public');
}

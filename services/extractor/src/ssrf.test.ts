import http from 'node:http';
import zlib from 'node:zlib';

import { addressesArePublic, assessUrl, ipLiteralRisk, parseIPv4 } from './ssrf';
import { preferredAddress, redirectTarget, safeFetch, tlsServername, type SafeFetchTestHooks } from './safeFetch';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no port'));
    });
  });
}

async function close(server: http.Server): Promise<void> {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function hooksFor(port: number, onPin?: SafeFetchTestHooks['onPin']): SafeFetchTestHooks {
  return {
    allowPort: (value) => value === port,
    allowNonPublicAddress: (address) => address === '127.0.0.1',
    onPin,
  };
}

describe('assessUrl', () => {
  it('blocks loopback, private, metadata, and disguised addresses', () => {
    const blocked = [
      'http://127.0.0.1/',
      'http://127.0.0.1:80/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://0177.0.0.1/',
      'http://10.1.2.3/',
      'http://192.168.0.5/',
      'http://172.16.0.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost/',
      'http://metadata.google.internal/',
      'file:///etc/passwd',
      'http://user:pass@example.com/',
      'http://example.com:8080/',
      'https://www.googleapis.com/youtube/v3/videos?key=SUPERSECRET&id=dQw4w9WgXcQ',
    ];
    for (const url of blocked) {
      const result = assessUrl(url);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('SUPERSECRET');
    }
  });

  it('allows a public address literal and a normal https URL', () => {
    expect(assessUrl('https://8.8.8.8/recipe').ok).toBe(true);
    expect(assessUrl('https://example.com/recipes/1').ok).toBe(true);
    expect(parseIPv4('8.8.8.8')).toBe(0x08080808);
    expect(ipLiteralRisk('8.8.8.8')).toBe('public');
    expect(ipLiteralRisk('example.com')).toBe('not_literal');
  });

  it('treats any private address in a DNS answer as blocked', () => {
    expect(addressesArePublic(['93.184.216.34'])).toBe(true);
    expect(addressesArePublic(['93.184.216.34', '127.0.0.1'])).toBe(false);
    expect(addressesArePublic([])).toBe(false);
  });
});

describe('safeFetch pinning', () => {
  it('rejects a redirect to 127.0.0.1 before connecting to it', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      seen.push(req.url ?? '');
      res.writeHead(302, { location: 'http://127.0.0.1/secret' });
      res.end();
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/start`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        testHooks: hooksFor(port),
      });
      expect(seen).toEqual(['/start']);
      expect(result).toMatchObject({ ok: false, code: 'ssrf_blocked' });
    } finally {
      await close(server);
    }
  });

  it('rejects a redirect whose name resolves to a private address', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      seen.push(req.url ?? '');
      res.writeHead(302, { location: 'http://private.test/secret' });
      res.end();
    });
    const port = await listen(server);
    const pins: string[] = [];
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/start`, {
        lookup: async (hostname) => {
          if (hostname === 'fixture.invalid') return ['127.0.0.1'];
          if (hostname === 'private.test') return ['10.1.2.3'];
          throw new Error('unexpected host');
        },
        timeoutMs: 2000,
        testHooks: hooksFor(port, (pin) => pins.push(pin.address)),
      });
      expect(seen).toEqual(['/start']);
      expect(pins).toEqual(['127.0.0.1']);
      expect(result).toMatchObject({ ok: false, code: 'ssrf_blocked' });
    } finally {
      await close(server);
    }
  });

  it('rejects the 4th redirect', async () => {
    const seen: string[] = [];
    let port = 0;
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      const path = req.url ?? '/';
      seen.push(path);
      const hop = Number(path.slice(2));
      const next = Number.isFinite(hop) ? hop + 1 : 1;
      res.writeHead(302, { location: `http://fixture.invalid:${port}/h${next}` });
      res.end();
    });
    port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/h0`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        testHooks: hooksFor(port),
      });
      expect(seen).toEqual(['/h0', '/h1', '/h2', '/h3']);
      expect(result).toMatchObject({ ok: false, code: 'fetch_failed' });
    } finally {
      await close(server);
    }
  });

  it('rejects mixed public and private DNS answers without connecting', async () => {
    const pins: string[] = [];
    const result = await safeFetch('http://mixed.example/recipe', {
      lookup: async () => ['8.8.8.8', '127.0.0.1'],
      timeoutMs: 500,
      testHooks: { onPin: (pin) => pins.push(pin.address) },
    });
    expect(result).toMatchObject({ ok: false, code: 'ssrf_blocked' });
    expect(pins).toEqual([]);
  });

  it('rejects a gzip bomb once the decompressed body exceeds the cap', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024, 0x61));
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
      });
      res.end(bomb);
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/bomb`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        maxBytes: 1024,
        testHooks: hooksFor(port),
      });
      expect(bomb.length).toBeLessThan(1024);
      expect(result).toMatchObject({ ok: false, code: 'too_large' });
    } finally {
      await close(server);
    }
  });

  it('rejects an oversized identity body', async () => {
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('x'.repeat(50));
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/big`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        maxBytes: 20,
        testHooks: hooksFor(port),
      });
      expect(result).toMatchObject({ ok: false, code: 'too_large' });
    } finally {
      await close(server);
    }
  });

  it('times out a server that never responds within the total deadline', async () => {
    const server = http.createServer((req) => {
      req.on('error', () => undefined);
    });
    const port = await listen(server);
    try {
      const started = Date.now();
      const result = await safeFetch(`http://fixture.invalid:${port}/slow`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 200,
        testHooks: hooksFor(port),
      });
      expect(result).toMatchObject({ ok: false, code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await close(server);
    }
  });

  it('rejects a content type outside the allowlist', async () => {
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello');
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/plain`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        testHooks: hooksFor(port),
      });
      expect(result).toMatchObject({ ok: false, code: 'unsupported_type' });
    } finally {
      await close(server);
    }
  });

  it('dials only the pinned address and keeps the original Host', async () => {
    const pins: { hostname: string; address: string }[] = [];
    let hostHeader = '';
    let cookie = '';
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      hostHeader = String(req.headers.host ?? '');
      cookie = String(req.headers.cookie ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>pinned</html>');
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/pin`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        testHooks: hooksFor(port, (pin) => pins.push({ hostname: pin.hostname, address: pin.address })),
      });
      expect(result).toMatchObject({ ok: true, body: '<html>pinned</html>' });
      expect(pins[0]).toEqual({ hostname: 'fixture.invalid', address: '127.0.0.1' });
      expect(hostHeader.startsWith('fixture.invalid')).toBe(true);
      expect(cookie).toBe('');
      expect(new Set(pins.map((pin) => pin.address))).toEqual(new Set(['127.0.0.1']));
    } finally {
      await close(server);
    }
  });

  it('stops before downloading a YouTube redirect target', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      seen.push(req.url ?? '');
      res.writeHead(302, { location: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
      res.end();
    });
    const port = await listen(server);
    try {
      const result = await safeFetch(`http://fixture.invalid:${port}/post`, {
        lookup: async () => ['127.0.0.1'],
        timeoutMs: 2000,
        testHooks: hooksFor(port),
      });
      expect(seen).toEqual(['/post']);
      expect(result).toMatchObject({
        ok: false,
        code: 'use_youtube_api',
        pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
    } finally {
      await close(server);
    }
  });

  it('decompresses gzip, deflate, and brotli under the cap', async () => {
    const payloads = {
      gzip: zlib.gzipSync(Buffer.from('gzip-ok')),
      deflate: zlib.deflateSync(Buffer.from('deflate-ok')),
      br: zlib.brotliCompressSync(Buffer.from('br-ok')),
    };
    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('error', () => undefined);
      const kind = (req.url ?? '').replace('/', '') as keyof typeof payloads;
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': kind,
      });
      res.end(payloads[kind]);
    });
    const port = await listen(server);
    try {
      for (const kind of ['gzip', 'deflate', 'br'] as const) {
        const result = await safeFetch(`http://fixture.invalid:${port}/${kind}`, {
          lookup: async () => ['127.0.0.1'],
          timeoutMs: 2000,
          testHooks: hooksFor(port),
        });
        expect(result).toMatchObject({ ok: true, body: `${kind}-ok` });
      }
    } finally {
      await close(server);
    }
  });
});

describe('safeFetch helpers', () => {
  it('prefers the first IPv4 address and falls back to IPv6', () => {
    expect(preferredAddress(['2606:4700::1', '93.184.216.34', '93.184.216.35'])).toBe('93.184.216.34');
    expect(preferredAddress(['2606:4700::1', '2606:4700::2'])).toBe('2606:4700::1');
    expect(preferredAddress(['not-an-ip'])).toBeNull();
    expect(preferredAddress([])).toBeNull();
  });

  it('omits the TLS servername for IP literals', () => {
    expect(tlsServername('example.com')).toBe('example.com');
    expect(tlsServername('93.184.216.34')).toBeUndefined();
    expect(tlsServername('[2606:4700::1]')).toBeUndefined();
    expect(tlsServername(new URL('https://[2606:4700::1]/').hostname)).toBeUndefined();
  });

  it('rejects an https to http redirect and allows the rest', () => {
    const secure = new URL('https://example.com/a');
    expect(redirectTarget('http://example.com/b', secure)).toEqual({ ok: false, code: 'ssrf_blocked' });
    expect(redirectTarget('//example.com/b', secure)).toEqual({ ok: true, href: 'https://example.com/b' });
    expect(redirectTarget('/b', secure)).toEqual({ ok: true, href: 'https://example.com/b' });
    expect(redirectTarget('https://example.org/', new URL('http://example.com/'))).toEqual({
      ok: true,
      href: 'https://example.org/',
    });
    expect(redirectTarget('http://example.org/', new URL('http://example.com/'))).toEqual({
      ok: true,
      href: 'http://example.org/',
    });
    expect(redirectTarget('http://[::1', secure)).toEqual({ ok: false, code: 'invalid_url' });
  });
});

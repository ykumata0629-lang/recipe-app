/**
 * Production-like smoke test of the built function (run after `npm ci && npm run build`
 * in an isolated copy of this directory). Loads dist/api/extract.js as CommonJS,
 * serves it on 127.0.0.1, and expects the fail-closed 503 not_configured with
 * Cache-Control: no-store when activation env vars are absent. Sends no external requests.
 */
const http = require('node:http');
const path = require('node:path');

for (const k of ['EXTRACTOR_ENABLED', 'EXTRACTOR_TOKEN_SHA256_LIST', 'YOUTUBE_API_KEY']) delete process.env[k];
process.env.NODE_ENV = 'production';

const entry = path.resolve(__dirname, '..', 'dist', 'api', 'extract.js');
const handler = require(entry).default;
if (typeof handler !== 'function') {
  console.error('smoke: dist/api/extract.js has no default export function');
  process.exit(1);
}
const server = http.createServer((req, res) => handler(req, res));
server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}/api/extract`;
  let failed = false;
  for (const init of [
    { method: 'GET' },
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"url":"https://example.com/"}' },
  ]) {
    const res = await fetch(base, init);
    const body = await res.json().catch(() => null);
    const ok = res.status === 503 && res.headers.get('cache-control') === 'no-store' && body && body.code === 'not_configured';
    console.log(`smoke ${init.method}: ${res.status} ${body && body.code} ${ok ? 'OK' : 'FAIL'}`);
    if (!ok) failed = true;
  }
  server.close();
  console.log(`smoke node ${process.version}`);
  process.exit(failed ? 1 : 0);
});

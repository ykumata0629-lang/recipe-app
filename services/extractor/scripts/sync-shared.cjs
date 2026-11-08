/**
 * Copy pure shared modules into this service so a Vercel deploy whose
 * Root Directory is services/extractor does not need the parent src/ tree.
 *
 * `--check` compares src/shared with shared-generated and exits 1 when the
 * copy is stale, missing, or has extra files. It does not write.
 */
const fs = require('fs');
const path = require('path');

const serviceRoot = path.resolve(__dirname, '..');
const sourceRoot = path.resolve(serviceRoot, '../../src/shared');
const destRoot = path.join(serviceRoot, 'shared-generated');
const checkOnly = process.argv.includes('--check');

function copyTree(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to);
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    fs.copyFileSync(from, to);
  }
}

function isSharedSource(name) {
  return name.endsWith('.ts') && !name.endsWith('.test.ts');
}

function filesUnder(root, sourceFilter) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (sourceFilter && !isSharedSource(entry.name)) continue;
      out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

if (checkOnly) {
  if (!fs.existsSync(sourceRoot)) {
    console.error('src/shared is not available');
    process.exit(1);
  }
  const expected = new Set(filesUnder(sourceRoot, true));
  const actual = filesUnder(destRoot, false);
  const missing = [];
  const extra = [];
  const stale = [];
  for (const rel of expected) {
    if (!actual.includes(rel)) missing.push(rel);
  }
  for (const rel of actual) {
    if (!expected.has(rel)) extra.push(rel);
  }
  for (const rel of expected) {
    if (missing.includes(rel)) continue;
    const source = fs.readFileSync(path.join(sourceRoot, rel));
    const dest = fs.readFileSync(path.join(destRoot, rel));
    if (!source.equals(dest)) stale.push(rel);
  }
  if (missing.length > 0 || extra.length > 0 || stale.length > 0) {
    console.error('shared-generated is not in sync with src/shared');
    if (missing.length > 0) console.error('missing: ' + missing.join(', '));
    if (extra.length > 0) console.error('extra: ' + extra.join(', '));
    if (stale.length > 0) console.error('stale: ' + stale.join(', '));
    process.exit(1);
  }
  console.log('shared-generated matches src/shared');
  process.exit(0);
}

if (!fs.existsSync(sourceRoot)) {
  console.error('src/shared is not available; shared-generated was left as-is');
  process.exit(0);
}

fs.rmSync(destRoot, { recursive: true, force: true });
copyTree(sourceRoot, destRoot);
console.log('synced shared modules to services/extractor/shared-generated');

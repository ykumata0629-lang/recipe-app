/**
 * Confirm the extractor typechecks with rootDir set to this service.
 * Parent src/shared is copied first when it exists, then tsc must not
 * pull any file from outside services/extractor.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const serviceRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serviceRoot, '../..');
const sourceRoot = path.join(repoRoot, 'src/shared');

if (fs.existsSync(sourceRoot)) {
  const sync = spawnSync(process.execPath, [path.join(__dirname, 'sync-shared.cjs')], {
    stdio: 'inherit',
  });
  if (sync.status !== 0) process.exit(sync.status ?? 1);
}

const tscPath = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
const configPath = path.join(serviceRoot, 'tsconfig.isolated.json');
const compiled = spawnSync(process.execPath, [tscPath, '--noEmit', '-p', configPath], {
  cwd: repoRoot,
  stdio: 'inherit',
});
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

const ts = require(path.join(repoRoot, 'node_modules/typescript'));
const parsed = ts.getParsedCommandLineOfConfigFile(
  configPath,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      console.error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      process.exit(1);
    },
  },
);
if (!parsed) {
  console.error('failed to read tsconfig.isolated.json');
  process.exit(1);
}
const rootDir = parsed.options.rootDir ? path.resolve(parsed.options.rootDir) : '';
if (rootDir !== serviceRoot) {
  console.error('isolated rootDir must be the extractor directory');
  process.exit(1);
}
for (const fileName of parsed.fileNames) {
  const relative = path.relative(serviceRoot, fileName);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    console.error('isolated program includes a file outside the service: ' + fileName);
    process.exit(1);
  }
}
console.log('extractor compiles in isolation (' + parsed.fileNames.length + ' files)');

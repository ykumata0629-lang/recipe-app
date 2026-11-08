/**
 * Start the extractor without a separate TypeScript runner.
 * Compiles local .ts files with the typescript package already installed at the repo root.
 * The YouTube API key and extractor token hashes are read only from the environment.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (typeof request === 'string' && request.startsWith('.')) {
    const parentFile = parent && parent.filename ? parent.filename : __filename;
    const base = path.resolve(path.dirname(parentFile), request);
    if (request.endsWith('.ts') && fs.existsSync(base)) return base;
    if (fs.existsSync(base + '.ts')) return base + '.ts';
  }
  return origResolve.call(this, request, parent, isMain, options);
};

Module._extensions['.ts'] = function (mod, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: false,
    },
    fileName: filename,
  }).outputText;
  mod._compile(output, filename);
};

const { startServer } = require('./src/server.ts');
startServer();

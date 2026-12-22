/**
 * Compile the auth modules under test into loadable CommonJS.
 *
 * `npm run build` type-checks the whole app, but the refresh/401 logic needs to
 * actually *run* to be trusted: it involves timeouts, retries, cross-tab
 * coordination and session preservation. The test runner available here is
 * `node --test` (no vitest/jsdom), so the two source files are transpiled with
 * the TypeScript compiler that is already a dev dependency and executed against
 * a real local HTTP server with a fake browser global.
 *
 * Only `api.ts` + `auth.ts` are needed; `serverAddress` is stubbed because it
 * talks to Capacitor Preferences, which is irrelevant for the web build.
 *
 * Run indirectly: node --test frontend/tests/api-refresh.test.mjs
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(here, '..');
const require = createRequire(resolve(frontendRoot, 'package.json'));
const ts = require('typescript');

export const OUT_DIR = resolve(frontendRoot, '.tmp-tests');

function transpile(relativePath, outName) {
  const source = readFileSync(resolve(frontendRoot, relativePath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
    },
    fileName: relativePath,
  });
  writeFileSync(resolve(OUT_DIR, outName), outputText, 'utf8');
}

export function buildModules() {
  mkdirSync(OUT_DIR, { recursive: true });
  // Compiled files keep their original names so the CommonJS `require('./auth')`
  // emitted by tsc resolves; `.cjs` names would break that.
  writeFileSync(resolve(OUT_DIR, 'package.json'), '{"type":"commonjs"}', 'utf8');
  transpile('src/utils/auth.ts', 'auth.js');
  transpile('src/utils/api.ts', 'api.js');
  // The web build only ever uses the relative base URL.
  writeFileSync(
    resolve(OUT_DIR, 'serverAddress.js'),
    `"use strict";\n` +
      `Object.defineProperty(exports, "__esModule", { value: true });\n` +
      `exports.getApiBaseUrl = () => "/api/v1";\n` +
      `exports.resolveServerPath = (p) => p;\n` +
      `exports.isNativeApp = () => false;\n`,
    'utf8',
  );
  return {
    apiPath: resolve(OUT_DIR, 'api.js'),
    authPath: resolve(OUT_DIR, 'auth.js'),
  };
}

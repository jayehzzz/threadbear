// The mock runner (mock-runner/server.mjs) imports a few runner/src files, and
// CI installs only mock-runner's own packages for it, not runner's. On 30 Nov
// 2026 reviews.ts -> config.ts -> adapters/acp -> visual-tool.ts pulled in
// oxc-parser and every desktop.yml "Rust tests (with the mock runner)" job
// failed with ERR_MODULE_NOT_FOUND. This walks the same imports node loads and
// fails on any package mock-runner/package.json doesn't list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Value imports and re-exports, including side-effect imports; `import type`
// and `export type` are erased and load nothing.
const IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
// import('x') and require('x') with a literal name, wherever they sit: a
// top-level `await import('pkg')` fails at startup just the same, and one in
// a function fails the moment a spec reaches it.
const DYNAMIC = /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function specifiers(src: string): string[] {
  return [...src.matchAll(IMPORT), ...src.matchAll(DYNAMIC)].map((m) => m[1]);
}

function packageOf(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

test('the mock runner loads only packages mock-runner installs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'mock-runner/package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  const allowed = new Set(Object.keys(pkg.dependencies ?? {}));
  const start = path.join(repo, 'mock-runner/server.mjs');
  const from = new Map<string, string | undefined>([[start, undefined]]);
  const queue = [start];
  const missing: string[] = [];
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) {
        const next = path.resolve(path.dirname(file), spec);
        if (!from.has(next)) {
          from.set(next, file);
          queue.push(next);
        }
      } else if (!spec.startsWith('node:') && !allowed.has(packageOf(spec))) {
        const chain = [file];
        for (let f = from.get(file); f; f = from.get(f)) chain.push(f);
        missing.push(`${spec}, via ${chain.reverse().map((f) => path.relative(repo, f)).join(' -> ')}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'The mock runner would fail to start in CI. Cut the import chain (move the helper somewhere lighter) rather than adding the package to mock-runner.');
});

test('the scan sees dynamic imports and requires, not only static ones', () => {
  assert.deepEqual(specifiers("await import('oxc-parser');\nconst w = require(\"ws\");\nimport('./x.ts');"), ['oxc-parser', 'ws', './x.ts']);
  assert.deepEqual(specifiers("import type { A } from 'oxc-parser';\nimport fs from 'node:fs';"), ['node:fs']);
});

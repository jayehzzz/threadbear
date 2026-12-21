// check.sh --quick (what tb land runs) checks feature pairing and step
// definitions when a spec, its steps or features.md changed. On 13 Nov a board.feature with
// its id tag on the Feature line, not on each scenario, passed tb land and
// then failed the Desktop workflow on all three systems at that step
// (actions run 43435160875), holding up every desktop landing after it.
//
// This runs the real check.sh --quick --local in a throwaway checkout whose
// other steps are stand-ins that pass at once, so only what it picks to run
// is under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function checkout(feature: string, typecheck = 'true', stepCheck = '') {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tb-check-features-'));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const copy = (rel: string) => put(rel, fs.readFileSync(path.join(repo, rel), 'utf8'));
  copy('check.sh');
  fs.chmodSync(path.join(root, 'check.sh'), 0o755);
  copy('runner/scripts/find-node.sh');
  copy('runner/test/helpers/failed-files-reporter.mjs');
  copy('features/verify-pairing.mjs');
  // Every other step check.sh --quick runs, passing.
  put('runner/package.json', JSON.stringify({ scripts: { typecheck: 'true' } }));
  put('runner/node_modules/.package-lock.json', '{}');
  put('runner/test/helpers/clean-env.ts', '');
  put('runner/test/unit/ok.test.ts', "import { test } from 'node:test';\ntest('ok', () => {});\n");
  put('package.json', JSON.stringify({ scripts: { 'convex:typecheck': 'true', 'web:typecheck': 'true', 'web:test': 'true', lint: 'true', 'lint:files': 'true', 'lint:mock-runner': 'true' } }));
  put('node_modules/.package-lock.json', '{}');
  put('mock-runner/ok.mjs', '');
  put('scripts/unused-exports.mjs', '');
  put('docs/gpui-port/features.md', '| `highlights.board` | The board |\n');
  put('features/board.feature', feature);
  put('features/steps/board.steps.ts', '');
  // Use the real check script with a stand-in for Cucumber so the unit test
  // doesn't need the features package's dependencies.
  const { scripts: { check } } = JSON.parse(fs.readFileSync(path.join(repo, 'features/package.json'), 'utf8'));
  put('features/package.json', JSON.stringify({ scripts: { check, typecheck } }));
  put('features/check-steps.mjs', stepCheck);
  put('features/node_modules/.package-lock.json', '{}');
  return root;
}

function quick(root: string, changed: string[]) {
  const list = path.join(root, '.changed');
  fs.writeFileSync(list, changed.join('\n') + '\n');
  const env: NodeJS.ProcessEnv = { ...process.env, THREADBEAR_CHECK_CHANGED_FILE: list, THREADBEAR_NODE: process.execPath, TMPDIR: root };
  for (const k of Object.keys(env)) if (/^THREAD(BEAR|BARE)_CHECK_HOST$/.test(k)) delete env[k];
  const r = spawnSync('bash', [path.join(root, 'check.sh'), '--quick', '--local'], { env, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

// The tag on the Feature line only, as board.feature had it.
const featureWide = '@highlights.board\nFeature: The board\n\n  Scenario: It shows\n    Given nothing\n';
const perScenario = 'Feature: The board\n\n  @highlights.board\n  Scenario: It shows\n    Given nothing\n';

test('a spec whose scenarios have no id tag fails --quick', () => {
  const root = checkout(featureWide);
  try {
    const r = quick(root, ['features/board.feature']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^FAIL  feature pairing/m, r.out);
    assert.match(r.out, /board\.feature:4 has no features\.md id tag/, r.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the same spec tagged per scenario passes, and so does each kind of file it reads', () => {
  const root = checkout(perScenario);
  try {
    for (const changed of ['features/board.feature', 'features/steps/board.steps.ts', 'docs/gpui-port/features.md', 'features/verify-pairing.mjs']) {
      const r = quick(root, [changed]);
      assert.equal(r.status, 0, `${changed}: ${r.out}`);
      assert.match(r.out, /^ok    feature pairing/m, `${changed}: ${r.out}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a change nowhere near the specs skips it', () => {
  const root = checkout(featureWide);
  try {
    const r = quick(root, ['convex/x.ts']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^skip  feature pairing/m, r.out);
    assert.match(r.out, /^skip  features typecheck/m, r.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ambiguous step definitions fail --quick', () => {
  const root = checkout(perScenario, 'true', "console.error('Multiple matching step definitions found'); process.exitCode = 1;");
  try {
    const r = quick(root, ['features/steps/board.steps.ts']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^FAIL  feature pairing/m, r.out);
    assert.match(r.out, /Multiple matching step definitions found/, r.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The steps and tools are TypeScript Node runs as it is: before features/ had
// a tsconfig, a type error there showed up only when the Desktop workflow ran
// that spec. --quick typechecks them when they, or the one file outside
// features/ they import, changed.
test("a type error in the specs' steps fails --quick, and a change to what they import runs it", () => {
  // node, not `echo ...; exit 2`: npm runs scripts with cmd.exe on Windows,
  // where ; doesn't end a command and the stand-in passed.
  const root = checkout(perScenario, `node -e "console.log('steps/board.steps.ts(1,1): error TS2339: nope'); process.exit(2)"`);
  try {
    for (const changed of ['features/steps/board.steps.ts', 'desktop/scripts/own-folder.ts']) {
      const r = quick(root, [changed]);
      assert.equal(r.status, 1, `${changed}: ${r.out}`);
      assert.match(r.out, /^FAIL  features typecheck/m, `${changed}: ${r.out}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the specs' steps typechecking passes --quick", () => {
  const root = checkout(perScenario);
  try {
    const r = quick(root, ['features/support/world.ts']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^ok    features typecheck/m, r.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// features/ typechecks the runner files it imports without the runner's
// node_modules (CI installs only features'), so those files, and every file
// they import, even for types, may name only node: modules. On 15 Dec a type
// import of event-watch.ts (which imports zod) into protocol.ts turned the
// Desktop workflow red on every system (actions run 49438622519).
test('runner files the specs import need no runner packages', () => {
  const importsOf = (file: string) =>
    [...fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'/gm)].map(m => m[1]!);
  const tsIn = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
      e.name === 'node_modules' ? [] : e.isDirectory() ? tsIn(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
  const runnerSrc = path.join(repo, 'runner/src') + path.sep;
  const queue = ['support', 'steps', 'tools'].flatMap(d => tsIn(path.join(repo, 'features', d)))
    .flatMap(f => importsOf(f).filter(s => s.startsWith('.')).map(s => path.resolve(path.dirname(f), s)))
    .filter(f => f.startsWith(runnerSrc));
  assert.ok(queue.length > 0, 'the specs import nothing from runner/src: update this test');
  const seen = new Set<string>();
  const bad: string[] = [];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsOf(file)) {
      if (spec.startsWith('.')) queue.push(path.resolve(path.dirname(file), spec));
      else if (!spec.startsWith('node:')) bad.push(`${path.relative(repo, file)} imports '${spec}'`);
    }
  }
  assert.deepEqual(bad, []);
});

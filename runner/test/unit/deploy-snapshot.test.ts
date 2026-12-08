import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpDir } from '../helpers/tmp.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
const api = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../scripts/deploy-git.mjs')).href);
// @ts-expect-error: setup is a built-ins-only mjs.
import { checkedUpstream } from '../../../scripts/checked-upstream.mjs';

function fixture() {
  const root = tmpDir(); const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(repo, 'runner/src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'runner/src/main.ts'), 'export const value = "original";\n');
  fs.writeFileSync(path.join(repo, 'runner/.gitattributes'), 'src/main.ts export-ignore\n');
  g('add', '.'); g('commit', '-qm', 'original');
  return { root, repo, g, commit: g('rev-parse', 'HEAD') };
}

test('deploy installs commit blobs despite archive attributes, and its digest binds the installed bytes', () => {
  const { root, repo, commit } = fixture(); const dest = path.join(root, 'snapshot'); fs.mkdirSync(dest);
  const digest = api.snapshotCommit(repo, 'runner/', commit, dest, ['src']);
  assert.match(fs.readFileSync(path.join(dest, 'src/main.ts'), 'utf8'), /original/);
  assert.equal(api.snapshotDigest(dest, ['src']), digest);
  fs.writeFileSync(path.join(dest, 'src/main.ts'), 'changed');
  assert.notEqual(api.snapshotDigest(dest, ['src']), digest);
});

test('deploy refuses replacement refs and grafts before a snapshot is installed', () => {
  const { root, repo, g, commit } = fixture();
  fs.writeFileSync(path.join(repo, 'runner/src/main.ts'), 'substitute\n'); g('add', '.'); g('commit', '-qm', 'substitute');
  const later = g('rev-parse', 'HEAD'); g('replace', commit, later);
  assert.throws(() => api.snapshotCommit(repo, 'runner/', commit, path.join(root, 'dest'), ['src']), /replacement refs or grafts/);
  g('replace', '-d', commit); fs.writeFileSync(path.join(repo, '.git/info/grafts'), `${later}\n`);
  assert.throws(() => api.snapshotCommit(repo, 'runner/', commit, path.join(root, 'dest'), ['src']), /replacement refs or grafts/);
});

test('setup/deploy suppress fsmonitor, hooks and local transport commands', { skip: IS_WINDOWS }, () => {
  const { root, repo, g } = fixture();
  const marker = path.join(root, 'ran'); const hook = path.join(root, 'evil');
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  fs.copyFileSync(hook, path.join(root, 'reference-transaction'));
  g('config', 'core.fsmonitor', hook); g('config', 'core.hooksPath', root);
  assert.ok(api.gitResult(repo, ['status', '--porcelain']).ok);
  g('remote', 'add', 'origin', 'https://github.com/mikecann/threadbear.git');
  g('config', 'credential.helper', `!${hook}`); g('config', 'core.sshCommand', hook);
  g('config', 'url.ext::evil.insteadOf', 'https://github.com/');
  assert.ok(api.gitResult(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']).ok);
  const renamed = api.gitResult(repo, ['remote', 'rename', 'origin', 'upstream']);
  assert.ok(renamed.ok, renamed.stderr);
  assert.equal(checkedUpstream({ repo, mikesRepo: 'https://github.com/mikecann/threadbear.git' }).checked, false);
  assert.equal(fs.existsSync(marker), false);
});

import { deflateSync, inflateSync } from 'node:zlib';

for (const kind of ['blob', 'tree', 'commit'] as const) {
  test(`deploy verifies the ${kind} object's ID before trusting its contents`, () => {
    const { root, repo, g, commit } = fixture();
    const id = kind === 'commit' ? commit : g('rev-parse', kind === 'tree' ? `${commit}^{tree}` : `${commit}:runner/src/main.ts`);
    const file = path.join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
    const raw = inflateSync(fs.readFileSync(file)); const changed = Buffer.from(raw);
    // Keep the object syntactically valid, but store different bytes under
    // its old ID. Plain cat-file accepts this loose-object substitution.
    const nul = raw.indexOf(0);
    const at = kind === 'tree' ? raw.indexOf(32, nul + 1) + 1 : kind === 'commit' ? raw.indexOf(Buffer.from('author Test')) + 7 : nul + 1;
    changed[at] ^= 1;
    fs.chmodSync(file, 0o644); fs.writeFileSync(file, deflateSync(changed));
    assert.throws(() => api.snapshotCommit(repo, 'runner/', commit, path.join(root, 'dest'), ['src']), /does not hash to its ID/);
  });
}

test('installer reuse requires clean metadata and a digest matching the original commit and installed bytes', () => {
  const { root, repo, commit } = fixture(); const dest = path.join(root, 'release'); fs.mkdirSync(dest);
  const paths = api.RELEASE_PATHS; const snapshotSha256 = api.snapshotCommit(repo, 'runner/', commit, dest, paths);
  const write = (extra: object) => fs.writeFileSync(path.join(dest, 'release.json'), JSON.stringify({ commit, dirty: false, snapshotSha256, ...extra }));
  write({}); assert.equal(api.releaseMatches(path.join(repo, 'runner'), dest, commit), true);
  write({ dirty: true }); assert.equal(api.releaseMatches(path.join(repo, 'runner'), dest, commit), false);
  write({ snapshotSha256: undefined }); assert.equal(api.releaseMatches(path.join(repo, 'runner'), dest, commit), false);
  write({}); fs.writeFileSync(path.join(dest, 'src/main.ts'), 'changed');
  assert.equal(api.releaseMatches(path.join(repo, 'runner'), dest, commit), false);
});

test('snapshot validation refuses a case alias of a symlink before any destination writes', () => {
  const { root, repo, g } = fixture(); const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  const blob = (text: string) => execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: text, encoding: 'utf8' }).trim();
  const tree = (text: string) => execFileSync('git', ['-C', repo, 'mktree'], { input: text, encoding: 'utf8' }).trim();
  const payload = blob('payload\n'), link = blob(outside);
  const nested = tree(`100644 blob ${payload}\tmarker\n`);
  const src = tree(`120000 blob ${link}\tA\n040000 tree ${nested}\ta\n`);
  const runner = tree(`040000 tree ${src}\tsrc\n`), top = tree(`040000 tree ${runner}\trunner\n`);
  const commit = g('commit-tree', top, '-m', 'case collision'); const dest = path.join(root, 'snapshot'); fs.mkdirSync(dest);
  assert.throws(() => api.snapshotCommit(repo, 'runner/', commit, dest, ['src']), /Colliding release paths/);
  assert.deepEqual(fs.readdirSync(dest), []); assert.deepEqual(fs.readdirSync(outside), []);
});

test('installers copy the launch module from verified commit blobs rather than dirty files', () => {
  const { root, repo, g } = fixture();
  fs.writeFileSync(path.join(repo, 'runner/launch.mjs'), 'export const original = true;\n'); g('add', '.'); g('commit', '-qm', 'launcher');
  fs.writeFileSync(path.join(repo, 'runner/launch.mjs'), 'throw new Error("dirty");\n');
  const to = path.join(root, 'installed.mjs'); api.copyVerifiedLauncher(path.join(repo, 'runner'), to);
  assert.equal(fs.readFileSync(to, 'utf8'), 'export const original = true;\n');
});

test('backend snapshots include the shared image validator used by uploads and the website', async () => {
  const backend = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../scripts/backend-snapshot.mjs')).href);
  const repo = path.resolve(import.meta.dirname, '../../..');
  const commit = api.git(repo, ['rev-parse', 'HEAD']);
  const dest = tmpDir();
  const digest = api.snapshotCommit(repo, '', commit, dest, backend.EXPORT_PATHS);
  const helper = 'runner/src/image-budget.ts';
  const validator = await import(pathToFileURL(path.join(dest, helper)).href);
  assert.equal(validator.imageBudget(Buffer.from('not an image')), null);
  assert.match(fs.readFileSync(path.join(dest, 'convex/uploads.ts'), 'utf8'), /from '\.\.\/runner\/src\/image-budget\.ts'/);
  assert.match(fs.readFileSync(path.join(dest, 'web/src/budgeted-picture.tsx'), 'utf8'), /from '\.\.\/\.\.\/runner\/src\/image-budget'/);
  assert.ok(backend.FUNCTION_PATHS.includes(helper), 'a validator change redeploys uploads');
  assert.ok(backend.SITE_PATHS.includes(helper), 'a validator change rebuilds the website');
  fs.appendFileSync(path.join(dest, helper), '\n// changed shared policy\n');
  assert.notEqual(api.snapshotDigest(dest, backend.EXPORT_PATHS), digest);
});

for (const kind of ['file', 'symlink'] as const) {
  test(`an optional nested snapshot path does not install its ${kind} ancestor`, { skip: kind === 'symlink' && IS_WINDOWS }, () => {
    const { root, repo, g } = fixture();
    g('rm', '-r', 'runner');
    if (kind === 'symlink') fs.symlinkSync(root, path.join(repo, 'runner'));
    else fs.writeFileSync(path.join(repo, 'runner'), 'not a directory');
    g('add', 'runner'); g('commit', '-qm', 'ancestor');
    const dest = path.join(root, 'snapshot'); fs.mkdirSync(dest);
    api.snapshotCommit(repo, '', g('rev-parse', 'HEAD'), dest, ['runner/src/main.ts']);
    assert.deepEqual(fs.readdirSync(dest), []);
  });
}

test('a nested snapshot digest refuses a symlink ancestor even when its target has identical bytes', { skip: IS_WINDOWS }, () => {
  const root = tmpDir(); const dest = path.join(root, 'snapshot'); const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(dest, 'runner'), { recursive: true });
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'policy.ts'), 'verified bytes');
  fs.symlinkSync(outside, path.join(dest, 'runner/src'));
  assert.throws(() => api.snapshotDigest(dest, ['runner/src/policy.ts']), /snapshot parent is not a real directory/);
});

test('backend snapshots carry every runner file convex/ and web/ import', async () => {
  const backend = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../scripts/backend-snapshot.mjs')).href);
  const repo = path.resolve(import.meta.dirname, '../../..');
  for (const [dir, paths] of [['convex', backend.FUNCTION_PATHS], ['web/src', backend.SITE_PATHS]] as const) {
    for (const file of fs.readdirSync(path.join(repo, dir), { recursive: true, encoding: 'utf8' })) {
      // A web test isn't part of the site build (web/tsconfig.json leaves
      // them out), so a test helper it imports needn't ship.
      if (!/\.tsx?$/.test(file) || file.includes('_generated') || (dir === 'web/src' && /\.test\.tsx?$/.test(file))) continue;
      const full = path.join(repo, dir, file);
      for (const m of fs.readFileSync(full, 'utf8').matchAll(/from '((?:\.\.\/)+runner\/[^']+)'/g)) {
        const target = path.relative(repo, path.resolve(path.dirname(full), m[1])).replace(/\.ts$/, '') + '.ts';
        assert.ok(paths.includes(target.split(path.sep).join('/')), `${dir}/${file} imports ${target}, missing from backend-snapshot.mjs`);
      }
    }
  }
});

// The deploy copies only FUNCTION_PATHS into its clean folder, so a runner
// module convex/ imports and the list leaves out breaks the prod deploy
// after landing (artifact-tables.ts, 1 Dec 2026).
test('every runner module convex/ imports is in the deploy snapshot', async () => {
  const { FUNCTION_PATHS } = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../scripts/backend-snapshot.mjs')).href);
  const convex = path.resolve(import.meta.dirname, '../../../convex');
  const missing: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== '_generated' && entry.name !== 'node_modules') walk(file); continue; }
      if (!/\.tsx?$/.test(entry.name)) continue;
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/from '((?:\.\.\/)+runner\/[^']+)'/g)) {
        const rel = path.relative(path.resolve(convex, '..'), path.resolve(path.dirname(file), m[1]!)).replace(/\\/g, '/');
        const withExt = rel.endsWith('.ts') ? rel : `${rel}.ts`;
        if (!FUNCTION_PATHS.includes(withExt)) missing.push(`${path.relative(convex, file)} -> ${withExt}`);
      }
    }
  };
  walk(convex);
  assert.deepEqual(missing, []);
});

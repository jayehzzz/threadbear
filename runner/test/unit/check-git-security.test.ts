import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { deflateSync, inflateSync } from 'node:zlib';
import { tmpDir } from '../helpers/tmp.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
import { copyCheckGitFiles } from '../helpers/check-git-files.ts';
import { setup as setupRemote } from '../helpers/check-remote-harness.ts';
// @ts-expect-error built-ins-only setup script.
import { treeOf, releaseIn } from '../../../scripts/check-cache.mjs';
// @ts-expect-error built-ins-only deploy helper.
import { remoteChecks } from '../../scripts/deploy-steps.mjs';

function fixture() {
  const root = tmpDir();
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' });
  git('init', '-qb', 'main');
  fs.writeFileSync(path.join(root, 'a'), 'original\n');
  fs.writeFileSync(path.join(root, '.gitattributes'), 'a filter=trap diff=trap\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const marker = path.join(root, 'ran');
  const trap = path.join(root, 'trap.sh');
  fs.writeFileSync(trap, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  return { root, git, marker, trap };
}

test('check cache reads source files and release refs without executing source fsmonitor or clean filters', { skip: IS_WINDOWS }, () => {
  const f = fixture();
  f.git('config', 'core.fsmonitor', f.trap);
  f.git('config', 'filter.trap.clean', f.trap);
  f.git('remote', 'add', 'origin', 'https://example.test/fork.git');
  f.git('update-ref', 'refs/threadbear/upstream/2026-11-25', 'HEAD');
  fs.writeFileSync(path.join(f.root, 'a'), 'changed\n');
  const tree = treeOf(f.root) as Map<string, string>;
  assert.ok(tree.has('a'));
  const rel = releaseIn(f.root) as { name: string } | undefined;
  assert.equal(rel?.name, '2026-11-25');
  assert.equal(fs.existsSync(f.marker), false);
});

test('check cache releaseIn rejects replacement refs and substituted objects', () => {
  const f = fixture();
  f.git('remote', 'add', 'origin', 'https://example.test/fork.git');
  const head = f.git('rev-parse', 'HEAD').trim();
  f.git('update-ref', 'refs/threadbear/upstream/2026-11-25', head);
  assert.ok(releaseIn(f.root));
  f.git('replace', head, head);
  assert.equal(releaseIn(f.root), undefined);
  f.git('replace', '-d', head);
  const blob = f.git('rev-parse', 'HEAD:a').trim();
  const obj = path.join(f.root, '.git/objects', blob.slice(0, 2), blob.slice(2));
  const raw = inflateSync(fs.readFileSync(obj));
  raw[raw.indexOf(0) + 1] ^= 1;
  fs.chmodSync(obj, 0o644);
  fs.writeFileSync(obj, deflateSync(raw));
  assert.equal(releaseIn(f.root), undefined);
});

// Mike's own copy never takes a release's word, however its origin is
// written: a doubled slash, an ssh host alias, another ssh user or a local
// path all once read as a fork (Gemini's review of 187/188, 27 Nov 2026).
test("check cache releaseIn trusts a release only in a fork whose origin it can read, never Mike's however written", () => {
  const f = fixture();
  f.git('remote', 'add', 'origin', 'https://example.test/fork.git');
  f.git('update-ref', 'refs/threadbear/upstream/2026-11-25', 'HEAD');
  assert.ok(releaseIn(f.root), 'a fork on a readable address does');
  for (const url of [
    'git@github.com:/mikecann/threadbear.git',
    'https://github.com//mikecann/threadbear.git',
    'git@gh-work:mikecann/threadbear.git',
    'mike@github.com:mikecann/threadbear.git',
    'ssh://git@ssh.github.com/MikeCann/Threadbear/',
    '/Users/someone/dev/threadbear',
    './threadbear',
    'file:///Users/someone/dev/threadbear',
    'git://github.com/someone/threadbear.git',
    'https://example.test:8443/someone/threadbear.git',
  ]) {
    f.git('remote', 'set-url', 'origin', url);
    assert.equal(releaseIn(f.root), undefined, url);
  }
});

test('remoteChecks disables upstream release test-skipping during deployment', () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'check.sh'), '#!/bin/bash\n');
  let gotEnv: Record<string, string> | undefined;
  const ran = remoteChecks(['build-box'], root, { env: {} }, {
    say: () => {},
    node: process.execPath,
    spawn: (_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      gotEnv = opts.env;
      return { status: 0, output: '' };
    },
  });
  assert.equal(ran, true);
  assert.equal(gotEnv?.THREADBEAR_CHECK_TRUST_RELEASE, 'off');
});

// Both scripts list the checkout through the hardened wrapper, in one Node
// start (deploy-git.mjs --check-lists); check.sh's branch name through
// source_git.
test('check.sh and check-remote.sh list source files without executing repository programs', { skip: IS_WINDOWS }, () => {
  const f = fixture(); copyCheckGitFiles(f.root);
  f.git('config', 'core.fsmonitor', f.trap);
  f.git('config', 'filter.trap.clean', f.trap);
  f.git('config', 'diff.trap.textconv', f.trap);
  fs.writeFileSync(path.join(f.root, 'a'), 'changed\n');
  fs.writeFileSync(path.join(f.root, 'new.txt'), 'n\n');
  for (const file of ['check.sh', 'scripts/check-remote.sh']) {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../..', file), 'utf8');
    assert.match(source, /deploy-git\.mjs" --check-lists "\$ROOT"/, `${file} lists through --check-lists`);
  }
  const changed = path.join(f.root, '.changed'), files = path.join(f.root, '.files');
  execFileSync(process.execPath, [path.join(f.root, 'runner/scripts/deploy-git.mjs'), '--check-lists', f.root, changed, files], { stdio: 'pipe' });
  assert.match(fs.readFileSync(changed, 'utf8'), /^new\.txt$/m);
  assert.ok(fs.readFileSync(files).includes(Buffer.from('a\0')));
  const fn = /^source_git\(\) \{[\s\S]*?^\}/m.exec(fs.readFileSync(path.resolve(import.meta.dirname, '../../../check.sh'), 'utf8'))?.[0];
  assert.ok(fn, "check.sh reads its branch through the hardened wrapper");
  execFileSync('/bin/bash', ['-c', `${fn}\nsource_git rev-parse --abbrev-ref HEAD >/dev/null`, 'test'], { env: { ...process.env, ROOT: f.root, NODE: process.execPath }, stdio: 'pipe' });
  assert.equal(fs.existsSync(f.marker), false);
});

// "What changed from main" is from the main BRANCH. A bare `main` is a tag
// of that name first, and one on the thread's own tip made HEAD its own
// base: nothing committed read as changed, so every step chosen by what
// changed was skipped (Codex's review, 10 Dec 2026).
test('what changed is measured from the main branch, not a tag someone called main', () => {
  const f = fixture(); copyCheckGitFiles(f.root);
  f.git('checkout', '-qb', 'thread/x');
  fs.writeFileSync(path.join(f.root, 'committed.txt'), 'c\n');
  f.git('add', 'committed.txt'); f.git('commit', '-qm', 'work');
  f.git('tag', 'main', 'HEAD');
  const changed = path.join(f.root, '.changed');
  execFileSync(process.execPath, [path.join(f.root, 'runner/scripts/deploy-git.mjs'), '--check-lists', f.root, changed, '-'], { stdio: 'pipe' });
  assert.match(fs.readFileSync(changed, 'utf8'), /^committed\.txt$/m);
});

test('check-remote.sh full upload flow never executes repository fsmonitor or filters', { skip: IS_WINDOWS }, () => {
  const s = setupRemote({ h1: { state: 'free' } });
  const marker = path.join(s.fake, 'hostile-ran');
  const trap = path.join(s.fake, 'trap.sh');
  fs.writeFileSync(trap, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  const g = (...args: string[]) => execFileSync('git', ['-C', s.repo, ...args], { stdio: 'ignore' });
  g('config', 'core.fsmonitor', trap);
  g('config', 'filter.trap.clean', trap);
  g('config', 'diff.trap.textconv', trap);
  fs.writeFileSync(path.join(s.repo, '.gitattributes'), 'a.txt filter=trap diff=trap\n');
  fs.writeFileSync(path.join(s.repo, 'a.txt'), 'edited\n');
  const r = s.run('h1', 3600);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(marker), false, 'planted git helper must never run during check-remote.sh');
});

// The check host makes the copy a repo of its own. Its own global git config
// isn't the copy's to use: a filter or hook defined there (git-lfs's, say),
// picked by the copy's .gitattributes, ran on the copy's files (Gemini's
// review of 187/188, 27 Nov 2026).
test("the check host's copy is committed without the host's own git config", { skip: IS_WINDOWS }, () => {
  const root = tmpDir();
  const marker = path.join(root, 'host-filter-ran');
  const trap = path.join(root, 'trap.sh');
  fs.writeFileSync(trap, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  const hooks = path.join(root, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\nprintf ran >> '${marker}'\n`, { mode: 0o755 });
  const global = path.join(root, 'host-gitconfig');
  fs.writeFileSync(global, `[filter "trap"]\n\tclean = ${trap}\n\trequired = true\n[core]\n\thooksPath = ${hooks}\n[hook "audit"]\n\tcommand = ${trap}\n\tevent = pre-commit\n`);
  const copy = path.join(root, 'copy');
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, '.gitattributes'), 'a.txt filter=trap\n');
  fs.writeFileSync(path.join(copy, 'a.txt'), 'copied\n');
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../../scripts/check-remote.sh'), 'utf8');
  const fn = /^commit_copy\(\) \{[\s\S]*?^\}/m.exec(source)?.[0];
  assert.ok(fn, 'the host commits the copy through commit_copy');
  execFileSync('/bin/bash', ['-c', `${fn}\ncommit_copy "$1"`, 'test', copy], { env: { ...process.env, GIT_CONFIG_GLOBAL: global }, stdio: 'pipe' });
  assert.equal(execFileSync('git', ['-C', copy, 'show', 'HEAD:a.txt'], { encoding: 'utf8' }), 'copied\n', 'committed as the files are');
  assert.equal(fs.existsSync(marker), false, "the host's own filter or hook ran on the copy");
});

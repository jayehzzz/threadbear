// lint.yml's "Raised suppressions" step on a push to main: the counts are
// held against the commit before the push, which the checkout often hasn't
// got (a landing of several commits, with a depth of 2). A fetch of it that
// failed used to pass the step with a notice, so a bad moment on the network
// let a raised count through unchecked (Codex's review, 10 Dec 2026).
//
// The step's own lines are run here, taken from the workflow's text, in a
// shallow clone of a small repo. The raised count is for a file that isn't
// there, which scripts/check-suppressions.mjs refuses without starting
// ESLint, so this needs no packages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { IS_WINDOWS } from '../../src/platform.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/** The step's `run: |` block, as the shell GitHub gives it would see it. */
function stepLines(name: string): string {
  const lines = fs.readFileSync(path.join(ROOT, '.github/workflows/lint.yml'), 'utf8').split('\n');
  const at = lines.indexOf(`      - name: ${name}`);
  assert.ok(at >= 0, `lint.yml has a step called ${name}`);
  const run = lines.indexOf('        run: |', at);
  const next = lines.findIndex((l, i) => i > at && l.startsWith('      - name: '));
  assert.ok(run > at && (next < 0 || run < next), `${name} has a run block`);
  const body = lines.slice(run + 1, next < 0 ? undefined : next);
  return `${body.map((l) => l.replace(/^ {10}/, '')).join('\n')}\n`;
}

const text = (count: number) => `${JSON.stringify({ 'gone.js': { 'no-var': { count } } }, null, 2)}\n`;
const ZEROS = '0'.repeat(40);

function fixture() {
  const dir = fs.realpathSync(tmpDir('lint-workflow-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const src = path.join(dir, 'src');
  const origin = path.join(dir, 'origin.git');
  fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'check-suppressions.mjs'), path.join(src, 'scripts', 'check-suppressions.mjs'));
  git(src, 'init', '-q', '-b', 'main');
  // Three commits: the count as it was, another commit, then the count
  // raised with nothing in the code for it.
  const commits: string[] = [];
  for (const [n, count] of [[1, 1], [2, 1], [3, 2]] as const) {
    fs.writeFileSync(path.join(src, 'eslint-suppressions.json'), text(count));
    fs.writeFileSync(path.join(src, 'n.txt'), `${n}\n`);
    git(src, 'add', '-A');
    git(src, 'commit', '-qm', `commit ${n}`);
    commits.push(git(src, 'rev-parse', 'HEAD'));
  }
  git(dir, 'clone', '-q', '--bare', src, origin);
  // GitHub gives any commit it has by its name.
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const script = path.join(dir, 'step.sh');
  fs.writeFileSync(script, stepLines('Raised suppressions'));
  let n = 0;
  return {
    commits,
    origin: `file://${origin}`,
    // A checkout as the workflow's is: the last two commits, no more.
    // `sleep` is what the step's wait between tries runs here.
    run(before: string, opts: { origin?: string; sleep?: string } = {}) {
      const clone = path.join(dir, `clone-${n += 1}`);
      git(dir, 'clone', '-q', '--depth', '2', `file://${origin}`, clone);
      if (opts.origin) git(clone, 'remote', 'set-url', 'origin', opts.origin);
      const slept = path.join(dir, `slept-${n}`);
      fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\necho "$1" >>'${slept}'\n${opts.sleep ?? ''}\n`, { mode: 0o755 });
      const temp = path.join(dir, `temp-${n}`);
      fs.mkdirSync(temp);
      // GitHub's shell for a run block.
      const r = spawnSync('bash', ['-e', script], {
        cwd: clone, encoding: 'utf8',
        env: { ...env, PATH: `${bin}:${process.env.PATH}`, GITHUB_EVENT_NAME: 'push', BEFORE: before, RUNNER_TEMP: temp, CLONE: clone },
      });
      return { ...r, said: r.stdout + r.stderr, slept: fs.existsSync(slept) ? fs.readFileSync(slept, 'utf8').trim().split('\n') : [] };
    },
  };
}

const RAISED = /gone\.js {2}no-var: 2 written \(was 1\), ESLint finds 0/;
const NOWHERE = 'file:///nowhere/at/all.git';

test('lint.yml, raised suppressions on a push: the commit before is used where it is, or fetched', { skip: IS_WINDOWS }, () => {
  const f = fixture();
  // The commit before is in the checkout: nothing is fetched (origin can't
  // be reached here, and it isn't missed).
  const here = f.run(f.commits[1]!, { origin: NOWHERE });
  assert.equal(here.status, 1, here.said);
  assert.match(here.said, RAISED);
  assert.deepEqual(here.slept, []);
  // Two commits back, which a depth of 2 leaves out: fetched, then checked.
  const fetched = f.run(f.commits[0]!);
  assert.equal(fetched.status, 1, fetched.said);
  assert.match(fetched.said, RAISED);
  assert.deepEqual(fetched.slept, []);
});

test("lint.yml, raised suppressions on a push: a fetch that fails is tried again, and fails the step if it can't be had", { skip: IS_WINDOWS }, () => {
  const f = fixture();
  // The first fetch fails and the link comes back during the wait.
  const later = f.run(f.commits[0]!, { origin: NOWHERE, sleep: `git -C "$CLONE" remote set-url origin '${f.origin}'` });
  assert.equal(later.status, 1, later.said);
  assert.match(later.said, RAISED);
  assert.deepEqual(later.slept, ['5']);
  // Never: the step fails and says to run it again. It passed with a notice,
  // and the raised count went through unlooked at.
  const never = f.run(f.commits[0]!, { origin: NOWHERE });
  assert.equal(never.status, 1, never.said);
  assert.match(never.said, /::error::The commit before this push \([0-9a-f]{40}\) couldn't be fetched in 3 tries/);
  assert.match(never.said, /Re-run this job/);
  assert.doesNotMatch(never.said, RAISED);
  assert.deepEqual(never.slept, ['5', '10', '15']);
  // A push with no commit named before it at all is an odd event, not a
  // first push: failed the same way.
  assert.equal(f.run('', { origin: NOWHERE }).status, 1);
});

test('lint.yml, raised suppressions on a push: a first push has no commit before it, and is let by', { skip: IS_WINDOWS }, () => {
  const f = fixture();
  const first = f.run(ZEROS, { origin: NOWHERE });
  assert.equal(first.status, 0, first.said);
  assert.match(first.said, /::notice::This push has no commit before it/);
  assert.deepEqual(first.slept, []);
});

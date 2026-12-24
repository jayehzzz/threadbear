// GitHub's sign-in on the cloud runner (src/github-sign-in.ts), with a gh
// that says what GitHub's says and signs in when a file appears.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitHubSignIn } from '../../src/github-sign-in.ts';
import { nullLogger } from '../../src/log.ts';
import { testSkippedOnWindows } from '../helpers/platform.ts';

const test = testSkippedOnWindows("The pretend gh is a #! script, which Windows can't start as a program, and only the cloud runner, a Linux machine, signs in this way");

function fakeGh(says = "echo '! First copy your one-time code: AB12-CD34' >&2") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-gh-'));
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh
cd ${JSON.stringify(dir)}
case "$1 $2" in
  "api --hostname") [ -f in ] && echo octo ;;
  "auth setup-git") touch setup ;;
  "auth login") echo "$@" > args; ${says}
    while :; do [ -f entered ] && touch in && exit 0; [ -f refused ] && exit 1; sleep 0.02; done ;;
esac
`, { mode: 0o755 });
  return { signIn: new GitHubSignIn(nullLogger, gh), dir, touch: (f: string) => fs.writeFileSync(path.join(dir, f), ''), has: (f: string) => fs.existsSync(path.join(dir, f)) };
}
const settled = async (g: GitHubSignIn) => {
  while (g.waiting()) await new Promise((r) => setTimeout(r, 10));
};

test('it gives the code, keeps to one, and git uses the login once it is entered', async () => {
  const s = fakeGh();
  assert.deepEqual(await s.signIn.signIn('check'), { state: 'idle' });
  const waiting = { state: 'waiting', code: 'AB12-CD34', url: 'https://github.com/login/device' };
  assert.deepEqual(await s.signIn.signIn('start'), waiting);
  assert.equal(s.signIn.waiting(), true);
  assert.deepEqual(await s.signIn.signIn('start'), waiting);
  assert.deepEqual(await s.signIn.signIn('check'), waiting);
  s.touch('entered');
  await settled(s.signIn);
  assert.ok(s.has('setup'));
  assert.deepEqual(await s.signIn.signIn('check'), { state: 'signedIn', login: 'octo' });
});

test('one refused, stopped or without a code can be asked for again', async () => {
  const s = fakeGh();
  await s.signIn.signIn('start');
  s.touch('refused');
  await settled(s.signIn);
  assert.equal((await s.signIn.signIn('check')).state, 'failed');
  fs.rmSync(path.join(s.dir, 'refused'));
  assert.equal((await s.signIn.signIn('start')).state, 'waiting');
  assert.deepEqual(await s.signIn.signIn('cancel'), { state: 'idle' });
  assert.equal(s.signIn.waiting(), false);
  assert.equal((await fakeGh('exit 1').signIn.signIn('start')).state, 'failed');
});

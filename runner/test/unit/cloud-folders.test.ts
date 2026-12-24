// Cloud getting a repo and a login ready for a thread the main Mac starts
// there (src/cloud-folders.ts), with real git. A folder here stands in for
// GitHub, only for the clone and the fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudFolders, repoName, type CloudFoldersDeps } from '../../src/cloud-folders.ts';
import type { Account } from '../../src/protocol.ts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cloud-folders-')));
const hub = path.join(root, 'hub');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const at = (origin: string) => path.join(hub, new URL(origin).pathname.replace(/\.git$/, ''));
const network: Pick<CloudFoldersDeps, 'clone' | 'fetch'> = {
  clone: async (url, to) => {
    if (!fs.existsSync(at(url))) return { ok: false, reason: `Couldn't clone ${url}: could not read Username for 'https://github.com': terminal prompts disabled` };
    git(root, 'clone', '-q', at(url), to);
    git(to, 'remote', 'set-url', 'origin', url);
    return { ok: true };
  },
  fetch: async (top) => (git(top, 'fetch', '-q', at(git(top, 'config', 'remote.origin.url')), '+refs/heads/*:refs/remotes/origin/*'), { ok: true, stderr: '' }),
};

const ACCOUNTS = [
  { id: 'claude-main', provider: 'claude', title: '', configDir: '', email: 'Me@example.com' },
  { id: 'claude-2', provider: 'claude', title: '', configDir: '', email: 'two@example.com', signedOut: true },
] as unknown as Account[];
const LOGINS = [{ provider: 'claude', email: 'me@example.com' }];
const REPO = { origin: 'https://github.com/me/app', subfolder: 'web', baseBranch: 'main' };

let n = 0;
const SLOW = 100_000;
function make(over: Partial<CloudFoldersDeps> = {}) {
  const name = `case${++n}`;
  const bare = path.join(hub, 'me', 'app');
  fs.rmSync(hub, { recursive: true, force: true });
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  const mac = path.join(root, `${name}-mac`);
  execFileSync('git', ['init', '-q', '-b', 'main', mac]);
  const push = (file: string, branch = 'main') => {
    if (branch !== git(mac, 'branch', '--show-current')) git(mac, 'checkout', '-q', '-B', branch);
    fs.mkdirSync(path.join(mac, 'web'), { recursive: true });
    fs.writeFileSync(path.join(mac, 'web', file), 'x');
    git(mac, 'add', '.');
    git(mac, 'commit', '-q', '-m', file);
    git(mac, 'push', '-q', bare, `HEAD:${branch}`);
  };
  push('one');
  const work = path.join(root, `${name}-work`);
  const deps: CloudFoldersDeps = { work, scratch: path.join(root, `${name}-cloning`), now: () => Date.now(), accounts: () => ACCOUNTS, pick: (a) => a[0]?.id, folders: () => [], gitHubLogin: async () => undefined, ...network, ...over };
  // However slow git is on a busy machine.
  const cloud = new CloudFolders(deps, SLOW);
  return { cloud, deps, work, push, app: path.join(work, 'app') };
}

test('a repo is cloned once, and brought up to date for the next thread', async () => {
  const s = make();
  assert.deepEqual(await s.cloud.prepare({ repo: REPO, logins: LOGINS }), { state: 'ready', cwd: path.join(s.app, 'web'), accountId: 'claude-main' });
  assert.equal(s.cloud.busy(), false);
  s.push('two');
  assert.equal((await s.cloud.prepare({ repo: { ...REPO, origin: 'https://github.com/me/app.git' }, logins: LOGINS })).state, 'ready');
  assert.deepEqual(fs.readdirSync(s.work), ['app']);
  assert.ok(fs.existsSync(path.join(s.app, 'web', 'two')));
});

test('it goes to the branch asked for, unless that would move work of its own', async () => {
  const s = make();
  s.push('extra', 'feature');
  let time = 0;
  s.cloud = new CloudFolders({ ...s.deps, now: () => time }, SLOW);
  const go = async (repo: Partial<typeof REPO>) => (await s.cloud.prepare({ repo: { ...REPO, ...repo }, logins: LOGINS })) as { cwd: string; note?: string };
  const later = () => (time += 10 * 60_000);
  assert.equal((await go({ baseBranch: 'feature' })).note, undefined);
  assert.equal(git(s.app, 'branch', '--show-current'), 'feature');
  assert.match((await go({})).note!, /another thread there is using/, 'the first one may not have started yet');
  later();
  assert.match((await go({ baseBranch: 'gone' })).note!, /gone isn't on origin, so this started on feature/);
  fs.writeFileSync(path.join(s.app, 'web', 'mine'), 'x');
  assert.match((await go({})).note!, /changes of its own on feature/);
  git(s.app, 'add', '.');
  git(s.app, 'commit', '-q', '-m', 'mine');
  later();
  assert.match((await go({})).note!, /with commits origin doesn't have/);
  assert.equal(git(s.app, 'branch', '--show-current'), 'feature');
  const shared = new CloudFolders({ ...s.deps, folders: () => [{ cwd: path.join(s.app, 'web'), busy: false }] }, SLOW);
  git(s.app, 'reset', '-q', '--hard', 'origin/feature');
  assert.match(((await shared.prepare({ repo: REPO, logins: LOGINS })) as { note: string }).note, /another thread there is using/);
  const out = await go({ subfolder: '../..' });
  assert.equal(out.cwd, s.app, 'never outside the repo');
  assert.match(out.note!, /started at the top/);
});

test("files don't change under a thread at work, and only this makes and clears its own folders", async () => {
  let busy = true;
  const s = make();
  s.cloud = new CloudFolders({ ...s.deps, folders: () => [{ cwd: s.app, busy }] }, SLOW);
  await s.cloud.prepare({ repo: REPO, logins: LOGINS });
  const notes = path.join(s.work, '.cloning-notes');
  fs.mkdirSync(notes);
  s.push('two');
  assert.match(((await s.cloud.prepare({ repo: REPO, logins: LOGINS })) as { note: string }).note, /at work in this folder/);
  assert.equal(fs.existsSync(path.join(s.app, 'web', 'two')), false);
  busy = false;
  assert.equal(((await s.cloud.prepare({ repo: REPO, logins: LOGINS })) as { note?: string }).note, undefined);
  assert.ok(fs.existsSync(path.join(s.app, 'web', 'two')));
  await s.cloud.prepare({ repo: { ...REPO, origin: 'https://github.com/me/other' }, logins: LOGINS });
  assert.ok(fs.existsSync(notes));
});

test('a repo GitHub will not show asks for a sign-in, or says who cannot see it', async () => {
  const s = make();
  const repo = { ...REPO, origin: 'https://github.com/me/secret' };
  assert.deepEqual(await s.cloud.prepare({ repo, logins: LOGINS }), { state: 'github', repo: 'me/secret' });
  const signedIn = make({ gitHubLogin: async () => 'octo' });
  const r = (await signedIn.cloud.prepare({ repo, logins: LOGINS })) as { state: string; message: string };
  assert.equal(r.state, 'failed');
  assert.match(r.message, /no me\/secret, or that octo can't see it/);
  assert.deepEqual(fs.readdirSync(signedIn.work), [], 'nothing half cloned');
});

test('only a login named that works here, and no repo starts in the work folder', async () => {
  const s = make();
  assert.deepEqual(await s.cloud.prepare({ logins: LOGINS }), { state: 'ready', cwd: s.work, accountId: 'claude-main' });
  for (const logins of [[], [{ provider: 'claude', email: 'two@example.com' }], [{ provider: 'codex', email: 'me@example.com' }]]) assert.deepEqual(await s.cloud.prepare({ logins }), { state: 'noLogin' });
});

test('a slow clone answers that it is still going', async () => {
  const s = make();
  let clones = 0;
  const slow = new CloudFolders({ ...s.deps, clone: (...a) => (clones++, network.clone!(...a)) }, 0);
  assert.deepEqual(await slow.prepare({ repo: REPO, logins: LOGINS }), { state: 'working' });
  assert.equal(slow.busy(), true);
  while (slow.busy()) await new Promise((done) => setTimeout(done, 5));
  // What it came to is there for the next ask, rather than begun again.
  assert.equal((await slow.prepare({ repo: REPO, logins: LOGINS })).state, 'ready');
  assert.equal(clones, 1);
  assert.equal(repoName('https://github.com/me/app.git'), 'me/app');
  assert.equal(repoName('https://gitlab.com/me/app/'), 'gitlab.com/me/app');
});

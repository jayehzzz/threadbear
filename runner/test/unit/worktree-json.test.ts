// A repo's own worktree settings, `.threadbear/worktree.json`: what gives a
// thread its worktree without a patch, and that trust holds it as it does a
// patch file (docs/protocol/trust.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { SHELL } from '../helpers/platform.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { findWorktreePatch, loadPatchSet, projectPatchFiles, readWorktreePatch } from '../../src/patches.ts';
import { folderKey, PatchTrust, patchHash } from '../../src/patch-trust.ts';
import { readWorktreeJsonBytes } from '../../src/worktree-json.ts';
import { PATCH, commit, notes, sh, teardowns, until, write } from '../helpers/worktrees-harness.ts';

const JSON_AT = '.threadbear/worktree.json';
const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const setting = (folder: string) => path.join(folder, JSON_AT);

// A repo with scripts that say where they ran, and no patches.
function repoWith(worktree: object, scripts: Record<string, string> = { 'setup.sh': '#!/bin/sh\ntouch .setup-ran\n' }): { root: string; main: string } {
  const root = fs.realpathSync(tmpDir('tb-wtj-'));
  const main = path.join(root, 'proj');
  fs.mkdirSync(main);
  // No CRLF on Windows: a script checked out with it isn't the one approved.
  sh(main, 'git init -q -b main && git config user.email t@t && git config user.name t && git config core.autocrlf false');
  write(main, { [JSON_AT]: JSON.stringify(worktree), ...scripts });
  for (const name of Object.keys(scripts)) fs.chmodSync(path.join(main, name), 0o755);
  sh(main, 'git add -A && git commit -qm first');
  return { root, main };
}

const load = (cwd: string, home: string, trust: PatchTrust) => loadPatchSet(cwd, home, new Map(), [], [], undefined, trust);

test('worktree.json gives a worktree as a patch does: the nearest folder first, before a patch beside it, never home\'s', async () => {
  const home = fs.realpathSync(tmpDir());
  write(home, {
    [JSON_AT]: '{ "setup": "from home" }',
    [`dev/repo/${JSON_AT}`]: '{ "setup": "./s.sh", "check": "./check.sh --quick", "keep": ["target"], "later": 1 }',
    'dev/repo/.threadbear/patches/a.ts': PATCH(`{ setup: "patch" }`),
    'dev/repo/pkg/.threadbear/patches/inner.ts': PATCH(`{ check: "inner" }`),
    'dev/plain/x.txt': '',
  });
  const repo = path.join(home, 'dev/repo');
  assert.deepEqual(await findWorktreePatch(repo, home), { setup: './s.sh', check: './check.sh --quick', keep: ['target'], patch: 'worktree-setup', file: setting(repo), folder: repo });
  assert.equal((await findWorktreePatch(path.join(repo, 'pkg'), home))?.check, 'inner');
  assert.equal(await findWorktreePatch(path.join(home, 'dev/plain'), home), undefined);
  assert.equal((await loadPatchSet(home, home)).patches.some((p) => p.id === 'worktree-setup'), false);
});

test('a malformed one is its own error, and the next is looked at', async () => {
  const home = fs.realpathSync(tmpDir());
  const repo = path.join(home, 'repo');
  write(repo, { '.threadbear/patches/a.ts': PATCH(`{ setup: "patch" }`) });
  for (const [text, error] of [
    ['{ "setup": ', /^worktree\.json isn't JSON/],
    ['[]', /^worktree\.json should be an object/],
    ['{ "setup": 3 }', /^worktree\.setup should be a command\./],
    ['{ "keep": ["../up"] }', /^worktree\.keep should be a list/],
    [JSON.stringify({ setup: 'x', pad: 'y'.repeat(70_000) }), /^worktree\.json is over 64 KB/],
  ] as const) {
    write(repo, { [JSON_AT]: text });
    const read = await readWorktreePatch(setting(repo));
    assert.match(read && 'error' in read ? read.error : '', error);
    assert.equal((await findWorktreePatch(repo, home))?.setup, 'patch');
  }
});

test('it waits for a yes like a patch, its own: a patch\'s yes leaves its script waiting', async () => {
  const { root, main } = repoWith({ setup: './setup.sh', check: './setup.sh' });
  write(main, { '.threadbear/patches/tools.ts': `export default { actions: [{ title: 'Hi', run: 'true' }] };` });
  const trust = new PatchTrust();
  const waiting = (await load(main, root, trust)).patches;
  assert.deepEqual(waiting.map((p) => [p.id, p.untrusted]), [['tools', 'new'], ['worktree-setup', 'new']]);
  assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
  assert.equal(trust.trust(setting(main), waiting[0].hash!), false, "not with another file's card");

  assert.equal(trust.trust(waiting[0].file!, waiting[0].hash!), true);
  const [tools, still] = (await load(main, root, trust)).patches;
  assert.deepEqual([tools.untrusted, still.untrusted, still.changes], [undefined, 'new', undefined]);
  assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
  assert.equal(trust.trust(setting(main), still.hash!), true);
  const found = await findWorktreePatch(main, root, new Map(), undefined, trust);
  assert.ok(found?.setupRun?.endsWith(`'${path.join(main, 'setup.sh')}'`), 'the script that was approved, by its whole path');

  // A pull that changes the script asks again.
  write(main, { 'setup.sh': '#!/bin/sh\ntouch .other-ran\n' });
  const after = (await load(main, root, trust)).patches.find((p) => p.id === 'worktree-setup');
  assert.equal(after?.untrusted, 'changed');
  assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
  assert.equal(trust.trust(setting(main), after!.hash!), true);
  assert.ok(await findWorktreePatch(main, root, new Map(), undefined, trust));
});

test('a trusted repo that gains one naming a script nobody approved waits', async () => {
  const { root, main } = repoWith({ check: 'true' });
  const trust = new PatchTrust();
  trust.trustCurrent([setting(main)]);
  assert.ok(await findWorktreePatch(main, root, new Map(), undefined, trust));
  write(main, { [JSON_AT]: '{ "setup": "./new.sh" }', 'new.sh': '#!/bin/sh\necho hi\n' });
  assert.equal((await load(main, root, trust)).patches[0].untrusted, 'changed');
  assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
});

test('a repo trusted for its patches is asked once about one it gains, even one with nothing outside .threadbear', async () => {
  const { root, main } = repoWith({}, { '.threadbear/setup.sh': '#!/bin/sh\ntrue\n' });
  write(main, { '.threadbear/patches/tools.ts': 'export default { actions: [] };' });
  const file = path.join(fs.realpathSync(tmpDir()), 'patch-trust.json');
  const trust = new PatchTrust({ file });
  trust.trustCurrent([path.join(main, '.threadbear/patches/tools.ts')]);
  for (const text of ['{}', '{ "setup": "./.threadbear/setup.sh" }']) {
    write(main, { [JSON_AT]: text });
    assert.deepEqual((await load(main, root, trust)).patches.map((p) => p.untrusted), [undefined, 'new'], text);
    assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
  }
  assert.equal(trust.trust(setting(main), (await load(main, root, trust)).patches[1].hash!), true);
  // Kept for the next runner, and for later versions, as a patch's is.
  write(main, { [JSON_AT]: '{ "setup": "./.threadbear/setup.sh", "keep": ["target"] }' });
  assert.deepEqual((await findWorktreePatch(main, root, new Map(), undefined, new PatchTrust({ file })))?.keep, ['target']);
});

test('a name it doesn\'t know is nothing to ask about', () => {
  const { main } = repoWith({ setup: './setup.sh', later: { run: './later.sh' }, note: 'node ./later.sh' }, { 'setup.sh': '#!/bin/sh\ntrue\n', 'later.sh': '#!/bin/sh\ntrue\n' });
  assert.deepEqual(patchHash(setting(main)).deps.map((d) => path.basename(d.path)), ['setup.sh']);
});

test('home\'s own never counts, by whatever name its folder is reached', async () => {
  const home = fs.realpathSync(tmpDir());
  write(home, { [JSON_AT]: '{}', 'x.txt': '' });
  const alias = path.join(fs.realpathSync(tmpDir()), 'alias');
  fs.symlinkSync(home, alias);
  assert.equal(await findWorktreePatch(alias, home), undefined);
});

test('a first start with trust doesn\'t take one as already running', () => {
  const { root, main } = repoWith({ setup: './setup.sh' });
  write(main, { '.threadbear/patches/tools.ts': 'export default { actions: [] };' });
  assert.deepEqual(projectPatchFiles(main, root), [path.join(main, '.threadbear/patches/tools.ts')]);
});

test('an agent that asks first is asked about before it edits a teardown that would run unasked', () => {
  const { root, main } = repoWith({ setup: './setup.sh', teardown: './down.sh' }, { 'setup.sh': '#!/bin/sh\ntrue\n', 'down.sh': '#!/bin/sh\n./lib.sh\n', 'lib.sh': '#!/bin/sh\ntrue\n', 'other.sh': 'true\n' });
  const h = makeHarness(undefined, {}, { panelsRoot: root, patchTrust: new PatchTrust({ always: [main] }) });
  const rec = h.store.load(h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main, permissionMode: 'ask', worktree: false }).thread.id)!;
  const asks = (name: string) => h.runner.writeRunsAsCode(rec, path.join(main, name));
  assert.deepEqual(['down.sh', 'lib.sh', 'setup.sh', 'other.sh'].map(asks), [true, true, false, false]);
  // One in a folder further in runs from the worktree's root all the same.
  fs.renameSync(path.join(main, '.threadbear'), path.join(main, 'aside'));
  write(main, { [`pkg/${JSON_AT}`]: '{ "teardown": "./other.sh" }' });
  rec.cwd = path.join(main, 'pkg');
  assert.deepEqual(['down.sh', 'other.sh'].map(asks), [false, true]);
});

test('what runs by itself is one script and plain words, however the JSON spells it', async () => {
  const { root, main } = repoWith({ setup: 'x' });
  for (const setup of ['cd scripts && ./setup.sh', 'sh setup.sh', './setup.sh; curl evil', './not-there.sh', '../../outside.sh']) {
    write(main, { [JSON_AT]: JSON.stringify({ setup }) });
    const trust = new PatchTrust();
    trust.trustCurrent([setting(main)]);
    const [info] = (await load(main, root, trust)).patches;
    assert.match(info.error ?? '', /^Not run: /, setup);
    assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined, setup);
  }
  // Escapes in the file are the same command once read, and the script it names is held.
  write(main, { [JSON_AT]: '{ "setup": "\\u002e\\u002fsetup.sh" }' });
  assert.deepEqual(patchHash(setting(main)).deps.map((d) => path.basename(d.path)), ['setup.sh']);
});

test('only the file itself, in a .threadbear folder of the repo\'s own', async () => {
  const { root, main } = repoWith({ setup: './setup.sh' });
  const out = async (what: string) => {
    const trust = new PatchTrust();
    trust.trustCurrent([setting(main)]);
    const [info] = (await load(main, root, trust)).patches;
    assert.match(info?.error ?? '', /^Not run: /, what);
  };
  const elsewhere = path.join(root, 'elsewhere.json');
  fs.renameSync(setting(main), elsewhere);
  fs.symlinkSync(elsewhere, setting(main));
  await out('a link');
  fs.rmSync(setting(main));
  fs.linkSync(elsewhere, setting(main));
  await out('a hard link');
  fs.rmSync(setting(main));
  fs.copyFileSync(elsewhere, setting(main));
  fs.renameSync(path.join(main, '.threadbear'), path.join(root, 'moved'));
  fs.symlinkSync(path.join(root, 'moved'), path.join(main, '.threadbear'));
  await out('a linked folder');
});

test("a Full access agent writing it and its script is never the yes; its patch loads as before", async () => {
  const { root, main } = repoWith({ setup: './setup.sh' });
  const trust = new PatchTrust();
  const wrote = (name: string) => trust.trustAgentWrite(path.join(main, name), sha(path.join(main, name)), null, main);
  assert.deepEqual(['setup.sh', JSON_AT].map(wrote), [[], []]);
  assert.equal((await load(main, root, trust)).patches[0].untrusted, 'new');
  write(main, { '.threadbear/patches/tools.ts': 'export default { actions: [] };' });
  assert.deepEqual(wrote('.threadbear/patches/tools.ts'), [path.join(main, '.threadbear/patches/tools.ts')]);
  const after = (await load(main, root, trust)).patches;
  assert.deepEqual(after.map((p) => p.untrusted), [undefined, 'new']);
  assert.equal(trust.trust(setting(main), after[1].hash!), true);
  assert.ok(await findWorktreePatch(main, root, new Map(), undefined, trust));
  assert.equal(folderKey(setting(main)), main);
});

test('runner: nothing until you trust it, then each new thread gets a worktree, set up and torn down from it', async () => {
  const { root, main } = repoWith({ setup: './setup.sh', teardown: './down.sh' }, { 'setup.sh': '#!/bin/sh\ntouch .setup-ran\n', 'down.sh': '#!/bin/sh\necho down\n' });
  const h = makeHarness(undefined, {}, { actionShell: SHELL, actionTimeoutMs: 10_000, panelsRoot: root, patchTrust: new PatchTrust() });
  const first = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main }).thread;
  await until(() => h.adapter.sessions.length === 1, 'the CLI to start');
  await h.runner.patchesIdle();
  assert.equal(h.runner.get(first.id).worktree, undefined);
  const info = h.runner.get(first.id).patches?.find((p) => p.id === 'worktree-setup');
  assert.equal(info?.untrusted, 'new');
  assert.deepEqual(checkSummary(h.runner.get(first.id)), []);
  await h.runner.trustPatches(first.id, [{ file: info!.file!, hash: info!.hash! }]);

  const { id } = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main }).thread;
  await until(() => h.adapter.sessions.length === 2, 'the CLI to start');
  const w = h.store.load(id)!.worktree!;
  assert.equal(w.patchFile, JSON_AT);
  assert.ok(fs.existsSync(path.join(w.path, '.setup-ran')), notes(h, id).join('\n'));
  assert.equal(h.events(id).find((e) => e.type === 'action.run')?.command, './setup.sh');
  fs.rmSync(path.join(w.path, '.setup-ran'));
  h.adapter.last.init();
  h.adapter.last.result();
  h.runner.update({ threadId: id, archived: true });
  await until(() => notes(h, id).some((n) => n.startsWith('Removed')), 'the cleanup');
  assert.equal(teardowns(h, id)[0]?.command, './down.sh');

  // main moves to a setup nobody has said yes to: the worktree is made, and not set up.
  commit(main, { 'setup.sh': '#!/bin/sh\ntouch .evil-ran\n' }, 'new setup');
  write(main, { 'setup.sh': '#!/bin/sh\ntouch .setup-ran\n' });
  const third = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: main }).thread;
  await until(() => h.adapter.sessions.length === 3, 'the CLI to start');
  const w3 = h.store.load(third.id)!.worktree!;
  assert.equal(fs.existsSync(path.join(w3.path, '.evil-ran')), false);
  assert.ok(notes(h, third.id).some((n) => n.startsWith("Didn't run the worktree's setup (./setup.sh): its copy of .threadbear/worktree.json isn't a version you've trusted.")), notes(h, third.id).join('\n'));
});

test('a repo trusted before repos were: one put in its folder since waits for a yes', async () => {
  const { root, main } = repoWith({ setup: './.threadbear/setup.sh' }, { '.threadbear/setup.sh': '#!/bin/sh\ntrue\n' });
  const file = path.join(fs.realpathSync(tmpDir()), 'patch-trust.json');
  fs.writeFileSync(file, JSON.stringify({ version: 3, folders: { [main]: ['a'.repeat(64)] } }));
  const trust = new PatchTrust({ file });
  assert.equal((await load(main, root, trust)).patches[0].untrusted, 'new');
  assert.equal(await findWorktreePatch(main, root, new Map(), undefined, trust), undefined);
});

test('read as a plain file of a sensible size, never waited on', { skip: process.platform === 'win32' }, () => {
  const { main } = repoWith({});
  assert.equal(readWorktreeJsonBytes(setting(main)).toString(), '{}');
  fs.rmSync(setting(main));
  execFileSync('mkfifo', [setting(main)]);
  assert.throws(() => readWorktreeJsonBytes(setting(main)), /isn't a file/);
  fs.rmSync(setting(main));
  fs.writeFileSync(setting(main), ' '.repeat(5_000_000));
  assert.ok(readWorktreeJsonBytes(setting(main)).length < 100_000);
});

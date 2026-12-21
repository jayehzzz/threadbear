import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { execFileSync } from 'node:child_process';
import { CONVEX_CLI, ConvexKeys, cliError, convexFolderFor } from '../../src/convex-keys.ts';
import { ErrorCode, type RpcError } from '../../src/protocol.ts';
import type { CommandOutcome } from '../../src/patches.ts';
import { IS_WINDOWS, SHELL } from '../helpers/platform.ts';

// Stands in for `convex deployment token create ... --save-env <file>`.
function fakeCli(key = 'dev:calm-cat-1|secretsecret') {
  const calls: { command: string; cwd: string }[] = [];
  const run = async (command: string, cwd: string): Promise<CommandOutcome> => {
    calls.push({ command, cwd });
    const file = /--save-env '([^']+)'/.exec(command)?.[1];
    if (file) fs.writeFileSync(file, `CONVEX_DEPLOY_KEY=${key}\n`);
    return { ok: true, text: '✔ Saved deploy key', truncated: false, durationMs: 1 };
  };
  return { calls, run };
}

test('a deploy key is made once per deployment, kept private, and made again on renew', async () => {
  const dir = path.join(tmpDir(), 'secrets', 'convex-panels');
  const cli = fakeCli();
  const keys = new ConvexKeys(dir, cli.run, 'Alexs-MacBook.local');
  const [a, b] = await Promise.all([keys.key('calm-cat-1', '/proj'), keys.key('calm-cat-1', '/proj')]);
  assert.equal(a, 'dev:calm-cat-1|secretsecret');
  assert.equal(b, a);
  assert.equal(cli.calls.length, 1, 'two panels opening together make one key');
  const name = /token create (threadbear-panel-alexs-macbook-[0-9a-f]{6}) --deployment calm-cat-1 --save-env '/.exec(cli.calls[0].command)?.[1];
  assert.ok(name, cli.calls[0].command);
  assert.ok(cli.calls[0].command.startsWith(`${CONVEX_CLI} deployment token create `), cli.calls[0].command);
  assert.equal(cli.calls[0].cwd, '/proj');
  const file = path.join(dir, 'calm-cat-1.json');
  // NTFS has no modes; the user's profile folder is already private to them.
  if (!IS_WINDOWS) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  if (!IS_WINDOWS) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(dir), ['calm-cat-1.json'], 'the CLI\'s scratch file is gone');
  assert.equal(await keys.key('calm-cat-1', '/proj'), a);
  assert.equal(cli.calls.length, 1, 'kept for next time');
  // Renewing takes the old key off Convex, then makes one with a new name
  // (names are unique on a deployment).
  await keys.key('calm-cat-1', '/proj', true);
  assert.equal(cli.calls[1].command, `${CONVEX_CLI} deployment token delete ${name} --deployment calm-cat-1`);
  assert.match(cli.calls[2].command, /token create threadbear-panel-alexs-macbook-[0-9a-f]{6} /);
  assert.ok(!cli.calls[2].command.includes(name!));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).name, /token create (\S+)/.exec(cli.calls[2].command)![1]);
});

// A login file the fake CLI is "signed in" with.
function loginFile(signedIn = true) {
  const file = path.join(tmpDir(), 'config.json');
  if (signedIn) fs.writeFileSync(file, JSON.stringify({ accessToken: 'tok' }));
  return file;
}

const failing = (text: string) => async (): Promise<CommandOutcome> => ({ ok: false, text, truncated: false, durationMs: 1 });

test('a failed CLI call says why in plain words, with a code the panel acts on, and makes no key file', async () => {
  const dir = path.join(tmpDir(), 'convex-panels');
  // Real convex 1.48 output, signed out.
  const out = new ConvexKeys(dir, failing('\x1b[31m✖ Creating a deploy key requires being logged in with a personal access token. Run npx convex login and try again.\x1b[0m\n'), 'mac-mini.tail1234.ts.net', { configFile: loginFile(false) });
  await assert.rejects(out.key('calm-cat-1', '/proj'), (e: RpcError) => e.code === ErrorCode.convexSignedOut
    && /The Convex CLI on mac-mini isn't signed in to Convex/.test(e.message) && !e.message.includes('tail1234'));
  assert.deepEqual(fs.readdirSync(dir), []);
  // An expired login still has a token in the file: the CLI's 401 says so.
  const expired = new ConvexKeys(dir, failing('✖ Error fetching GET https://api.convex.dev/api/x 401 Unauthorized: MissingAccessToken'), 'mac', { configFile: loginFile() });
  await assert.rejects(expired.key('calm-cat-1', '/proj'), (e: RpcError) => e.code === ErrorCode.convexSignedOut);
  const elsewhere = new ConvexKeys(dir, failing("✖ You don't have access to the selected project. Run `npx convex dev` to select a different project."), 'mac', { configFile: loginFile() });
  await assert.rejects(elsewhere.key('calm-cat-1', '/proj', false, { team: 'acme' }), (e: RpcError) => e.code === ErrorCode.convexNoAccess
    && /can't reach calm-cat-1, which is on the team acme\. Sign in with an account on that team/.test(e.message));
  const odd = new ConvexKeys(dir, failing('✖ Something else broke'), 'mac', { configFile: loginFile() });
  await assert.rejects(odd.key('calm-cat-1', '/proj'), (e: RpcError) => e.code === ErrorCode.other && /The Convex CLI said: Something else broke/.test(e.message));
  await assert.rejects(odd.key('x; rm -rf ~', '/proj'), /isn't a Convex deployment name/);
  assert.equal(cliError(''), 'the Convex CLI gave no reason');
});

test('the project folder for a deployment is the thread\'s or one of its projects\'', () => {
  const home = tmpDir();
  const mk = (rel: string, deployment: string) => {
    const dir = path.join(home, rel);
    fs.mkdirSync(path.join(dir, 'convex'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, '.env.local'), `CONVEX_DEPLOYMENT=dev:${deployment}\n`);
    return dir;
  };
  const app = mk('dev/app', 'app-1');
  const web = mk('dev/web', 'web-2');
  fs.mkdirSync(path.join(app, 'src'));
  assert.equal(convexFolderFor('app-1', [path.join(app, 'src'), web], home), app);
  assert.equal(convexFolderFor('web-2', [path.join(app, 'src'), web], home), web);
  assert.equal(convexFolderFor('other-3', [app, web], home), undefined);
});

test('deployment choices resolve dev and prod through the CLI without changing project settings or making keys', async () => {
  const folder = tmpDir();
  fs.writeFileSync(path.join(folder, '.env.local'), 'CONVEX_DEPLOYMENT=dev:calm-cat-1\n');
  const calls: string[] = [];
  const keys = new ConvexKeys(path.join(folder, 'keys'), async (command, cwd) => {
    assert.equal(cwd, folder);
    calls.push(command);
    return { ok: true, text: JSON.stringify(command.includes('--deployment prod')
      ? 'https://busy-bear-2.ap-southeast-2.convex.cloud' : 'https://calm-cat-1.convex.cloud'), truncated: false, durationMs: 1 };
  });
  const configured = { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud' };
  const listed = await keys.deployments(folder, configured);
  assert.deepEqual(listed, { deployments: [
    { ...configured, label: 'Development' },
    { deployment: 'busy-bear-2', deploymentUrl: 'https://busy-bear-2.ap-southeast-2.convex.cloud', label: 'Production' },
  ] });
  assert.ok(calls.every(c => c.startsWith(`${CONVEX_CLI} run --inline-query`) && !c.includes('--push') && !c.includes('token')));
  assert.deepEqual(await keys.deployments(folder, configured), listed);
  assert.equal(calls.length, 2, 'discovery is cached');
  await keys.deployments(folder, configured, true);
  assert.equal(calls.length, 4, 'refresh bypasses the cache');
  assert.equal(fs.readFileSync(path.join(folder, '.env.local'), 'utf8'), 'CONVEX_DEPLOYMENT=dev:calm-cat-1\n');
  assert.ok(!fs.existsSync(path.join(folder, 'keys')));
});

test('unavailable choices leave the configured deployment usable and explain why', async () => {
  const folder = tmpDir();
  const configured = { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud' };
  const keys = new ConvexKeys(path.join(folder, 'keys'), async () => ({ ok: false, text: 'No production deployment', truncated: false, durationMs: 1 }), 'mac', { configFile: loginFile() });
  const listed = await keys.deployments(folder, configured);
  assert.deepEqual(listed.deployments, [{ ...configured, label: 'Configured' }]);
  assert.match(listed.note!, /Production: No production deployment/);
});

// THREADBEAR-6: a project on convex 1.32 has no `deployment token` command
// or `--inline-query`, so its own CLI printed its help instead. The runner's
// own CLI works in any project folder, whatever version the project is on.
test('the runner\'s own Convex CLI is used, not the project\'s older one', () => {
  const folder = tmpDir();
  const old = path.join(folder, 'node_modules', 'convex');
  fs.mkdirSync(path.join(old, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ name: 'convex', version: '1.32.0', bin: { convex: 'bin/main.js' } }));
  fs.writeFileSync(path.join(old, 'bin', 'main.js'), 'console.log("Usage: convex [options] [command]")');
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ dependencies: { convex: '1.32.0' } }));
  const help = (args: string) => execFileSync(SHELL[0], [SHELL[1], `${CONVEX_CLI} ${args} --help`], { cwd: folder, encoding: 'utf8' });
  assert.match(help('deployment token create'), /Creates a deploy key/);
  assert.match(help('deployment token delete'), /Usage: convex deployment token delete/);
  assert.match(help('run'), /--inline-query/);
});

test('signed out, the deployment list says so once instead of the CLI\'s error twice', async () => {
  const folder = tmpDir();
  const configured = { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud' };
  const keys = new ConvexKeys(path.join(folder, 'keys'), failing('✖ 401 Unauthorized: MissingAccessToken'), 'mac', { configFile: loginFile(false) });
  const listed = await keys.deployments(folder, configured);
  assert.deepEqual(listed, { deployments: [{ ...configured, label: 'Configured' }], note: "Sign in to Convex to list the project's other deployments." });
});

test('a saved key that Convex says is revoked is replaced by itself; the check only goes to the deployment\'s own address', async () => {
  const dir = path.join(tmpDir(), 'convex-panels');
  const cli = fakeCli();
  const checked: string[] = [];
  let verdict: 'ok' | 'bad' = 'ok';
  const keys = new ConvexKeys(dir, cli.run, 'mac', { configFile: loginFile(), checkKey: async (url) => { checked.push(url); return verdict; } });
  const at = { deploymentUrl: 'https://calm-cat-1.ap-southeast-2.convex.cloud' };
  await keys.key('calm-cat-1', '/proj', false, at);
  assert.equal(cli.calls.length, 1);
  assert.deepEqual(checked, [], 'a key just made isn\'t checked');
  await keys.key('calm-cat-1', '/proj', false, at);
  assert.deepEqual(checked, ['https://calm-cat-1.ap-southeast-2.convex.cloud']);
  assert.equal(cli.calls.length, 1, 'a working key is kept');
  verdict = 'bad';
  await keys.key('calm-cat-1', '/proj', false, at);
  assert.match(cli.calls[1].command, /deployment token delete threadbear-panel-mac-/);
  assert.match(cli.calls[2].command, /deployment token create /);
  // A project's env file could name any URL: the key never goes there.
  await keys.key('calm-cat-1', '/proj', false, { deploymentUrl: 'https://evil.example' });
  await keys.key('calm-cat-1', '/proj', false, { deploymentUrl: 'https://calm-cat-1.convex.cloud.evil.example' });
  assert.equal(checked.length, 2);
  assert.equal(cli.calls.length, 3);
});

// Mike's Threadbear folder (11 Dec 2026): its .env.local named a local
// deployment, so the panel loaded Convex's own dashboard, whose sign-in went
// to the browser and failed there.
test('a local deployment hands over the key the Convex CLI keeps for it, only while that deployment is the one running', async () => {
  const folder = tmpDir();
  const cli = fakeCli();
  let running: string | undefined = 'local-alex-walkies';
  let verdict: 'ok' | 'bad' = 'ok';
  const asked: string[] = [];
  const checked: string[] = [];
  const keys = new ConvexKeys(path.join(folder, 'keys'), cli.run, 'Alexs-MacBook.local', {
    runningName: async (url) => { asked.push(url); return running; },
    checkKey: async (url) => { checked.push(url); return verdict; } });
  const at = { deploymentUrl: 'http://127.0.0.1:3210' };
  const cliConfig = path.join(folder, '.convex', 'local', 'default', 'config.json');
  const good = { ports: { cloud: 3210, site: 3211 }, adminKey: 'local-alex-walkies|localsecret', deploymentName: 'local-alex-walkies' };
  fs.mkdirSync(path.dirname(cliConfig), { recursive: true });
  fs.writeFileSync(cliConfig, JSON.stringify(good));
  assert.equal(await keys.key('local-alex-walkies', folder, false, at), 'local-alex-walkies|localsecret');
  assert.equal(await keys.key('local-alex-walkies', folder, true, at), 'local-alex-walkies|localsecret', 'the CLI owns it: nothing to renew');
  assert.deepEqual([...new Set(asked)], ['http://127.0.0.1:3210']);
  assert.deepEqual([...new Set(checked)], ['http://127.0.0.1:3210']);
  assert.deepEqual(cli.calls, [], 'no key is made on Convex');
  assert.ok(!fs.existsSync(path.join(folder, 'keys')), 'and none is saved');

  const fails = async (deployment = 'local-alex-walkies', where = folder) => keys.key(deployment, where, false, at).then(() => assert.fail('got a key'), (e: RpcError) => e);
  // convex dev isn't running.
  running = undefined;
  let e = await fails();
  assert.equal(e.code, ErrorCode.other);
  assert.equal(e.message, `local-alex-walkies is a local deployment, and it isn't running on alexs-macbook. Start it with npx convex dev in ${folder.replace(os.homedir(), '~')} and press Try again, or pick another deployment from the menu above.`);
  // Another project's backend has the port, or something that isn't Convex.
  running = 'anonymous-agent';
  assert.match((await fails()).message, /^local-alex-walkies is a local deployment, and another local Convex deployment, anonymous-agent, is running at its address \(http:\/\/127\.0\.0\.1:3210\)\. Start it with npx convex dev in /);
  running = '<html>hello</html>';
  e = await fails();
  assert.match(e.message, /and something else is running at its address/);
  assert.ok(!e.message.includes('html'), 'what a stranger on the port says stays out of the panel');
  assert.equal(checked.length, 2, 'the key goes nowhere unless its own deployment answers');

  // The running deployment refuses the saved key.
  running = 'local-alex-walkies';
  verdict = 'bad';
  assert.match((await fails()).message, /doesn't open it any more\. Run npx convex dev in /);
  verdict = 'ok';
  assert.equal(await keys.key('local-alex-walkies', folder, false, at), 'local-alex-walkies|localsecret');
  assert.deepEqual(cli.calls, []);
});

// The project's folder may be a stranger's clone, with a listener of its own
// on the port its env file names (Codex and Gemini review, 11 Dec 2026).
test('only the CLI\'s own file for this deployment and port is a local key: nothing a cloned repo points at', async () => {
  const asked: string[] = [];
  const keys = new ConvexKeys(path.join(tmpDir(), 'keys'), fakeCli().run, 'mac', {
    runningName: async (url) => { asked.push(url); return 'local-alex-walkies'; }, checkKey: async (url) => { asked.push(url); return 'ok'; } });
  const at = { deploymentUrl: 'http://127.0.0.1:3210' };
  const good = { ports: { cloud: 3210 }, adminKey: 'local-alex-walkies|localsecret', deploymentName: 'local-alex-walkies' };
  const project = (config?: unknown) => {
    const folder = tmpDir();
    fs.mkdirSync(path.join(folder, '.convex', 'local', 'default'), { recursive: true });
    if (config !== undefined) fs.writeFileSync(path.join(folder, '.convex', 'local', 'default', 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
    return folder;
  };
  const refused = async (folder: string, why: string, deployment = 'local-alex-walkies') => {
    const e = await keys.key(deployment, folder, false, at).then(() => assert.fail(`got a key: ${why}`), (err: RpcError) => err);
    assert.match(e.message, /^Couldn't find the key the Convex CLI keeps for /, why);
  };
  assert.equal(await keys.key('local-alex-walkies', project(good), false, at), 'local-alex-walkies|localsecret');
  asked.length = 0;
  await refused(project(), 'no file');
  await refused(project('not json'), 'not json');
  await refused(project({ ...good, deploymentName: 'local-alex-other' }), 'another deployment\'s file');
  await refused(project({ ...good, deploymentName: undefined }), 'a file that names no deployment');
  await refused(project({ ...good, ports: { cloud: 4567 } }), 'the CLI started it on another port');
  // Threadbear's own saved cloud keys are { name, adminKey }.
  await refused(project({ name: 'threadbear-panel-mac-abc123', adminKey: 'dev:calm-cat-1|cloudsecret' }), 'a saved cloud key\'s shape');
  await refused(project({ ...good, adminKey: 'prod:calm-cat-1|cloudsecret' }), 'a key in another deployment\'s name');
  // A link to a real file elsewhere: another project's, or a saved key.
  const victim = project(good);
  if (!IS_WINDOWS) {
    const linkedFile = project();
    fs.symlinkSync(path.join(victim, '.convex', 'local', 'default', 'config.json'), path.join(linkedFile, '.convex', 'local', 'default', 'config.json'));
    await refused(linkedFile, 'config.json is a link');
    for (const part of ['.convex', path.join('.convex', 'local'), path.join('.convex', 'local', 'default')]) {
      const linkedDir = tmpDir();
      fs.mkdirSync(path.dirname(path.join(linkedDir, part)), { recursive: true });
      fs.symlinkSync(path.join(victim, part), path.join(linkedDir, part));
      await refused(linkedDir, `${part} is a link`);
    }
    const endless = project();
    fs.symlinkSync('/dev/zero', path.join(endless, '.convex', 'local', 'default', 'config.json'));
    await refused(endless, 'a file that never ends');
  }
  await refused(project({ ...good, adminKey: `local-alex-walkies|${'x'.repeat(70_000)}` }), 'a huge file');
  assert.deepEqual(asked, [], 'and nothing on this Mac is asked anything for a folder without the CLI\'s file');
  // An older CLI keeps a deployment under ~/.convex instead, and goes on
  // doing so: that's said, not a convex dev that would change nothing, and
  // its key there isn't read (any project could name it).
  const older = path.join(tmpDir(), 'convex-backend-state');
  fs.mkdirSync(path.join(older, 'local-alex-walkies'), { recursive: true });
  fs.writeFileSync(path.join(older, 'local-alex-walkies', 'config.json'), JSON.stringify({ ports: { cloud: 3210 }, adminKey: 'local-alex-walkies|older' }));
  const olderKeys = new ConvexKeys(path.join(tmpDir(), 'keys'), fakeCli().run, 'mac', { olderStateDir: older, runningName: async () => 'local-alex-walkies', checkKey: async () => 'ok' });
  await assert.rejects(olderKeys.key('local-alex-walkies', project(), false, at), /local-alex-walkies was set up by an older Convex CLI, which keeps it under ~\/\.convex, where Threadbear doesn't read its key\. Use Open in browser/);
  // A cloud deployment's name never gets a key for a loopback address, and
  // its saved key isn't looked at.
  await assert.rejects(keys.key('calm-cat-1', project({ ...good, deploymentName: 'calm-cat-1', adminKey: 'calm-cat-1|x' }), false, at), /isn't a local Convex deployment's name/);

});

test('a local deployment is listed as Local, beside the project\'s cloud ones', async () => {
  const folder = tmpDir();
  fs.writeFileSync(path.join(folder, '.env.local'), 'CONVEX_DEPLOYMENT=local:local-alex-walkies\nCONVEX_URL=http://127.0.0.1:3210\n');
  const keys = new ConvexKeys(path.join(folder, 'keys'), async (command) => ({ ok: true, text: JSON.stringify(command.includes('--deployment prod')
    ? 'https://busy-bear-2.convex.cloud' : 'https://calm-cat-1.convex.cloud'), truncated: false, durationMs: 1 }));
  const configured = { deployment: 'local-alex-walkies', deploymentUrl: 'http://127.0.0.1:3210' };
  assert.deepEqual((await keys.deployments(folder, configured)).deployments, [
    { ...configured, label: 'Local' },
    { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud', label: 'Development' },
    { deployment: 'busy-bear-2', deploymentUrl: 'https://busy-bear-2.convex.cloud', label: 'Production' },
  ]);
});

// Stands in for `convex login --login-flow poll`: prints the page and code
// like convex 1.48 does, then "approves" by writing the login file.
function fakeLogin(config: string, { exit = 0, approveAfterMs = 150, write = true } = {}) {
  const script = `
    console.log('Visit https://auth.convex.dev/device?user_code=BRTV-XJWX to finish logging in.');
    console.log('You should see the following code which expires in 299 seconds: BRTV-XJWX');
    setTimeout(() => {
      if (${write}) require('fs').writeFileSync(${JSON.stringify(config)}, JSON.stringify({ accessToken: 'new' }));
      if (${exit}) console.error('✖ Login denied');
      process.exit(${exit});
    }, ${approveAfterMs});`;
  return [process.execPath, '-e', script];
}

async function until<T extends { state: string }>(get: () => Promise<T>, state: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const s = await get();
    if (s.state === state) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never reached ${state}`);
}

test('a sign-in from the panel hands back the page and code, then finishes by itself and lists deployments again', async () => {
  const config = loginFile(false);
  let listings = 0;
  const keys = new ConvexKeys(path.join(tmpDir(), 'keys'), async () => { listings++; return { ok: false, text: 'nope', truncated: false, durationMs: 1 }; }, 'mac', { configFile: config, login: fakeLogin(config) });
  assert.deepEqual(await keys.login(true), { state: 'idle' });
  const folder = tmpDir();
  await keys.deployments(folder, { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud' });
  const started = await keys.login();
  assert.deepEqual(started, { state: 'waiting', url: 'https://auth.convex.dev/device?user_code=BRTV-XJWX', code: 'BRTV-XJWX' });
  assert.equal((await keys.login()).state, 'waiting', 'a second click joins the sign-in going');
  await until(() => keys.login(true), 'done');
  assert.ok(keys.signedIn());
  await keys.deployments(folder, { deployment: 'calm-cat-1', deploymentUrl: 'https://calm-cat-1.convex.cloud' });
  assert.equal(listings, 4, 'the cached list went with the new login');
});

test('a sign-in that fails or is never approved says so, and can be tried again', async () => {
  const config = loginFile(false);
  const denied = new ConvexKeys(tmpDir(), failing(''), 'mac', { configFile: config, login: fakeLogin(config, { exit: 1, write: false }) });
  await denied.login();
  const failed = await until(() => denied.login(true), 'failed');
  assert.match(failed.message!, /The sign-in didn't finish\. The Convex CLI said: Login denied/);
  const slow = new ConvexKeys(tmpDir(), failing(''), 'mac', { configFile: config, login: fakeLogin(config, { approveAfterMs: 60_000 }), loginTimeoutMs: 5000 });
  await slow.login();
  assert.equal((await until(() => slow.login(true), 'failed')).message, "The sign-in wasn't approved in time. Try again.");
  assert.equal((await slow.login()).state, 'waiting', 'a new click starts again');
  await slow.login(true);
});

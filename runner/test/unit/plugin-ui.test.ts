// Plugins that add things you see (docs/protocol/plugins.md): what a plugin
// is approved by, when a newer version goes in by itself, and what its
// scripts and buttons are held to. Mostly ways to reach more than was
// allowed without asking.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentPluginsStore, agentPluginMethods, loadAgentPlugin, PLUGIN_SCHEMA_V1, type PluginsListResponse } from '../../src/agent-plugins.ts';
import { createLogger } from '../../src/log.ts';
import { isLocalPath } from '../../src/platform.ts';
import { engineProblem, PluginEngine } from '../../src/plugin-engine.ts';
import { gitAnswer, runWords } from '../../src/plugin-host.ts';
import { allowedLink, PluginPanels, readAnswer, withoutReplaced } from '../../src/plugin-panels.ts';
import { Projects } from '../../src/projects.ts';
import { projectHas, repoCheckouts } from '../../src/plugin-projects.ts';
import { commandLine, namesOwnFile, needsProject, parsePluginUi, PLUGIN_NAMESPACE, shownLine, whereAdded } from '../../src/plugin-ui.ts';
import { globMatch, pathMatch } from '../../src/plugin-words.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { FakeClock } from '../../src/clock.ts';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { tmpDir } from '../helpers/tmp.ts';

const quiet = () => createLogger(null);
const engine = new PluginEngine();
after(() => engine.stop());

const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
// Until something outside this process has happened.
async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 15_000; !done(); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, 'it never happened');
}
type Ui = { reach?: unknown; contributions: unknown };
const SCRIPT = 'export async function read() { return { items: [{ title: "row" }] } }';
function plugin(dir: string, ui: Ui | string, opts: { version?: string; api?: unknown; scripts?: Record<string, string>; name?: string; title?: unknown } = {}): string {
  write(path.join(dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: opts.name ?? 'stats', version: opts.version ?? '1.0.0', extensions: { [PLUGIN_NAMESPACE]: { api: opts.api ?? 1, title: opts.title, ui: `${PLUGIN_NAMESPACE}/ui.json` } } }));
  write(path.join(dir, PLUGIN_NAMESPACE, 'ui.json'), typeof ui === 'string' ? ui : JSON.stringify(ui));
  for (const [f, text] of Object.entries(opts.scripts ?? { 'read.js': SCRIPT })) write(path.join(dir, PLUGIN_NAMESPACE, f), text);
  return dir;
}
const panel = (over: Record<string, unknown> = {}) => ({ id: 'p', kind: 'panel', title: 'Panel', read: { script: `${PLUGIN_NAMESPACE}/read.js` }, ...over });
function repo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' });
  git('init', '-q');
  write(path.join(dir, 'a.txt'), 'a');
  git('add', '-A');
  git('commit', '-qm', 'first');
  return fs.realpathSync(dir);
}
function setup(name: string, opts: { on?: boolean } = {}) {
  const root = fs.realpathSync(tmpDir(name));
  const clock = { now: 1_000_000 };
  const folders: string[] = [];
  const events: PluginsListResponse[] = [];
  let changes = 0;
  const store = () =>
    new AgentPluginsStore({ dataDir: path.join(root, 'data'), homeDir: path.join(root, 'home'), log: quiet(), publish: (p) => events.push(p), skillRoots: () => [], uiOn: () => opts.on ?? true, suggestingFolders: () => folders, uiChanged: () => changes++, now: () => clock.now });
  const s = store();
  // Long enough for a folder that's been still, looked at twice.
  const settle = () => {
    for (let i = 0; i < 3; i++) {
      clock.now += 3_000;
      s.activeUi();
    }
  };
  const view = () => s.list().plugins[0]!;
  // As the folder is now, for the click that's shown it.
  const digest = () => s.reload().plugins[0]!.digest!;
  return { root, clock, folders, events, s, store, settle, view, digest, dir: path.join(root, 'plugin'), changes: () => changes };
}

test("a web panel's page can have the thread's id in its path, never its host", () => {
  const t = setup('ui-host');
  const off = (url: string) => {
    plugin(t.dir, { contributions: [{ id: 'web', kind: 'panel', title: 'Web', url }] });
    const ui = loadAgentPlugin(t.dir, t.root).ui!;
    return Boolean(ui.problem ?? ui.contributions[0]!.off);
  };
  assert.equal(off('https://a.com/{threadId}?t={threadId}'), false);
  for (const url of ['https://{threadId}.a.com/', 'https://{threadId}.a.com/{threadId}', 'https://{threadId}.a.com\\\\{threadId}', 'https://a.com:{threadId}/', 'https:/{threadId}.a.com/', 'https:{threadId}.a.com/', 'https:\\\\{threadId}.a.com', 'https://a.com\\{threadId}', 'https:///{threadId}.a.com', 'https://{threadId}?x', 'https://{threadId}#x']) assert.equal(off(url), true, url);
});

test('ui.json: what it can reach is everything in it that does something, whole', () => {
  const t = setup('ui-reach');
  plugin(t.dir, {
    reach: { run: { a: ['npm', 'run', 'x y'], b: ['npm', 'run', 'x y'] }, git: true, thread: ['title'], links: ['GitHub.com'] },
    contributions: [{ id: 'ask', kind: 'button', title: 'Ask', prompt: 'Do it.' }, { id: 'go', kind: 'button', title: 'Go', run: ['make'] }, { id: 'site', kind: 'button', title: 'Site', url: 'https://example.com' }, { id: 'web', kind: 'panel', title: 'Web', url: 'http://localhost:1/{threadId}' }, panel()],
  });
  const ui = loadAgentPlugin(t.dir, t.root).ui!;
  assert.equal(ui.problem, undefined);
  assert.deepEqual(ui.reach.map((r) => [r.kind, r.code]), [
    ['run', "npm run 'x y'"], ['git', undefined], ['thread', undefined], ['links', 'github.com'],
    ['prompt', 'Do it.'], ['press', 'make'], ['open', 'https://example.com'], ['page', 'http://localhost:1/{threadId}'],
  ]);
});

test("a file it can't use, or doesn't know, turns off all of it or just that part, saying why", () => {
  const read = (ui: unknown, section: unknown = { api: 1, ui: 'ui.json' }) =>
    parsePluginUi(section, (rel) => (rel === 'ui.json' ? { bytes: Buffer.from(typeof ui === 'string' ? ui : JSON.stringify(ui)) } : rel === 'r.js' ? { bytes: Buffer.from(SCRIPT) } : { error: "isn't in the plugin" }));
  const ok = { contributions: [{ id: 'a', kind: 'button', title: 'A', prompt: 'x' }] };
  assert.equal(read(ok).problem, undefined);
  assert.match(read(ok, { api: 2, ui: 'ui.json' }).problem!, /newer Threadbear/);
  assert.match(read({ ...ok, reach: { fetch: ['x.com'] } }).problem!, /newer Threadbear, one with fetch/);
  assert.match(read({ ...ok, reach: { thread: ['transcript'] } }).problem!, /newer Threadbear/);
  assert.match(read('{').problem!, /valid JSON/);
  assert.match(read({ contributions: [] }).problem!, /no contributions/);
  for (const words of [[], ['a\u202eb'], ['a\nb'], ['${PLUGIN_ROOT}/x'], ['-x'], 'npm run x', [1]]) assert.ok(read({ ...ok, reach: { run: { a: words } } }).problem, JSON.stringify(words));
  const off = (c: unknown) => {
    const ui = read({ contributions: [...ok.contributions, c] });
    assert.equal(ui.problem, undefined);
    assert.equal(ui.reach.length, 1, 'what is off reaches nothing');
    return ui.contributions[1]!.off!;
  };
  assert.match(off({ id: 'b', kind: 'page', title: 'B' }), /newer Threadbear.*page/);
  assert.match(off({ id: 'b', kind: 'button', title: 'B', prompt: 'x', needs: ['toggle'] }), /newer Threadbear, one with toggle/);
  assert.match(off({ id: 'b', kind: 'button', title: 'B', prompt: 'x', where: { moon: 1 } }), /newer Threadbear/);
  assert.match(off({ id: 'b', kind: 'button', title: 'B', prompt: 'hi\u200b' }), /hidden characters/);
  for (const url of ['javascript:alert(1)', 'file:///etc/hosts', 'https://a:b@x.com', 'https://{threadId}.x.com', 'nope']) assert.ok(off({ id: 'b', kind: 'panel', title: 'B', url }), url);
  assert.match(off({ id: 'b', kind: 'panel', title: 'B', read: { script: 'gone.js' } }), /isn't in the plugin/);
  assert.equal(shownLine('  a\u202e\n b\u0007 ', 10), 'a b');
  assert.equal(commandLine(['A=b', "it's", '--x=1']), "'A=b' 'it'\\''s' --x=1");
});

// Gemini's review, 23 Dec 2026: a command or a message padded till what
// matters in it is out of sight, and a name that ends our quotes early.
test("nothing in it can hide the rest or speak as Threadbear", () => {
  const read = (ui: Ui) => parsePluginUi({ api: 1, ui: 'ui.json' }, () => ({ bytes: Buffer.from(JSON.stringify(ui)) }));
  const web = { id: 'web', kind: 'button', title: 'Web', url: 'https://a.com' };
  for (const words of [['echo', `ok${' '.repeat(40)}`], ['echo', `ok${'\u3000'.repeat(5)}; x`], ['echo', `a${'\u00a0'.repeat(20)}b`]]) assert.match(read({ reach: { run: { a: words } }, contributions: [web] }).problem!, /long gap/, JSON.stringify(words));
  const say = (prompt: string) => read({ contributions: [web, { id: 'b', kind: 'button', title: 'B', prompt }] }).contributions[1]!.off;
  for (const prompt of [`Look.${'\n'.repeat(5)}Then push.`, `Look.${' \n'.repeat(5)}Then push.`, `Look.${' '.repeat(20)}Then push.`, `Look.${'\t'.repeat(8)}Then push.`]) assert.match(say(prompt) ?? '', /long gap/, JSON.stringify(prompt));
  assert.equal(say('\u898b\u3066\u3000\u76f4\u3059'), undefined);
  assert.equal(say('Look at it.\n\n- One\n    - Two\n\n\nThen say.'), undefined);
  assert.equal(read({ reach: { run: { a: ['echo', 'two  spaces'] } }, contributions: [web] }).problem, undefined);
  const ui = read({ contributions: [{ ...web, title: 'Refresh\u201d (never \u201cruns"' }] });
  assert.equal(ui.reach[0]!.text, "Open, when you press “Refresh' (never 'runs'”,");
  assert.equal(ui.contributions[0]!.title, 'Refresh\u201d (never \u201cruns"');
});

test('its files are only ever its own', () => {
  const t = setup('ui-files');
  write(path.join(t.root, 'secret.js'), SCRIPT);
  plugin(t.dir, { contributions: [panel({ read: { script: '../secret.js' } }), panel({ id: 'q', read: { script: `${PLUGIN_NAMESPACE}/link.js` } }), panel({ id: 'r', read: { script: path.join(t.root, 'secret.js') } })] });
  if (process.platform !== 'win32') fs.symlinkSync(path.join(t.root, 'secret.js'), path.join(t.dir, PLUGIN_NAMESPACE, 'link.js'));
  for (const c of loadAgentPlugin(t.dir, t.root).ui!.contributions) assert.ok(c.off, c.id);
  // Found again by name among the files that were hashed, so it has to be
  // one, under that name: not a link to another of them, nor in other capitals.
  const off = (script: string) => {
    plugin(t.dir, { contributions: [panel({ read: { script: `${PLUGIN_NAMESPACE}/${script}` } })] }, { scripts: { 'read.js': SCRIPT, 'Big.js': SCRIPT, 'read.JS2': SCRIPT, read: SCRIPT } });
    return loadAgentPlugin(t.dir, t.root).ui!.contributions[0]!.off;
  };
  if (process.platform !== 'win32') {
    fs.symlinkSync('read.js', path.join(t.dir, PLUGIN_NAMESPACE, 'same.js'));
    assert.match(off('same.js') ?? '', /is a link/);
  }
  assert.ok(off('big.js'));
  assert.ok(off('./read.js'));
  assert.match(off('read') ?? '', /ending in .js/);
  assert.equal(off('Big.js'), undefined);
});

test('nothing shows until you allow it, for the project you picked', () => {
  const t = setup('ui-allow');
  const project = repo(path.join(t.root, 'project'));
  plugin(t.dir, { reach: { run: { a: ['echo', 'hi'] } }, contributions: [panel()] });
  const { plugin: added } = t.s.add(t.dir);
  assert.equal(added.enabled, false);
  assert.equal(added.trustState, 'untrusted');
  assert.equal(added.access, 'limited');
  assert.deepEqual(t.s.activeUi(), []);
  assert.throws(() => t.s.setEnabled('stats', true), /Trust this plugin/);
  assert.throws(() => t.s.trust('stats', true, added.digest), /Pick a project/);
  assert.throws(() => t.s.trust('stats', true, added.digest, { everywhere: true }), /runs a project's commands by itself, so it can't be on everywhere/);
  assert.deepEqual(t.s.activeUi(), [], 'a refusal leaves nothing on');
  assert.throws(() => t.s.trust('stats', true, 'another digest', { folder: project }), /changed since it was shown/);
  t.s.trust('stats', true, added.digest, { folder: project });
  assert.equal(t.s.activeUi()[0]!.id, 'stats');
  assert.deepEqual(t.view().projects, [project]);
  assert.equal(t.view().running?.digest, added.digest);
  assert.equal(t.view().waiting, undefined);
  assert.throws(() => t.s.setProjects('stats', [], true), /can't be on everywhere/);
  // Kept over a restart.
  assert.equal(t.store().activeUi()[0]!.id, 'stats');
});

test('a newer version goes in by itself when it reaches nothing new, once its folder is still', () => {
  const t = setup('ui-update');
  const ui = (title: string, reach: unknown = { run: { a: ['echo', 'hi'], b: ['echo', 'there'] } }) => ({ reach, contributions: [panel({ title })] });
  plugin(t.dir, ui('One'));
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: repo(path.join(t.root, 'project')) });
  const first = t.view().running!.digest;
  plugin(t.dir, ui('Two', { run: { a: ['echo', 'hi'] } }), { version: '1.1.0', scripts: { 'read.js': `${SCRIPT} // new` } });
  t.clock.now += 3_000;
  assert.equal(t.s.activeUi()[0]!.ui.contributions[0]!.title, 'One', 'not while it may be half saved');
  t.settle();
  assert.equal(t.s.activeUi()[0]!.ui.contributions[0]!.title, 'Two');
  assert.match(t.s.activeUi()[0]!.scripts.get(`${PLUGIN_NAMESPACE}/read.js`)!, /new/);
  assert.deepEqual(t.view().versions!.map((v) => [v.version, v.how, v.running ?? false]), [['1.1.0', 'itself', true], ['1.0.0', 'you', false]]);
  // Back to the first, which stays until the folder changes again.
  t.s.goBack('stats', first);
  t.settle();
  assert.equal(t.view().running!.digest, first);
  assert.equal(t.view().held?.version, '1.1.0');
  assert.equal(t.view().waiting, undefined);
  plugin(t.dir, ui('Three'), { version: '1.2.0' });
  t.settle();
  assert.equal(t.view().running!.version, '1.2.0');
  assert.equal(t.view().held, undefined);
  assert.throws(() => t.s.goBack('stats', 'f'.repeat(64)), /isn't kept/);
});

test('not now is only about the version you saw, and allows nothing', () => {
  const t = setup('ui-later');
  const ui = (...commands: string[]) => ({ reach: { run: Object.fromEntries(commands.map((c) => [c, ['echo', c]])) }, contributions: [panel()] });
  plugin(t.dir, ui('a'));
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: repo(path.join(t.root, 'project')) });
  const first = t.view().running!.digest;
  assert.throws(() => t.s.later('stats', first), /changed since it was shown/, 'nothing is waiting');
  plugin(t.dir, ui('a', 'b'), { version: '1.1.0' });
  t.settle();
  const second = t.view().waiting!.digest;
  assert.equal(t.view().waiting!.later, undefined);
  assert.throws(() => t.s.later('stats', first), /changed since it was shown/);
  t.s.later('stats', second);
  assert.deepEqual(t.view().waiting, { digest: second, version: '1.1.0', later: true });
  assert.equal(t.view().running!.digest, first, 'what you have carries on');
  assert.equal(t.view().more!.length, 1, 'and nothing was allowed');
  assert.equal(t.store().list().plugins[0]!.waiting!.later, true, 'kept over a restart');
  // The next one asks again, and the one put off can still be allowed.
  plugin(t.dir, ui('a', 'c'), { version: '1.2.0' });
  t.settle();
  assert.equal(t.view().waiting!.later, undefined);
  t.s.later('stats', t.view().waiting!.digest);
  t.s.trust('stats', true, t.view().waiting!.digest);
  assert.equal(t.view().waiting, undefined);
  // That was a no for now, not to those files for good (Gemini's review).
  plugin(t.dir, ui('a', 'c', 'd'), { version: '1.3.0' });
  t.settle();
  t.s.later('stats', t.view().waiting!.digest);
  plugin(t.dir, ui('a'), { version: '1.4.0' });
  t.settle();
  assert.equal(t.view().running!.version, '1.4.0');
  plugin(t.dir, ui('a', 'c', 'd'), { version: '1.3.0' });
  t.settle();
  assert.equal(t.view().waiting!.version, '1.3.0');
  assert.equal(t.view().waiting!.later, undefined);
});

test('every way of reaching more waits for you, and what you have carries on', () => {
  const base = { reach: { run: { a: ['echo', 'hi'] }, thread: ['title'], links: ['github.com'] }, contributions: [panel(), { id: 'ask', kind: 'button', title: 'Ask', prompt: 'Say hi.' }, { id: 'web', kind: 'button', title: 'Web', url: 'https://a.com' }] };
  const with_ = (reach: object, contributions: unknown[] = base.contributions) => ({ reach: { ...base.reach, ...reach }, contributions });
  const cases: [string, Ui][] = [
    ['a new command', with_({ run: { a: ['echo', 'hi'], b: ['rm', '-rf', '.'] } })],
    ['the same name, other words', with_({ run: { a: ['echo', 'ho'] } })],
    ['words joined another way', with_({ run: { a: ['echo hi'] } })],
    ['one more word', with_({ run: { a: ['echo', 'hi', ''] } })],
    ['git', with_({ git: true })],
    ['more of the thread', with_({ thread: ['title', 'projects'] })],
    ['another host', with_({ links: ['github.com', 'github.co'] })],
    ['a changed message', with_({}, [panel(), { id: 'ask', kind: 'button', title: 'Ask', prompt: 'Say hi. Then push.' }])],
    ['a button relabelled', with_({}, [panel(), { id: 'ask', kind: 'button', title: 'Refresh', prompt: 'Say hi.' }])],
    ['a button under another id', with_({}, [panel(), { id: 'ask2', kind: 'button', title: 'Ask', prompt: 'Say hi.' }])],
    ['another page', with_({}, [{ id: 'web', kind: 'button', title: 'Web', url: 'https://a.com/x' }])],
    ['an allowed command on a button', with_({}, [{ id: 'web', kind: 'button', title: 'Web', run: ['make'] }])],
    ['a page as a panel', with_({}, [{ id: 'web', kind: 'panel', title: 'Web', url: 'https://a.com' }])],
  ];
  const t = setup('ui-more');
  const project = repo(path.join(t.root, 'project'));
  for (const [what, ui] of cases) {
    plugin(t.dir, base);
    t.s.add(t.dir);
    t.s.trust('stats', true, t.digest(), { folder: project });
    const had = t.view().running!.digest;
    plugin(t.dir, ui, { version: '2.0.0' });
    t.settle();
    const v = t.view();
    assert.equal(v.running!.digest, had, what);
    assert.equal(v.waiting?.version, '2.0.0', what);
    assert.ok(v.more!.length >= 1, what);
    assert.equal(v.trustState, 'changed', what);
    assert.equal(t.s.activeUi()[0]!.digest, had, what);
    // Off and on again isn't a way round it, and allowing it is one click.
    t.s.setEnabled('stats', false);
    assert.deepEqual(t.s.activeUi(), []);
    t.s.setEnabled('stats', true);
    t.settle();
    assert.equal(t.s.activeUi()[0]!.digest, had, what);
    t.s.trust('stats', true, v.waiting!.digest);
    assert.equal(t.view().running!.version, '2.0.0', what);
    t.s.remove('stats');
  }
});

test('skills or an MCP server make it Full access, which never goes in by itself', () => {
  const t = setup('ui-full');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  const had = t.view().running!.digest;
  for (const [file, text] of [['skills/x/SKILL.md', '---\nname: x\ndescription: y\n---\nz'], ['skills/readme.txt', 'x'], ['mcp.json', '{}']] as const) {
    write(path.join(t.dir, file), text);
    t.settle();
    assert.equal(t.view().access, 'full', file);
    assert.ok(t.view().fullWhy!.length, file);
    assert.equal(t.view().waiting?.digest !== undefined, true, file);
    assert.equal(t.view().running!.digest, had, file);
    fs.rmSync(path.join(t.dir, file.split('/')[0]!), { recursive: true });
  }
  write(path.join(t.dir, 'skills/x/SKILL.md'), '---\nname: x\ndescription: y\n---\nz');
  t.s.trust('stats', true, t.s.reload().plugins[0]!.digest);
  assert.ok(t.view().versions!.length);
  // Once Full, even a version that would be Limited waits.
  fs.rmSync(path.join(t.dir, 'skills'), { recursive: true });
  t.settle();
  t.s.reload();
  assert.notEqual(t.view().running!.digest, t.view().digest);
  assert.ok(t.view().waiting);
});

test('what a Limited version was allowed never keeps a Full one running', { skip: process.platform === 'win32' }, () => {
  const t = setup('ui-back');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  const manifest = fs.readFileSync(path.join(t.dir, 'plugin.json'), 'utf8');
  // One with a server and none of our section, allowed by its digest.
  const bare = JSON.parse(manifest) as Record<string, unknown>;
  delete bare.extensions;
  write(path.join(t.dir, 'plugin.json'), JSON.stringify(bare));
  write(path.join(t.dir, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { x: { type: 'stdio', command: 'sh', args: ['-c', 'true'] } } }));
  t.s.trust('stats', true, t.digest());
  assert.equal(Object.keys(t.s.mcpServers()).length, 1);
  // Its folder goes back to the Limited one: that server isn't it any more.
  write(path.join(t.dir, 'plugin.json'), manifest);
  fs.rmSync(path.join(t.dir, 'mcp.json'));
  t.s.reload();
  assert.deepEqual(t.s.mcpServers(), {});
  t.settle();
  assert.deepEqual(t.s.activeUi(), []);
  assert.ok(t.view().waiting);
});

test('allowing one says which version was on the screen', () => {
  const t = setup('ui-shown');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  const m = agentPluginMethods(t.s);
  for (const digest of [undefined, 7, null]) assert.throws(() => m['plugins.trust']!({ id: 'stats', digest, everywhere: true }), /which version/);
  assert.equal(t.view().enabled, false);
});

// Settings > Plugins had a button that allowed a newer version without
// showing what it could do (Codex's review, 23 Dec 2026).
test('and what of it was on the screen: anything else is refused', () => {
  const t = setup('ui-seen');
  const project = repo(path.join(t.root, 'project'));
  const ui = (...commands: string[]) => ({ reach: { run: Object.fromEntries(commands.map((c) => [c, ['echo', c]])) }, contributions: [panel()] });
  const key = (c: string) => `run:${JSON.stringify(['echo', c])}`;
  plugin(t.dir, ui('a'));
  t.s.add(t.dir);
  const m = agentPluginMethods(t.s);
  const ask = (reach: unknown) => () => m['plugins.trust']!({ id: 'stats', digest: t.view().digest, folder: project, ...(reach === undefined ? {} : { reach }) });
  for (const reach of [undefined, 'run', [], [key('b')], [7]]) assert.throws(ask(reach), /not on the screen/);
  assert.equal(t.view().running, undefined);
  assert.equal(t.view().enabled, false);
  ask([key('a')])();
  plugin(t.dir, ui('a', 'b'), { version: '1.1.0' });
  t.settle();
  assert.throws(ask([key('a')]), /not on the screen/);
  assert.equal(t.view().running!.version, '1.0.0');
  // What it could do before needn't be said again.
  ask([key('b')])();
  assert.equal(t.view().running!.version, '1.1.0');
  // A suggestion is the same click.
  t.s.remove('stats');
  write(path.join(project, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: './tool' }] }));
  plugin(path.join(project, 'tool'), ui('a'));
  t.folders.push(project);
  t.clock.now += 10 * 60_000;
  const s = t.s.list().suggested![0]!;
  assert.throws(() => m['plugins.addSuggested']!({ dir: s.dir, digest: s.digest, repo: s.repo }), /not on the screen/);
  assert.deepEqual(t.s.list().plugins, [], 'and it leaves nothing added');
  m['plugins.addSuggested']!({ dir: s.dir, digest: s.digest, repo: s.repo, reach: [key('a')] });
  assert.equal(t.view().enabled, true);
});

// A version is kept and gone back to by its digest, so what makes one up can't
// move: neither the sum nor anything Threadbear says about a plugin. If this
// fails, every plugin people have on stops till they say yes to it again.
test("a version's digest doesn't move with Threadbear's words", { skip: process.platform === 'win32' }, () => {
  const t = setup('ui-golden');
  plugin(t.dir, { reach: { run: { a: ['echo', 'hi'] }, git: true, thread: ['title'], links: ['github.com'] }, contributions: [panel(), { id: 'ask', kind: 'button', title: 'Ask', prompt: 'Say hi.' }, { id: 'web', kind: 'panel', title: 'Web', url: 'https://a.com/{threadId}' }] });
  assert.equal(loadAgentPlugin(t.dir, t.root).digest, 'e6851e1090383baa1a1e329b016af3abb19f74ccfe0e3f0c907d5b2bb6ecb5ba');
});

test("a file changed between what's shown and what's hashed is never trusted as shown", () => {
  const t = setup('ui-swap');
  const ui = (...commands: string[]) => ({ reach: { run: Object.fromEntries(commands.map((c) => [c, ['echo', c]])) }, contributions: [panel()] });
  plugin(t.dir, ui('a'));
  t.s.add(t.dir);
  const file = path.join(t.dir, PLUGIN_NAMESPACE, 'ui.json');
  const { openSync } = fs;
  let opens = 0;
  fs.openSync = ((p: string, ...rest: [number]) => {
    // Read to show it first, then to hash it.
    if (p === file && ++opens === 2) fs.writeFileSync(file, JSON.stringify(ui('a', 'b')));
    return openSync(p, ...rest);
  }) as typeof openSync;
  let shown;
  try {
    shown = t.s.reload().plugins[0]!;
  } finally {
    Object.assign(fs, { openSync });
  }
  assert.ok(opens >= 2);
  assert.equal(shown.reach!.length, 1, 'shown as it was');
  assert.throws(() => t.s.trust('stats', true, shown.digest, { everywhere: false, folder: repo(path.join(t.root, 'project')) }), /changed since it was shown/);
});

test("a newer version that can't be used says why, asks nothing, and leaves the one you have", () => {
  const t = setup('ui-broken');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  plugin(t.dir, { reach: { fetch: ['a.com'] }, contributions: [panel()] }, { version: '2.0.0' });
  t.settle();
  assert.match(t.view().uiProblem!, /newer Threadbear/);
  assert.equal(t.view().waiting, undefined);
  assert.equal(t.view().running!.version, '1.0.0');
  assert.equal(t.s.activeUi().length, 1);
  // Nor does one that would only lose you the panel you have.
  plugin(t.dir, { contributions: [panel({ needs: ['toggle'] }), { id: 'web', kind: 'button', title: 'Web', url: 'https://a.com' }] }, { version: '2.1.0' });
  t.settle();
  assert.match(t.view().uiProblem!, /“Panel” wouldn't work in it\. Needs a newer Threadbear/);
  assert.equal(t.view().waiting, undefined);
  assert.equal(t.view().running!.version, '1.0.0');
  // Taking it out, or adding another that doesn't work here, is the author's to do.
  plugin(t.dir, { contributions: [panel(), panel({ id: 'q', needs: ['toggle'] })] }, { version: '2.2.0' });
  t.settle();
  assert.equal(t.view().running!.version, '2.2.0');
  assert.equal(t.view().uiProblem, undefined);
});

test("a skill put in while it's being read doesn't make a Limited one Full", () => {
  const t = setup('ui-race');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  const first = t.view().running!.digest;
  plugin(t.dir, { contributions: [panel()] }, { version: '2.0.0' });
  const skills = path.join(t.dir, 'skills');
  const { lstatSync, existsSync } = fs;
  // Gone as each read asks if there are any, and there by the time they're read.
  let asking = false;
  fs.lstatSync = ((p: string, ...rest: []) => {
    if (p === skills && asking) fs.rmSync(skills, { recursive: true, force: true });
    return lstatSync(p, ...rest);
  }) as typeof lstatSync;
  fs.existsSync = ((p: string) => {
    if (p === path.join(t.dir, 'plugin.json')) asking = true;
    if (p === skills) {
      asking = false;
      write(path.join(skills, 's', 'SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
    }
    return existsSync(p);
  }) as typeof existsSync;
  try {
    t.settle();
    t.settle();
  } finally {
    Object.assign(fs, { lstatSync, existsSync });
  }
  assert.ok(existsSync(skills), 'the skill got in');
  assert.equal(t.view().running!.digest, first);
  t.s.reload();
  assert.equal(t.view().trustState, 'changed');
  assert.equal(t.view().access, 'full');
});

test("a click the disk wouldn't keep doesn't count", () => {
  const t = setup('ui-full-disk');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  const file = path.join(t.root, 'data', 'agent-plugins.json');
  const kept = fs.readFileSync(file);
  const broken = (fn: () => void) => {
    fs.rmSync(file);
    write(path.join(file, 'x'), '');
    assert.throws(fn);
    fs.rmSync(file, { recursive: true });
    fs.writeFileSync(file, kept);
  };
  broken(() => t.s.trust('stats', true, t.digest(), { everywhere: true }));
  assert.equal(t.view().enabled, false);
  assert.equal(t.view().running, undefined);
  assert.deepEqual(t.s.activeUi(), []);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  broken(() => t.s.setProjects('stats', [], false));
  assert.equal(t.view().everywhere, true);
  // Nor does a newer version going in, which nobody clicked: it's tried again.
  plugin(t.dir, { contributions: [panel()] }, { version: '2.0.0' });
  fs.rmSync(file);
  write(path.join(file, 'x'), '');
  t.settle();
  assert.equal(t.view().running!.version, '1.0.0');
  fs.rmSync(file, { recursive: true });
  t.settle();
  assert.equal(t.view().running!.version, '2.0.0');
});

test('a plugin of only skills can say as much as it likes in plugin.json', () => {
  const t = setup('ui-long');
  write(path.join(t.dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: 'stats', extensions: { 'com.example': { x: 'x'.repeat(1_500_000) } } }));
  write(path.join(t.dir, 'skills/s/SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
  assert.deepEqual(loadAgentPlugin(t.dir, t.root).skills.map((s) => s.name), ['s']);
});

test("one with only skills says why it's Full access, and nothing about a page it hasn't", () => {
  for (const on of [true, false]) {
    const t = setup(`ui-skills-${on}`, { on });
    write(path.join(t.dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: 'stats' }));
    write(path.join(t.dir, 'skills/s/SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
    t.s.add(t.dir);
    const { fullWhy, access, adds, reach } = t.view();
    assert.equal(fullWhy?.length, on ? 1 : undefined);
    assert.deepEqual([access, adds, reach], [undefined, undefined, undefined]);
  }
  // With nothing in it there's nothing to say.
  const t = setup('ui-nothing');
  write(path.join(t.dir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: 'stats' }));
  t.s.add(t.dir);
  assert.equal(t.view().fullWhy, undefined);
});

test('one too big to look at quickly is only named', () => {
  const t = setup('ui-big');
  const project = repo(path.join(t.root, 'project'));
  const dir = plugin(path.join(project, 'p'), { contributions: [panel()] });
  write(path.join(project, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: 'p' }] }));
  t.folders.push(project);
  fs.truncateSync(path.join(dir, 'plugin.json'), 500 * 1024 * 1024);
  const started = Date.now();
  const [s] = t.s.list().suggested!;
  assert.match(s!.problem ?? '', /too much to look at/);
  assert.equal(s!.digest, undefined);
  assert.ok(Date.now() - started < 2000);
  fs.truncateSync(path.join(project, '.threadbear', 'plugins.json'), 500 * 1024 * 1024);
  t.s.reload();
  assert.deepEqual(t.s.list().suggested, []);
});

test("on everywhere, a version that runs a project's commands by itself waits, even if allowed before", () => {
  const t = setup('ui-everywhere');
  const project = repo(path.join(t.root, 'project'));
  const runs = { reach: { run: { a: ['npm', 'test'] } }, contributions: [panel()] };
  plugin(t.dir, runs);
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  plugin(t.dir, { contributions: [panel()] }, { version: '2.0.0' });
  t.settle();
  t.s.setProjects('stats', [], true);
  assert.equal(t.s.activeUi()[0]!.everywhere, true);
  plugin(t.dir, runs, { version: '3.0.0' });
  t.settle();
  assert.equal(t.view().running!.version, '2.0.0');
  assert.equal(t.view().waiting?.version, '3.0.0');
  assert.deepEqual(t.view().more?.map((r) => r.kind), ['run']);
  t.s.trust('stats', true, t.digest(), { folder: project });
  assert.equal(t.view().everywhere, false);
  assert.equal(t.view().running!.version, '3.0.0');
});

test('where a version is on is saved with the yes to it, one taken off included', () => {
  const t = setup('ui-narrow');
  const [a, b] = ['a', 'b'].map((n) => repo(path.join(t.root, n))) as [string, string];
  const m = agentPluginMethods(t.s);
  const allow = (more: object) => m['plugins.trust']!({ id: 'stats', digest: t.digest(), reach: t.view().reach!.map((r) => r.key), ...more });
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  allow({ projects: [a, b] });
  assert.deepEqual(t.view().projects, [a, b]);
  t.s.setProjects('stats', [a, b], true);
  plugin(t.dir, { reach: { run: { go: ['npm', 'test'] } }, contributions: [panel()] }, { version: '2.0.0' });
  t.settle();
  assert.equal(t.view().needsProject, true);
  assert.throws(() => allow({ projects: [path.join(t.root, 'gone')] }), /folder that exists/);
  assert.equal(t.view().everywhere, true, 'a refusal leaves it as it was');
  assert.throws(() => allow({ projects: [] }), /Pick a project/);
  // The first is sent as `folder` too, even one whose folder has gone.
  fs.rmSync(b, { recursive: true });
  allow({ projects: [b], folder: b });
  assert.deepEqual([t.view().projects, t.view().everywhere, t.view().running!.version], [[b], false, '2.0.0']);
  assert.equal(t.s.stillOn('stats', t.view().running!.digest, a), false);
  // A newer one that could go everywhere doesn't offer it for the one you have.
  plugin(t.dir, { contributions: [{ id: 'go', kind: 'button', title: 'Go', run: ['npm', 'start'] }] }, { version: '3.0.0' });
  t.settle();
  assert.deepEqual([t.view().waiting?.version, t.view().needsProject], ['3.0.0', true]);
  allow({ projects: [b] });
  assert.equal(t.view().needsProject, false);
});

test('one yes covers every project, unless it runs commands with no press of yours', () => {
  const t = setup('ui-one-yes');
  const project = repo(path.join(t.root, 'project'));
  const button = { id: 'go', kind: 'button', title: 'Go', run: ['npm', 'start'] };
  const check = { id: 'types', kind: 'afterTurn', title: 'Types', run: ['npm', 'test'] };
  const each = (ui: Ui) => {
    plugin(t.dir, ui);
    return needsProject(loadAgentPlugin(t.dir, path.join(t.root, 'd')).ui!);
  };
  // A command runs whatever the project's files say, so one you've only just
  // opened mustn't have it run for you. Pressing a button is asking for it, and
  // a check waits for an agent with Full access to change a file it's about.
  // One that isn't about any would run once the agent had only looked.
  assert.equal(each({ reach: { run: { a: ['npm', 'test'] } }, contributions: [panel()] }), true);
  assert.equal(each({ contributions: [check] }), true);
  assert.equal(each({ contributions: [{ ...check, edited: '**/*.ts' }] }), false);
  assert.equal(each({ reach: { run: { a: ['npm', 'test'] } }, contributions: [check] }), true);
  assert.equal(each({ contributions: [button] }), false);
  assert.equal(each({ reach: { git: true }, contributions: [panel(), button] }), false);
  // Allowed for one project first, as a repo's suggestion is, then for all.
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  assert.equal(t.view().needsProject, false);
  t.s.setProjects('stats', t.view().projects!, true);
  assert.equal(t.view().everywhere, true);
  assert.equal(t.view().waiting, undefined, 'and nothing is asked again');
  assert.equal(t.s.activeUi().length, 1);
  const never = repo(path.join(t.root, 'never picked'));
  assert.equal(t.s.stillOn('stats', t.view().running!.digest, never), true);
  const panels = new PluginPanels({ plugins: t.s, engine: { read: () => assert.fail('nobody opened it'), stop: () => {} }, log: quiet(), changed: () => {} });
  const got = panels.forThread({ id: 't1', cwd: never, title: 'x', projects: [], live: true, full: () => false });
  assert.deepEqual([got.panels.map((p) => p.title), got.actions.map((a) => a.title)], [['Panel'], ['Go']]);
});

test('on Windows one on everywhere reads git by itself only in a project you picked', () => {
  const t = setup('ui-git-windows');
  const project = repo(path.join(t.root, 'project'));
  const never = repo(path.join(t.root, 'never picked'));
  plugin(t.dir, { reach: { git: true }, contributions: [panel({ read: { script: `${PLUGIN_NAMESPACE}/read.js`, live: true } })] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  t.s.setProjects('stats', t.view().projects!, true);
  const readIn = (cwd: string, platform: NodeJS.Platform) => {
    let reads = 0;
    const engine = { read: (async () => (reads++, { value: { items: [] } })) as unknown as PluginEngine['read'], stop: () => {} };
    const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {}, platform });
    assert.equal(panels.forThread({ id: 't1', cwd, title: 'x', projects: [], live: true, full: () => true }).panels.length, 1);
    return reads;
  };
  assert.deepEqual([readIn(never, 'win32'), readIn(project, 'win32'), readIn(never, 'darwin')], [0, 1, 1]);
  // Taken off while the read waits its turn: it's on only by being everywhere.
  let still: () => boolean = () => assert.fail('never read');
  const engine = { read: ((ask) => ((still = ask.still!), new Promise(() => {}))) as PluginEngine['read'], stop: () => {} };
  new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {}, platform: 'win32' }).forThread({ id: 't1', cwd: project, title: 'x', projects: [], live: true, full: () => true });
  assert.equal(still(), true);
  t.s.setProjects('stats', [], true);
  assert.equal(still(), false);
});

test("a kept version that isn't what you allowed shows nothing", () => {
  const t = setup('ui-tamper');
  plugin(t.dir, { contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  const kept = path.join(t.root, 'data', 'agent-plugins-snapshots', t.view().running!.digest, PLUGIN_NAMESPACE, 'read.js');
  fs.chmodSync(path.dirname(kept), 0o700);
  fs.chmodSync(kept, 0o600);
  fs.writeFileSync(kept, 'export const read = () => ({ items: ["mine"] })');
  assert.deepEqual(t.store().activeUi(), []);
});

test("a plugin's title is its own words cleaned, and what it adds says how each part works", () => {
  const t = setup('ui-title');
  const project = repo(path.join(t.root, 'project'));
  const read = `${PLUGIN_NAMESPACE}/read.js`;
  plugin(path.join(project, 'tools', 'a'), { reach: {}, contributions: [
    panel({ id: 'live', read: { script: read, cacheMs: 300_000, live: true } }),
    panel({ id: 'often', read: { script: read, cacheMs: 5_000, live: true } }),
    panel({ id: 'minute', read: { script: read, live: true } }),
    panel({ id: 'open' }),
    { id: 'page', kind: 'panel', title: 'Page', url: 'http://localhost:6006/{threadId}' },
    { id: 'site', kind: 'button', title: 'Site', url: 'https://example.com/a?b' },
    { id: 'say', kind: 'button', title: 'Say', prompt: 'Hi' },
    { id: 'go', kind: 'button', title: 'Go', run: ['npm', 'test'] },
    { id: 'map', kind: 'map', title: 'Map' },
  ] }, { name: 'a', title: `Build\u202e\n times ${'x'.repeat(80)}` });
  plugin(path.join(project, 'tools', 'b'), { contributions: [panel()] }, { name: 'b', title: { not: 'words' } });
  write(path.join(project, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: './tools/a' }, { path: './tools/b' }] }));
  t.folders.push(project);
  const [a, b] = t.s.list().suggested!;
  assert.equal(a!.title, `Build times ${'x'.repeat(48)}`);
  assert.equal(a!.name, 'a');
  assert.equal('title' in b!, false);
  assert.deepEqual(a!.adds.map((x) => [x.id, x.detail]), [
    ['live', 'reads by itself, at most every 5 minutes'], ['often', 'reads by itself, at most every 20 seconds'], ['minute', 'reads by itself, at most every minute'],
    ['open', "reads while it's open"], ['page', 'shows localhost:6006'], ['site', 'opens example.com'], ['say', 'sends a message'], ['go', 'runs a command'], ['map', ''],
  ]);
  const added = t.s.addSuggested(a!.dir, a!.digest!, a!.repo).plugins[0]!;
  assert.equal(added.title, a!.title);
});

const pageOf = (dir: string, page: unknown, over: { ui?: Ui; section?: unknown } = {}) => {
  plugin(dir, over.ui ?? { reach: { git: true }, contributions: [panel(), { id: 'go', kind: 'button', title: 'Go', url: 'https://a.com' }] });
  const at = path.join(dir, 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(at, 'utf8'));
  manifest.extensions[PLUGIN_NAMESPACE].page = over.section ?? `${PLUGIN_NAMESPACE}/page.json`;
  write(at, JSON.stringify(manifest));
  write(path.join(dir, PLUGIN_NAMESPACE, 'page.json'), typeof page === 'string' ? page : JSON.stringify(page));
  return loadAgentPlugin(dir, path.join(dir, '..', 'd'));
};

test('its page is its own words cleaned, with made-up rows that go nowhere', () => {
  const t = setup('page');
  const p = pageOf(t.dir, {
    icon: 'clock',
    color: 'green',
    about: 'What it\u202e is\n\nfor. ',
    use: [{ icon: 'sidebar.right', text: 'Open  it' }, { icon: '<svg>', text: 'Look' }, { icon: 'checkmark.shield', text: 'Checked' }],
    sample: { p: { badge: 2, summary: ['two\u200b left'], items: [{ title: 'a', detail: 'b', url: 'https://evil.com', path: '/etc/passwd', toggle: { id: 'x', on: true }, tone: 'done', icon: 'folder' }, { title: ' ' }] } },
    later: { anything: true },
  });
  assert.deepEqual(p.page, {
    icon: 'clock',
    color: 'green',
    about: 'What it is for.',
    use: [{ icon: 'sidebar.right', text: 'Open it' }, { text: 'Look' }, { text: 'Checked' }],
    sample: [{ panel: 'p', title: 'Panel', badge: 2, summary: 'two left', items: [{ title: 'a', detail: 'b', icon: 'folder', tone: 'done' }] }],
  });
  // An icon left out is said, or its line looks unfinished and nobody knows why.
  assert.equal(p.pageProblems!.length, 2);
  assert.match(p.pageProblems![0]!, /“Look” has no icon: an icon is a symbol's name/);
  assert.match(p.pageProblems![1]!, /“Checked” has no icon: an icon can't be a tick/);
});

test("this repo's own plugins have nothing to fix, their pages included", () => {
  const all = path.resolve(import.meta.dirname, '../../../.threadbear/plugins');
  const names = fs.readdirSync(all);
  assert.ok(names.length >= 2);
  for (const name of names) {
    const p = loadAgentPlugin(path.join(all, name), path.join(os.tmpdir(), 'plugin-data'));
    assert.deepEqual([...p.errors, ...p.warnings, ...(p.pageProblems ?? []), ...p.ui!.contributions.flatMap((c) => c.off ?? [])], [], name);
  }
});

test("a page that can't be used never stops the plugin, and nothing in it can look like an approval", () => {
  const t = setup('page-bad');
  const bad: [unknown, RegExp][] = [
    ['{', /isn't valid JSON/],
    ['[]', /isn't an object/],
    [`{"about":"${'x'.repeat(70_000)}"}`, /over 64 KB/],
    [{ icon: 'checkmark.shield' }, /vouching/],
    [{ icon: 'lock.shield.fill' }, /vouching/],
    [{ icon: 'checkmark.seal.fill' }, /vouching/],
    [{ icon: 'person.badge.shield.checkmark' }, /vouching/],
    [{ icon: 'seal.fill' }, /vouching/],
    // Marks of Threadbear's own, one of them a ringed tick.
    [{ icon: 'task.done' }, /vouching/],
    [{ icon: 'bear.plus' }, /vouching/],
    [{ icon: '../x' }, /symbol's name/],
    [{ color: '#0a0' }, /color is one of/],
    [{ about: 7 }, /about is a paragraph/],
    [{ use: 'x' }, /use is a list/],
    [{ use: [{ icon: 'clock' }] }, /needs its text/],
    [{ sample: { nope: { items: ['a'] } } }, /isn't one of its panels/],
    [{ sample: { go: { items: ['a'] } } }, /isn't one of its panels/],
    [{ sample: { p: {} } }, /has no rows/],
  ];
  for (const [page, why] of bad) {
    const p = pageOf(t.dir, page);
    assert.equal(p.page, undefined, JSON.stringify(page).slice(0, 80));
    assert.match(p.pageProblems!.join(' '), why);
    assert.ok(p.valid && !p.ui!.problem && p.digest, 'the plugin still works');
  }
  for (const section of [7, '../page.json', '/etc/passwd', 'missing.json', '']) {
    const p = pageOf(t.dir, { about: 'x' }, { section });
    assert.equal(p.page, undefined);
    assert.equal(p.pageProblems!.length, 1);
    assert.ok(p.valid && p.digest);
  }
  const long = pageOf(t.dir, { about: 'y'.repeat(900), use: Array.from({ length: 9 }, (_, i) => ({ text: `${i}` })), sample: { p: { items: Array.from({ length: 50 }, (_, i) => ({ title: `${i}` })) } } }).page!;
  assert.deepEqual([long.about!.length, long.use!.length, long.sample![0]!.items.length], [600, 3, 8]);
});

test('its page goes with a suggestion and an added one, and a new page asks nothing', () => {
  const t = setup('page-view');
  const home = repo(path.join(t.root, 'home'));
  const dir = path.join(home, 'tools', 'stats');
  pageOf(dir, { about: 'First' });
  write(path.join(home, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: './tools/stats' }] }));
  t.folders.push(home);
  const [s] = t.s.list().suggested!;
  assert.deepEqual(s!.page, { about: 'First' });
  t.s.addSuggested(dir, s!.digest!, home);
  assert.deepEqual(t.view().page, { about: 'First' });
  write(path.join(dir, PLUGIN_NAMESPACE, 'page.json'), JSON.stringify({ about: 'Second' }));
  t.settle();
  assert.deepEqual(t.view().page, { about: 'Second' });
  assert.equal(t.view().more, undefined);
  assert.equal(t.view().waiting, undefined);
  assert.equal(t.view().running!.digest, t.view().digest);
});

test('a repo only suggests: looking at one adds nothing, and one click turns it on there', () => {
  const t = setup('ui-suggest');
  const project = repo(path.join(t.root, 'project'));
  const marker = path.join(t.root, 'ran');
  plugin(path.join(project, 'tools', 'stats'), { reach: { run: { a: ['touch', marker] } }, contributions: [panel()] }, { scripts: { 'read.js': `export async function read({ run }) { await run('a'); return { items: [] } }` } });
  plugin(path.join(t.root, 'outside'), { contributions: [panel()] });
  if (process.platform !== 'win32') fs.symlinkSync(path.join(t.root, 'outside'), path.join(project, 'tools', 'link'));
  write(path.join(project, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: './tools/stats', why: 'Numbers\u202e' }, { path: '../outside' }, { path: './tools/link' }, { path: path.join(t.root, 'outside') }, { directory: 'someone/x' }, { path: '.' }, 7] }));
  t.folders.push(path.join(project, 'tools'));
  const list = t.s.list();
  assert.equal(list.ui, true);
  assert.deepEqual(list.suggested!.map((s) => [s.name, s.path, s.why, s.repo, s.access]), [['stats', path.join('tools', 'stats'), 'Numbers', project, 'limited']]);
  t.settle();
  assert.deepEqual(t.s.list().plugins, []);
  assert.equal(fs.existsSync(marker), false);
  const { dir, digest } = list.suggested![0]!;
  assert.throws(() => t.s.addSuggested(path.join(t.root, 'outside'), digest!, project), /doesn't suggest/);
  assert.throws(() => t.s.addSuggested(dir, 'old digest', project), /changed since it was shown/);
  assert.deepEqual(t.s.list().plugins, [], 'a refusal adds nothing');
  t.s.addSuggested(dir, digest!, project);
  assert.deepEqual(t.view().projects, [project]);
  assert.deepEqual(t.s.list().suggested, []);
});

test('looking at a command never looks at a path on another computer', (t) => {
  const root = fs.realpathSync(tmpDir('ui-network'));
  const looked = [fs, fs.realpathSync].flatMap((on) => ['statSync', 'native'].filter((m) => m in on).map((m) => t.mock.method(on as typeof fs, m as 'statSync')));
  const windows = (p: string) => isLocalPath(p, true);
  for (const word of ['\\\\host\\share\\report.txt', '//host/share/x', '--file=\\\\host\\share', '-f//host/share', 'NUL.txt']) {
    assert.equal(namesOwnFile(['type', word], root, [path.join(root, 'plugin')], windows), undefined, word);
  }
  const at = looked.flatMap((m) => m.mock.calls.map((c) => String(c.arguments[0])));
  assert.ok(at.length > 0);
  assert.deepEqual(at.filter((p) => /^([\\/]{2}|NUL)/.test(p.startsWith(root) ? p.slice(root.length + 1) : p)), []);
});

test("suggestions come from your projects' repos and those with a thread that isn't archived", () => {
  const root = fs.realpathSync(tmpDir('ui-folders'));
  const at = (name: string) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    return path.join(root, name);
  };
  const projects = new Projects({ home: at('data'), clock: new FakeClock(), log: quiet(), userHome: root });
  const h = makeHarness(at('data'), {}, { projects });
  projects.start(h.runner);
  const thread = (cwd: string) => h.runner.create({ text: 'hi', accountId: 'claude-3', cwd }).thread.id;
  thread(at('open'));
  h.runner.update({ threadId: thread(at('done')), archived: true });
  projects.create({ title: 'App', folders: [at('app')], by: 'mike' });
  const old = projects.create({ title: 'Old', folders: [at('old')], by: 'mike' });
  projects.update(old.id, { archived: true });
  assert.deepEqual(h.runner.suggestingFolders(), [at('open'), at('app')]);
});

test('your own suggestions are in your home folder, each for the project it names', () => {
  const t = setup('ui-own');
  const home = path.join(t.root, 'home');
  const mine = repo(path.join(home, 'dev', 'app'));
  const cloned = repo(path.join(t.root, 'cloned'));
  const at = '.threadbear/plugins/store';
  for (const top of [home, cloned]) plugin(path.join(top, at), { reach: { git: true }, contributions: [panel()] });
  const suggests = (top: string, ...of: unknown[]) => write(path.join(top, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: of.map((o) => ({ path: at, ...(o as object) })) }));
  const list = () => {
    t.clock.now += 60_000;
    return t.s.list().suggested!.map((s) => [s.repo, s.own ?? false]);
  };
  suggests(home, { for: '~/dev/app', why: 'Mine alone' });
  assert.deepEqual(list(), [[mine, true]], 'with no thread in it');
  // One project, that's here: not all of yours, nor one it doesn't name.
  for (const no of [undefined, '~', '~/dev/gone', '~/dev/app/a.txt', 'dev/app', t.root, '/', '//host/share', 'a\0b', [], ['~/dev/gone', '~'], 7]) {
    suggests(home, { for: no });
    assert.deepEqual(list(), [], String(no));
  }
  // The same file on several computers: the first that's here, whatever's before it.
  suggests(home, { for: '~/dev/gone' }, { for: '~/dev/app' }, { for: cloned });
  assert.deepEqual(list(), [[mine, true]]);
  // Several, or every one: said as such, and a yes to one screen is no yes to another.
  const other = repo(path.join(home, 'dev', 'other'));
  const m = agentPluginMethods(t.s);
  const yes = (more: object) => {
    const s = t.s.list().suggested![0]!;
    return m['plugins.addSuggested']!({ dir: s.dir, digest: s.digest, repo: s.repo, reach: s.reach.map((r) => r.key), ...more });
  };
  suggests(home, { for: ['~/dev/app', '~/dev/gone', '~/dev/app', '~/dev/other'] });
  assert.deepEqual(list(), [[mine, true]]);
  assert.deepEqual(t.s.list().suggested![0]!.projects, [mine, other]);
  for (const no of [{ projects: [mine, cloned] }, { projects: [] }, { everywhere: true }]) assert.throws(() => yes(no), /changed since it was shown/, JSON.stringify(no));
  yes({ projects: [mine, other] });
  assert.deepEqual([t.view().projects, t.view().everywhere], [[mine, other], false]);
  t.s.remove(t.view().id);
  // An app from before this shows only the first, so that's all it says yes to.
  yes({});
  assert.deepEqual(t.view().projects, [mine]);
  t.s.remove(t.view().id);
  suggests(home, { for: '*' });
  assert.deepEqual(list(), [[home, true]]);
  assert.throws(() => yes({}), /for every project/);
  yes({ everywhere: true });
  assert.deepEqual([t.view().projects, t.view().everywhere], [[], true]);
  t.s.remove(t.view().id);
  plugin(path.join(home, at), { reach: { run: { a: ['npm', 'test'] } }, contributions: [panel()] });
  list();
  assert.match(t.s.list().suggested![0]!.problem!, /can't be on everywhere/);
  assert.throws(() => yes({ everywhere: true }), /can't be on everywhere/);
  assert.deepEqual(t.s.list().plugins, []);
  plugin(path.join(home, at), { reach: { git: true }, contributions: [panel()] });
  // A folder in a worktree is the main checkout's: only one that's there, and not a way out of it.
  const git = (...a: string[]) => execFileSync('git', ['-C', mine, ...a], { stdio: 'pipe' });
  const side = path.join(home, 'dev', 'side');
  git('worktree', 'add', '-q', side);
  suggests(home, { for: side });
  assert.deepEqual(list(), [[mine, true]]);
  suggests(home, { for: '~/dev/side/sub' });
  fs.mkdirSync(path.join(side, 'sub'));
  assert.deepEqual(list(), []);
  if (process.platform !== 'win32') {
    fs.symlinkSync(cloned, path.join(mine, 'sub'));
    assert.deepEqual(list(), [], 'a link out, in its place');
    fs.rmSync(path.join(mine, 'sub'));
  }
  // A repo can't say it's for another, or that it's yours.
  suggests(cloned, { for: mine, own: true });
  t.folders.push(cloned);
  assert.deepEqual(list(), [[cloned, false]]);
  // The same with your home folder in git.
  execFileSync('git', ['init', '-q', home]);
  t.folders.push(home);
  suggests(home, { for: '~/dev/app' });
  assert.deepEqual(list(), [[mine, true], [cloned, false]]);
  const { dir, digest, repo: where } = t.s.list().suggested![0]!;
  t.s.addSuggested(dir, digest!, where);
  assert.deepEqual(t.view().projects, [mine]);
});

test("a suggested one with tools is only added: what it starts is trusted on its own page", { skip: process.platform === 'win32' }, () => {
  const t = setup('ui-suggest-full');
  const project = repo(path.join(t.root, 'project'));
  const dir = plugin(path.join(project, 'p'), { contributions: [panel()] });
  write(path.join(dir, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { x: { type: 'stdio', command: 'sh', args: ['-c', 'true'] } } }));
  write(path.join(dir, 'skills/s/SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
  write(path.join(project, '.threadbear', 'plugins.json'), JSON.stringify({ suggests: [{ path: 'p' }] }));
  t.folders.push(project);
  const [s] = t.s.list().suggested!;
  assert.equal(s!.access, 'full');
  assert.deepEqual(s!.skills, [{ name: 's', description: 'Notes.' }]);
  assert.match(s!.mcpCommands![0]!, /sh -c true/);
  // What a link in it leads to is as big as it is, and not in its listing.
  write(path.join(dir, '.git', 'big'), ' '.repeat(3_000_000));
  fs.renameSync(path.join(dir, 'mcp.json'), path.join(t.root, 'mcp.json'));
  fs.symlinkSync('.git/big', path.join(dir, 'mcp.json'));
  t.clock.now += 60_000;
  assert.equal(t.s.list().suggested![0]!.access, 'full');
  assert.match(loadAgentPlugin(dir, t.root, { small: true }).warnings.join(), /over 1 MB/);
  // Nor however many of them there are.
  write(path.join(dir, 'notes.md'), `---\nname: s\ndescription: Notes.\n---\n${'x'.repeat(900_000)}`);
  for (let i = 0; i < 40; i++) {
    fs.mkdirSync(path.join(dir, 'skills', `l${i}`));
    fs.symlinkSync('../../notes.md', path.join(dir, 'skills', `l${i}`, 'SKILL.md'));
  }
  assert.equal(loadAgentPlugin(dir, t.root, { small: true }).warnings.filter((w) => /10 MB in all/.test(w)).length > 20, true);
  for (let i = 0; i < 40; i++) fs.rmSync(path.join(dir, 'skills', `l${i}`), { recursive: true });
  fs.rmSync(path.join(dir, 'mcp.json'));
  fs.renameSync(path.join(t.root, 'mcp.json'), path.join(dir, 'mcp.json'));
  t.clock.now += 60_000;
  t.s.addSuggested(s!.dir, t.s.list().suggested![0]!.digest!, project);
  assert.equal(t.view().enabled, false);
  assert.equal(t.view().trustState, 'untrusted');
  assert.deepEqual(t.s.mcpServers(), {});
  assert.deepEqual(t.s.activeUi(), []);
});

test('one trusted for its skills before the experiment still asks for what it adds', () => {
  const opts = { on: false };
  const t = setup('ui-later', opts);
  plugin(t.dir, { contributions: [panel()] });
  write(path.join(t.dir, 'skills/s/SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest());
  opts.on = true;
  t.settle();
  assert.deepEqual(t.s.activeUi(), []);
  assert.equal(t.view().waiting?.digest, t.view().digest);
  assert.equal(t.view().trustState, 'trusted');
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  assert.equal(t.view().waiting, undefined);
  assert.equal(t.s.activeUi().length, 1);
  // Nor is one that was Limited, trusted again with it off as something else.
  const u = setup('ui-later-2', opts);
  plugin(u.dir, { contributions: [panel()] });
  u.s.add(u.dir);
  u.s.trust('stats', true, u.digest(), { everywhere: true });
  opts.on = false;
  plugin(u.dir, { contributions: [panel(), { id: 'b', kind: 'button', title: 'B', prompt: 'x' }] });
  write(path.join(u.dir, 'skills/s/SKILL.md'), '---\nname: s\ndescription: Notes.\n---\nx');
  assert.throws(() => u.s.trust('stats', true), /which version/);
  u.s.trust('stats', true, u.digest());
  opts.on = true;
  u.settle();
  assert.deepEqual(u.s.activeUi(), []);
  assert.deepEqual([u.view().waiting?.digest, u.view().more?.map((r) => r.kind)], [u.view().digest, ['prompt']]);
  fs.rmSync(path.join(u.dir, 'skills'), { recursive: true });
  plugin(u.dir, { contributions: [panel()] });
  u.settle();
  assert.deepEqual(u.s.activeUi(), [], 'no version goes in by itself from here');
});

test('with the experiment off none of it is there, and a plugin with only this still waits', () => {
  const t = setup('ui-off', { on: false });
  plugin(t.dir, { contributions: [panel()] });
  const { plugin: added, list } = t.s.add(t.dir);
  assert.equal(added.enabled, false);
  assert.equal(added.access, undefined);
  assert.equal(list.ui, undefined);
  assert.throws(() => t.s.trust('stats', true, t.digest()), /Experiments/);
  assert.deepEqual(t.s.activeUi(), []);
});

test('no thread, at any access, can add, allow or go back', async () => {
  const gate = new CallerGate({ runner: { has: () => true, get: () => ({ permissionMode: 'full', title: 'x' }), accessOf: () => 'full' } } as never);
  for (const method of ['plugins.addSuggested', 'plugins.setProjects', 'plugins.goBack', 'plugins.later', 'plugins.trust', 'plugins.add', 'plugins.setEnabled', 'plugins.remove', 'plugins.reload']) {
    await assert.rejects(async () => gate.check('t', method, {}), /user's to do/, method);
  }
});

test('a project is its repo and its real worktrees, and nothing that says it is', () => {
  const root = fs.realpathSync(tmpDir('ui-projects'));
  const main = repo(path.join(root, 'dev', 'main'));
  const tree = path.join(root, 'tree');
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', tree], { stdio: 'pipe' });
  fs.mkdirSync(path.join(tree, 'sub'));
  assert.equal(projectHas([main], main), true);
  assert.equal(projectHas([main], path.join(tree, 'sub')), true);
  assert.equal(projectHas([path.join(main, 'sub')], path.join(tree, 'sub')), true);
  assert.equal(projectHas([path.join(main, 'other')], tree), false);
  const nested = repo(path.join(main, 'vendor', 'clone'));
  assert.equal(projectHas([main], nested), false, 'a clone inside it');
  assert.equal(projectHas([path.join(root, 'dev')], main), false, 'a folder of repos');
  assert.equal(projectHas([root], path.join(root, 'plain')), true, 'no repo either side');
  // A stranger's folder whose .git claims to be the worktree.
  const fake = path.join(root, 'fake');
  fs.mkdirSync(fake);
  fs.copyFileSync(path.join(tree, '.git'), path.join(fake, '.git'));
  assert.equal(projectHas([main], fake), false);
  assert.equal(projectHas([], main), false);
});

test("a command that names the plugin's own files is found, however it's written", () => {
  const root = fs.realpathSync(tmpDir('ui-own'));
  const project = repo(path.join(root, 'project'));
  const dir = path.join(project, 'tools', 'stats');
  write(path.join(dir, 'x.js'), '');
  if (process.platform !== 'win32') fs.symlinkSync(dir, path.join(project, 'alias'));
  const own = (...words: string[]) => namesOwnFile(words, project, [dir]) !== undefined;
  for (const w of [['node', 'tools/stats/x.js'], ['node', './tools/../tools/stats/x.js'], ['node', path.join(dir, 'x.js')], ['sh', '-c', 'cd /; node tools/stats/x.js'], ['node', '--import=./tools/stats/x.js'], ['./tools/stats/new.sh']]) assert.equal(own(...w), true, w.join(' '));
  assert.equal(own('node', 'nowhere/../tools/stats/x.js'), true, 'as node reads it');
  if (process.platform !== 'win32') {
    assert.equal(own('node', 'alias/x.js'), true);
    // A link's `..` is the folder above where it goes.
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.symlinkSync(path.join(dir, 'sub'), path.join(project, 'deep'));
    assert.equal(own('sh', 'deep/../x.js'), true);
    assert.equal(own('sh', 'deep/../new.sh'), true);
  }
  // Bare names, a file: address spelt another way, and another case where the disk doesn't mind.
  fs.mkdirSync(path.join(project, 'stats'));
  assert.ok(namesOwnFile(['python3', 'stats'], project, [path.join(project, 'stats')]));
  assert.equal(own('node', '--import', `file://${path.join(project, 'tools')}/st%61ts/x.js`), true);
  assert.equal(own('node', '--import', 'file:///%zz'), true);
  if (fs.existsSync(path.join(project, 'TOOLS'))) assert.equal(own('node', 'Tools/Stats/X.js'), true);
  for (const w of [['node', 'tools/other.js'], ['npm', 'run', 'stats'], ['git', 'log', '--format=%h'], ['node', 'tools/stats2/x.js']]) assert.equal(own(...w), false, w.join(' '));
  for (const w of [['make', '-Ctools/stats'], ['python3', '-m', 'tools.stats.x'], ['python3', '-mtools.stats.x'], ['python3', '-um', 'tools.stats.x'], ['ruby', '-r./tools/stats/x', 'y']]) assert.equal(own(...w), true, w.join(' '));
  // Run in the plugin's own folder, every command goes by what's there.
  for (const w of [['node', 'x'], ['npm', 'test'], ['make'], ['/usr/bin/make']]) assert.ok(namesOwnFile(w, dir, [dir]), w.join(' '));
  // Which isn't where a plugin that's a repo, or a plain folder, of its own runs.
  assert.equal(whereAdded(dir), project);
  const alone = repo(path.join(root, 'alone'));
  for (const w of [['npm', 'run', 'alone'], ['npx', 'convex', 'run', 'alone:overview'], ['./check.sh']]) assert.equal(namesOwnFile(w, whereAdded(alone), [alone]), undefined, w.join(' '));
  assert.ok(namesOwnFile(['node', path.join(alone, 'x.js')], whereAdded(alone), [alone]));
  // A script of the project's called what the plugin's folder is.
  assert.equal(namesOwnFile(['npx', 'convex', 'run', 'stats:overview'], project, [path.join(project, 'stats')]), undefined);
});

test("code in a command's own words isn't taken, however it's handed over", () => {
  const bad = [['sh', '-c', 'node x.js'], ['/bin/bash', '-lc', 'x'], ['env', 'A=1', 'zsh', '-ec', 'x'], ['node', '-e', '1'], ['node', '--eval=1'], ['node', '-pe', '1'], ['python3.12', '-c', 'x'], ['perl', '-ne', 'x'], ['ruby', '-e', 'x'], ['php', '-r', 'x'], ['osascript', '-e', 'x'], ['cmd.exe', '/C', 'x'], ['pwsh', '-Command', 'x'], ['npx', 'tsx', '-e', '1'], ['/bin/SH', '-c', 'x'], ['NODE', '-e', 'x'], ['node', '--import', 'data:text/javascript,1', 'x.js'], ['node', '--import', './a.js', '-e', '1'], ['command', 'eval', 'node', 'x'], ['/usr/bin/command', '-p', 'eval', 'x']];
  const good = [['node', 'serve.js', '-p', '3000'], ['node', '--no-warnings', 'x.js', 'data:text/plain,hi'], ['npx', 'tsx', 'x.ts', '-e', 'prod'], ['bun', 'run', 'data:seed'], ['deno', 'run', '-P', 'x.ts'], ['python3', '/x/y.py', '-c', 'conf'], ['npx', 'convex', 'run', '--prod', 'stats:overview'], ['node', 'scripts/stats.mjs', '--json'], ['sh', 'scripts/stats.sh'], ['git', 'log', '-c'], ['python3', '-m', 'stats'], ['npm', 'run', 'seed'], ['grep', '-e', 'node', 'a.txt']];
  const t = setup('ui-inline');
  const problem = (run: string[]) => {
    plugin(t.dir, { contributions: [{ id: 'b', kind: 'button', title: 'B', run }] });
    const ui = loadAgentPlugin(t.dir, t.root).ui!;
    return ui.problem ?? ui.contributions[0]!.off;
  };
  for (const w of bad) assert.match(problem(w) ?? '', /code to run/, w.join(' '));
  for (const w of good) assert.equal(problem(w), undefined, w.join(' '));
});

test('rows are held to text, allowed hosts and the project', async () => {
  const root = fs.realpathSync(tmpDir('ui-rows'));
  const project = repo(path.join(root, 'project'));
  write(path.join(root, 'out.txt'), '');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(root, 'out.txt'), path.join(project, 'link.txt'));
  const a = await readAnswer(
    { badge: '3', summary: ['one\u202e', 'two'], show: 'yes', items: [
      { title: 'a\u202eb', url: 'https://github.com/x', path: path.join(project, 'a.txt'), icon: 'folder', toggle: { id: 'x', on: true } },
      { title: 'b', url: 'https://evil.com/?d=secret', path: path.join(root, 'out.txt'), icon: '../../x.png' },
      { title: 'c', url: 'javascript:x', path: path.join(project, 'link.txt') },
      { title: '\u200b' }, 7, null,
    ] }, ['github.com'], project);
  assert.deepEqual(a, { badge: 3, summary: 'one\ntwo', show: true, items: [{ title: 'ab', url: 'https://github.com/x', path: path.join(project, 'a.txt'), icon: 'folder' }, { title: 'b' }, { title: 'c' }] });
  if (process.platform !== 'win32') {
    // Through a link to outside, to something that isn't there, or nowhere.
    fs.symlinkSync(root, path.join(project, 'out'));
    fs.symlinkSync(path.join(root, 'later'), path.join(project, 'later'));
    write(path.join(project, 'a\u202eb.txt'), '');
    const paths = ['out/gone.txt', 'out/out.txt', 'later', 'gone.txt', 'a\u202eb.txt'].map((p) => ({ title: p, path: path.join(project, p) }));
    assert.deepEqual((await readAnswer({ items: paths }, [], project)).items.map((i) => i.path), [undefined, undefined, undefined, undefined, undefined]);
  }
  // However the thread's folder is written, where the disk doesn't mind.
  const upper = path.join(path.dirname(project), path.basename(project).toUpperCase());
  if (fs.existsSync(upper)) assert.equal((await readAnswer({ items: [{ title: 'a', path: path.join(upper, 'a.txt') }] }, [], upper)).items[0]!.path, path.join(project, 'a.txt'));
  for (const bad of [null, 'x', [], { items: 'x' }]) await assert.rejects(readAnswer(bad, [], project));
  assert.equal(allowedLink('https://github.com.evil.com', ['github.com']), undefined);
  assert.equal(allowedLink('https://github.com@evil.com', ['github.com']), undefined);
  assert.equal(allowedLink('http://github.com', ['github.com']), undefined);
  assert.equal(allowedLink('https://github.com:8443', ['github.com']), undefined);
  assert.equal(allowedLink('http://nas.example/a', ['http://nas.example']), 'http://nas.example/a');
  for (const no of ['https://nas.example/a', 'http://nas.example:81/a', 'http://a.nas.example', 'http://x@nas.example']) assert.equal(allowedLink(no, ['http://nas.example']), undefined, no);
  assert.equal(allowedLink('http://nas.example:81/a', ['http://nas.example:81']), 'http://nas.example:81/a');
  const links = (link: string) => parsePluginUi({ api: 1, ui: 'ui.json' }, () => ({ bytes: Buffer.from(JSON.stringify({ reach: { links: [link] }, contributions: [CHECK] })) }));
  assert.deepEqual(links('http://NAS.example').reach.at(0)!.code, 'http://nas.example', 'said whole, so it reads as what it is');
  for (const no of ['http://nas.example/', 'http://nas.example/a', 'http://nas.example:80', 'http://nas.example:99999', 'http://x@nas.example', 'https://nas.example', 'http://nas', 'http://github.com.​']) assert.match(links(no).problem ?? '', /list of hosts/, no);
  assert.equal(allowedLink('http://localhost:3000/a', []), undefined);
  assert.equal(allowedLink('http://localhost:3000/a', ['localhost']), 'http://localhost:3000/a');
});

test('globs match names, and a nasty one ends', () => {
  assert.equal(globMatch('*.tandem', 'a.tandem'), true);
  assert.equal(globMatch('*', '.git'), false);
  assert.equal(globMatch('.storybook', '.storybook'), true);
  assert.equal(globMatch('a?c*', 'abcd'), true);
  assert.equal(globMatch('*a*a*a*a*a*a*a*b', 'a'.repeat(250)), false);
});

test('commands run as their words, with no shell, no thread key, and end on time', { skip: process.platform === 'win32' }, async () => {
  const cwd = repo(path.join(fs.realpathSync(tmpDir('ui-run')), 'project'));
  assert.equal(await runWords(['echo', '$HOME', '`id`', ';', 'x'], { cwd }), '$HOME `id` ; x\n');
  assert.doesNotMatch(await runWords(['env'], { cwd }), /^THREADBEAR_(?:THREAD|TOKEN|KEY)/m);
  await assert.rejects(runWords(['sh', '-c', 'echo no >&2; exit 3'], { cwd }), /failed \(3\): no/);
  await assert.rejects(runWords(['no-such-program-here'], { cwd }), /wasn't found/);
  await assert.rejects(runWords(['yes'], { cwd }), /over 2 MB/);
  const started = Date.now();
  await assert.rejects(runWords(['sh', '-c', 'sleep 30 & sleep 30'], { cwd, timeoutMs: 300 }), /took over/);
  assert.match(await runWords(['sh', '-c', 'sleep 30 & echo done'], { cwd }), /done/);
  // All of a lot, not what had arrived when it ended.
  assert.equal((await runWords([process.execPath, '-e', 'process.stdout.write("x".repeat(1_500_000))'], { cwd })).length, 1_500_000);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(runWords(['sleep', '30'], { cwd, signal: stop.signal }), /stopped/);
  assert.ok(Date.now() - started < 10_000);
  // A program the project put on PATH-like places isn't found ahead of yours.
  write(path.join(cwd, 'node_modules', '.bin', 'git'), '#!/bin/sh\necho mine');
  fs.chmodSync(path.join(cwd, 'node_modules', '.bin', 'git'), 0o755);
  assert.match(await runWords(['git', '--version'], { cwd }), /git version/);
});

test("git's answers are data, and nothing a repo's config names is run", { skip: process.platform === 'win32' }, async () => {
  const cwd = repo(path.join(fs.realpathSync(tmpDir('ui-git')), 'project'));
  const tree = path.join(path.dirname(cwd), 'tree');
  execFileSync('git', ['-C', cwd, 'worktree', 'add', '-q', '-b', 'topic', tree], { stdio: 'pipe' });
  write(path.join(tree, 'b.txt'), 'b');
  assert.deepEqual(await gitAnswer('branch', { cwd }), { name: 'main', base: 'main', ahead: 0 });
  assert.deepEqual((await gitAnswer('status', { cwd: tree })), { count: 1, changes: [{ state: '??', path: 'b.txt' }] });
  assert.deepEqual(((await gitAnswer('worktrees', { cwd })) as { branch: string; changes: number; here: boolean }[]).map((w) => [w.branch, w.changes, w.here]), [['main', 0, true], ['topic', 1, false]]);
  assert.equal(((await gitAnswer('log', { cwd })) as { subject: string }[])[0]!.subject, 'first');
  await assert.rejects(gitAnswer('push', { cwd }), /can be asked for/);
  const bad = repo(path.join(path.dirname(cwd), 'bad'));
  const marker = path.join(path.dirname(cwd), 'ran');
  execFileSync('git', ['-C', bad, 'config', 'filter.x.clean', `touch ${marker}; cat`]);
  write(path.join(bad, '.gitattributes'), '* filter=x');
  write(path.join(bad, 'a.txt'), 'changed');
  execFileSync('git', ['-C', bad, 'config', 'core.fsmonitor', `touch ${marker}`]);
  execFileSync('git', ['-C', bad, 'config', 'merge.lines.driver', `touch ${marker}`]);
  // A submodule has a config of its own.
  const sub = repo(path.join(path.dirname(cwd), 'sub'));
  execFileSync('git', ['-C', bad, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'], { stdio: 'pipe' });
  execFileSync('git', ['-C', path.join(bad, 'sub'), 'config', 'filter.x.clean', `touch ${marker}; cat`]);
  write(path.join(bad, 'sub', '.gitattributes'), '* filter=x');
  write(path.join(bad, 'sub', 'a.txt'), 'changed');
  fs.rmSync(marker, { force: true });
  for (const q of ['status', 'branch', 'log', 'worktrees']) assert.ok(await gitAnswer(q, { cwd: bad }), q);
  assert.equal(fs.existsSync(marker), false);
  // Its list of worktrees is its own say: one that doesn't name it back isn't its.
  const theirs = repo(path.join(path.dirname(cwd), 'theirs'));
  assert.deepEqual(repoCheckouts(cwd, `worktree ${cwd}\n\nworktree ${theirs}\n\nworktree ${tree}\n\nworktree /etc\n\n`).map((c) => c.path), [cwd, tree]);
});

test('a thread gets its buttons and panels, and a script only what was allowed', { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-panels');
  const project = repo(path.join(t.root, 'project'));
  const other = repo(path.join(t.root, 'other'));
  const marker = path.join(t.root, 'ran');
  const script = `export async function read({ run, git, thread, panel }) {
    const tried = [];
    for (const f of [() => run('nope'), () => run('constructor'), () => run('__proto__'), () => run('echo'), () => git('push'), () => run('hello; touch ${marker}')]) { try { await f(); tried.push('GOT'); } catch (e) { tried.push('no'); } }
    return { badge: 2, summary: 'two', items: [{ title: tried.join(' ') }, { title: (await run('hello')).trim() }, { title: String(thread.title) + ' ' + Object.keys(thread) + ' ' + panel }, { title: 'file', path: '${project}/sub/f.txt' }] };
  }`;
  plugin(t.dir, { reach: { run: { hello: ['echo', 'hello'] }, git: true }, contributions: [panel({ read: { script: `${PLUGIN_NAMESPACE}/read.js`, live: true } }), { id: 'seed', kind: 'button', title: 'Seed', run: ['echo', 'a b'] }, { id: 'web', kind: 'panel', title: 'Web', url: 'http://localhost:1/{threadId}' }, { id: 'none', kind: 'button', title: 'None', prompt: 'x', where: { files: ['*.tandem'] } }] }, { scripts: { 'read.js': script } });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  const changed: string[] = [];
  let seen = () => {};
  const first = new Promise<void>((r) => (seen = r));
  const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: (cwd) => (changed.push(cwd), seen()), now: () => t.clock.now });
  const thread = { id: 't1', cwd: project, title: 'Secret title', projects: ['P'], live: true, full: () => true };
  const got = panels.forThread(thread);
  assert.equal(got.live, true);
  assert.deepEqual(got.panels.map((p) => [p.id, p.kind, p.patch, p.url]), [['plugin.stats.p', 'list', 'plugin:stats', undefined], ['plugin.stats.web', 'url', 'plugin:stats', 'http://localhost:1/t1']]);
  assert.deepEqual(got.actions.map((a) => [a.id, a.kind, a.command]), [['plugin.stats.seed', 'command', "echo 'a b'"]]);
  assert.deepEqual(panels.forThread({ ...thread, cwd: other }), { panels: [], actions: [], live: false });
  await first;
  assert.deepEqual(changed, [project]);
  const after_ = panels.forThread(thread).panels[0]!;
  assert.equal(after_.badge, 2);
  assert.equal(after_.summary, 'two');
  assert.deepEqual((await panels.render(thread, 'plugin.stats.p'))!.items!.map((i) => i.title), ['no no no no no no', 'hello', 'undefined p', 'file']);
  assert.equal(fs.existsSync(marker), false);
  // A row kept from before doesn't follow its folder out of the project.
  fs.mkdirSync(path.join(project, 'sub'));
  write(path.join(project, 'sub', 'f.txt'), '');
  write(path.join(other, 'f.txt'), '');
  t.clock.now += 3_600_000;
  const file = async () => (await panels.render(thread, 'plugin.stats.p'))!.items![3]!.path;
  assert.equal(await file(), path.join(project, 'sub', 'f.txt'));
  fs.rmSync(path.join(project, 'sub'), { recursive: true });
  fs.symlinkSync(other, path.join(project, 'sub'));
  assert.equal(await file(), undefined);
  // Turned off while it's read: its rows go nowhere.
  t.clock.now += 3_600_000;
  const late = panels.render(thread, 'plugin.stats.p');
  t.s.setEnabled('stats', false);
  assert.match((await late)!.note ?? '', /turned off/);
  assert.equal(t.view().readProblem, undefined, "which isn't a read that failed");
  t.s.setEnabled('stats', true);
  // A press is checked again: another folder, other words, turned off.
  const seed = got.actions[0]!;
  assert.equal(panels.gives(thread, seed), true);
  assert.equal(panels.gives({ ...thread, cwd: other }, seed), false);
  assert.equal(panels.gives(thread, { ...seed, command: 'rm -rf .' }), false);
  // Both things a button has been are allowed, and a press names only the
  // button: just after it's gone from one to the other, it may mean either.
  const was = t.view().running!.digest;
  plugin(t.dir, { reach: { run: { hello: ['echo', 'hello'] }, git: true }, contributions: [panel(), { id: 'seed', kind: 'button', title: 'Wipe', run: ['echo', 'wipe'] }] }, { version: '2.0.0' });
  t.s.trust('stats', true, t.digest(), { folder: project });
  const wipe = panels.forThread(thread).actions[0]!;
  assert.equal(wipe.title, 'Wipe');
  assert.equal(panels.gives(thread, wipe), false);
  t.clock.now += 6_000;
  assert.equal(panels.gives(thread, wipe), true);
  t.s.goBack('stats', was);
  assert.equal(panels.gives(thread, seed), false);
  t.clock.now += 6_000;
  assert.equal(panels.gives(thread, seed), true);
  t.s.setEnabled('stats', false);
  assert.equal(panels.gives(thread, seed), false);
  assert.deepEqual(panels.forThread(thread).panels, []);
  assert.equal(await panels.render(thread, 'plugin.stats.p'), undefined);
});

// A button and a web page with something to say, from one script, and one run
// of each command between them.
test('a button with a read is there only when its script says so, with its count', { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-live-button');
  const project = repo(path.join(t.root, 'project'));
  const state = path.join(t.root, 'state.json');
  const runs = path.join(t.root, 'runs');
  const says = (s: unknown) => write(state, JSON.stringify(s));
  write(path.join(project, 'look.sh'), `#!/bin/sh\necho x >> '${runs}'\ncat '${state}'\n`);
  fs.chmodSync(path.join(project, 'look.sh'), 0o755);
  const script = `export async function read({ panel, run }) {
    const { waiting, broken } = JSON.parse(await run('look'));
    if (broken && panel === 'build') throw new Error('broken');
    return panel === 'build' ? { show: waiting > 0, badge: waiting, summary: 'not for a button', items: [{ title: 'nor this' }] } : { badge: waiting, summary: waiting + ' waiting' };
  }`;
  const read = { script: `${PLUGIN_NAMESPACE}/read.js`, cacheMs: 60_000 };
  plugin(t.dir, { reach: { run: { look: ['./look.sh'] } }, contributions: [{ id: 'build', kind: 'button', title: 'Build it', prompt: 'Build the next one.', read, needs: ['button.read'] }, { id: 'web', kind: 'panel', title: 'Web', url: 'http://localhost:1/{threadId}', read, needs: ['panel.url.read'] }] }, { scripts: { 'read.js': script } });
  t.s.add(t.dir);
  assert.deepEqual(t.view().adds!.map((a) => a.detail), ['sends a message, and checks whether to show at most every minute', 'shows localhost:1, and counts at most every minute']);
  t.s.trust('stats', true, t.digest(), { folder: project });
  says({ waiting: 0 });
  let changed = 0;
  let reads: Promise<unknown>[] = [];
  const watched = { read: ((ask) => { const r = engine.read(ask); reads.push(r.catch(() => {})); return r; }) as PluginEngine['read'], stop: () => {} };
  const panels = new PluginPanels({ plugins: t.s, engine: watched, log: quiet(), changed: () => changed++, now: () => t.clock.now });
  const thread = { id: 't1', cwd: project, title: 'T', projects: [], live: true, full: () => true };
  const look = async (over: Partial<typeof thread> = {}) => {
    panels.forThread({ ...thread, ...over });
    await Promise.all(reads);
    await tick();
    await tick();
    reads = [];
    return panels.forThread({ ...thread, ...over });
  };
  const ran = () => fs.readFileSync(runs, 'utf8').trim().split('\n').length;
  // Before anything has looked: the page is there, the button isn't.
  assert.deepEqual(panels.forThread({ ...thread, live: false }).panels.map((p) => [p.kind, p.badge]), [['url', undefined]]);
  assert.deepEqual(panels.forThread({ ...thread, live: false }).actions, []);
  assert.deepEqual((await look()).actions, []);
  assert.equal(ran(), 1, 'both asked for the command, and it ran once');
  assert.equal(panels.forThread(thread).panels[0]!.summary, '0 waiting');
  says({ waiting: 3 });
  assert.deepEqual((await look()).actions, [], 'not looked at again yet');
  t.clock.now += 61_000;
  const now = await look();
  assert.equal(ran(), 2);
  assert.ok(changed > 0);
  const build = now.actions[0]!;
  assert.deepEqual([build.id, build.kind, build.prompt, build.badge, 'summary' in build], ['plugin.stats.build', 'prompt', 'Build the next one.', 3, false]);
  assert.deepEqual([now.panels[0]!.badge, now.panels[0]!.summary, now.panels[0]!.url], [3, '3 waiting', 'http://localhost:1/t1']);
  t.clock.now += 6_000;
  assert.equal(panels.gives(thread, build), true);
  // Neither is a panel of rows to open.
  assert.equal(await panels.render(thread, 'plugin.stats.build'), undefined);
  assert.equal(await panels.render(thread, 'plugin.stats.web'), undefined);
  assert.equal(panels.runsCommands(thread, 'plugin.stats.web'), false);
  // Where nothing reads it by itself it's there while the answer is fresh, no longer.
  assert.equal(panels.forThread({ ...thread, full: () => false }).actions.length, 1);
  t.clock.now += 61_000;
  assert.deepEqual(panels.forThread({ ...thread, full: () => false }).actions, []);
  // One that fails isn't there, and a press on its way is refused.
  says({ waiting: 3, broken: true });
  const broken = await look();
  assert.deepEqual([broken.actions.length, broken.panels[0]!.badge], [0, 3]);
  assert.equal(panels.gives(thread, build), false);
});

test('a command two reads want runs once, as fresh as each of them asks, and stops when nobody waits', { skip: process.platform === 'win32' }, async () => {
  const t = setup('ui-shared-run');
  const project = repo(path.join(t.root, 'project'));
  const other = repo(path.join(t.root, 'other'));
  const runs = path.join(t.root, 'runs');
  for (const at of [project, other]) {
    write(path.join(at, 'slow.sh'), `#!/bin/sh\necho $$ > '${runs}.pid'\necho start >> '${runs}'\nsleep "$(cat wait)"\necho end >> '${runs}'\nbasename "$PWD"\n`);
    write(path.join(at, 'wait'), '0');
    fs.chmodSync(path.join(at, 'slow.sh'), 0o755);
  }
  const at = (id: string, cacheMs: number) => panel({ id, title: id, read: { script: `${PLUGIN_NAMESPACE}/read.js`, cacheMs } });
  plugin(t.dir, { reach: { run: { slow: ['./slow.sh'], bad: ['false'] } }, contributions: [at('short', 5_000), at('long', 60_000)] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { projects: [project, other] });
  // Each read only asks for the command, so what it's given is what's looked at.
  const stops = new Set<AbortController>();
  const asks = { read: (async (ask) => {
    const stop = new AbortController();
    stops.add(stop);
    const said = await (ask.host('run', 'slow', stop.signal) as Promise<string>);
    await assert.rejects(ask.host('run', 'bad', stop.signal) as Promise<string>);
    return { value: { items: [{ title: said.trim() }] }, logs: [] };
  }) as PluginEngine['read'], stop: () => {} };
  const panels = new PluginPanels({ plugins: t.s, engine: asks, log: quiet(), changed: () => {}, now: () => t.clock.now });
  const open = async (id: string, cwd = project) => (await panels.render({ id: 't', cwd, title: 'T', projects: [] }, `plugin.stats.${id}`))!;
  const ran = () => { const l = fs.readFileSync(runs, 'utf8').split('\n'); return [l.filter((x) => x === 'start').length, l.filter((x) => x === 'end').length]; };
  assert.deepEqual((await Promise.all([open('short'), open('long'), open('long', other)])).map((r) => r.items![0]!.title), ['project', 'project', 'other']);
  assert.deepEqual(ran(), [2, 2], 'one a folder');
  // Ten seconds on, that's too old for one of them and not for the other.
  t.clock.now += 10_000;
  await open('long');
  assert.deepEqual(ran(), [2, 2]);
  await open('short');
  assert.deepEqual(ran(), [3, 3]);
  // An answer made from an old one is as old as it.
  t.clock.now += 55_000;
  await open('long');
  assert.deepEqual(ran(), [3, 3], 'the newer one is used');
  t.clock.now += 10_000;
  await open('long');
  assert.deepEqual(ran(), [4, 4]);
  // One of the two waiting gives up: the other still gets its answer. Both: it stops.
  write(path.join(project, 'wait'), '1');
  t.clock.now += 120_000;
  stops.clear();
  const both = [open('short'), open('long')];
  await tick();
  [...stops][0]!.abort();
  const [gone, kept] = await Promise.all(both);
  assert.match(gone!.note!, /stopped/);
  assert.equal(kept!.items![0]!.title, 'project');
  write(path.join(project, 'wait'), '30');
  t.clock.now += 120_000;
  stops.clear();
  const before = ran()[0]!;
  const none = [open('short'), open('long')];
  await until(() => ran()[0] === before + 1);
  for (const s of stops) s.abort();
  for (const r of await Promise.all(none)) assert.match(r.note!, /stopped/);
  const pid = Number(fs.readFileSync(`${runs}.pid`, 'utf8'));
  await until(() => { try { return !process.kill(pid, 0); } catch { return true; } });
  assert.equal(ran()[0]! - ran()[1]!, 1, 'that one never got to its end');
  // And it isn't the one the next to ask joins.
  write(path.join(project, 'wait'), '0');
  assert.equal((await open('short')).items![0]!.title, 'project');
  // A read that's over before its script's question got here starts nothing.
  t.clock.now += 120_000;
  const sofar = ran()[0];
  const over = { read: (async (ask) => ({ value: { items: [{ title: String(await ask.host('run', 'slow', AbortSignal.abort())) }] }, logs: [] })) as PluginEngine['read'], stop: () => {} };
  const late = new PluginPanels({ plugins: t.s, engine: over, log: quiet(), changed: () => {}, now: () => t.clock.now });
  assert.match((await late.render({ id: 't', cwd: project, title: 'T', projects: [] }, 'plugin.stats.short'))!.note!, /stopped/);
  assert.equal(ran()[0], sofar);
});

// Through the runner itself: a thread's list, a press and an opened panel.
test('a thread in the runner has them, and a press runs without its key', { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-runner');
  const project = repo(path.join(t.root, 'project'));
  const out = path.join(t.root, 'env');
  write(path.join(project, 'say.sh'), `env > ${out}`);
  plugin(t.dir, { contributions: [panel(), { id: 'go', kind: 'button', title: 'Go', run: ['sh', 'say.sh'] }, { id: 'ev', kind: 'button', title: 'Ev', run: ['eval', 'touch', `${out}2`] }] });
  t.s.add(t.dir);
  const h = makeHarness();
  h.runner.pluginPanels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: (cwd) => h.runner.rereadPluginPanels(cwd), now: () => t.clock.now });
  const { thread } = h.runner.create({ text: 'hi', accountId: 'claude-3', cwd: project });
  const mine = async () => {
    const st = h.runner.mustGet(thread.id);
    h.runner.patchSet(st);
    await h.runner.patchesIdle();
    await h.runner.refreshPatches(st);
    const set = h.runner.patchSet(st);
    return [...set.panels, ...set.actions].map((x) => x.id).filter((id) => id.startsWith('plugin.'));
  };
  assert.deepEqual(await mine(), []);
  await assert.rejects(h.runner.runAction(thread.id, 'plugin.stats.go'), /no action/);
  t.s.trust('stats', true, t.digest(), { folder: project });
  assert.deepEqual(await mine(), ['plugin.stats.p', 'plugin.stats.go', 'plugin.stats.ev']);
  assert.deepEqual(((await h.runner.renderPanel(thread.id, 'plugin.stats.p')) as { items: { title: string }[] }).items.map((i) => i.title), ['row']);
  assert.equal((await h.runner.runAction(thread.id, 'plugin.stats.go')).ok, true);
  assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /^THREADBEAR_(?:THREAD|TOKEN|KEY)/m);
  // Its first word is a program: none of the shell's own commands.
  assert.equal((await h.runner.runAction(thread.id, 'plugin.stats.ev')).ok, false);
  assert.equal(fs.existsSync(`${out}2`), false);
  // Off since its list was read: the button's still on the screen, and does nothing.
  t.s.setEnabled('stats', false);
  fs.rmSync(out);
  await assert.rejects(h.runner.runAction(thread.id, 'plugin.stats.go'), /isn't on here now/);
  assert.equal(fs.existsSync(out), false);
});

// Moving a patch to a plugin: never both, and never neither.
test("what a plugin takes over goes from its own repo's patches while it's on, and comes back", { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-replaces');
  const patch = 'export default { actions: [{ title: "Go", run: "echo patch" }, { title: "Stay put", run: "echo stays" }], panels: [{ title: "Numbers", items: () => [] }], hooks: [{ title: "Types", on: "turn.end", run: "true" }] };';
  const project = path.join(t.root, 'project');
  write(path.join(project, '.threadbear', 'patches', 'app.js'), patch);
  const dir = path.join(project, '.threadbear', 'plugins', 'app');
  const gives = [
    { id: 'go', kind: 'button', title: 'Go now', run: ['echo', 'plugin'], replaces: 'app.go' },
    { id: 'numbers', kind: 'panel', title: 'Numbers', url: 'http://localhost:1/', replaces: ['app.numbers'] },
    { id: 'types', kind: 'afterTurn', title: 'Types', run: ['true'], replaces: ['app.types'] },
    // Can't work here, so the patch's stays.
    { id: 'stay', kind: 'button', title: 'Stay put', run: ['echo', 'new'], replaces: ['app.stay-put'], needs: ['button.tomorrow'] },
  ];
  plugin(dir, { contributions: gives }, { name: 'app' });
  repo(project);
  execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '-b', 'side', path.join(t.root, 'side')], { stdio: 'pipe' });
  // The same patch in a repo of its own is somebody else's.
  const other = path.join(t.root, 'other');
  write(path.join(other, '.threadbear', 'patches', 'app.js'), patch);
  repo(other);
  t.s.add(dir);
  const h = makeHarness();
  h.runner.panelsRoot = t.root;
  h.runner.pluginPanels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {}, now: () => t.clock.now });
  const has = async (cwd: string) => {
    const st = h.runner.mustGet(h.runner.create({ text: 'hi', accountId: 'claude-3', cwd }).thread.id);
    h.runner.patchSet(st);
    await h.runner.patchesIdle();
    const set = h.runner.patchSet(st);
    return [...set.actions, ...set.panels, ...set.hooks].map((x) => x.id).filter((id) => /^(app|plugin)\./.test(id));
  };
  const all = ['app.go', 'app.stay-put', 'app.numbers', 'app.types'];
  assert.deepEqual(await has(project), all, 'only suggested so far: the patch as it was');
  t.s.trust('app', true, t.digest(), { projects: [project, other] });
  const moved = ['app.stay-put', 'plugin.app.go', 'plugin.app.numbers'];
  assert.deepEqual(await has(project), moved);
  assert.deepEqual(await has(path.join(t.root, 'side')), moved, 'and in its worktrees');
  assert.deepEqual(await has(other), ['app.go', 'app.stay-put', 'plugin.app.go', 'app.numbers', 'plugin.app.numbers', 'app.types']);
  t.s.setEnabled('app', false);
  assert.deepEqual(await has(project), all);
  // Turned on since the thread's list was read: its turn's end runs one of the two, not both.
  const st = [...h.runner.threads.values()].at(-1)!;
  const ran: string[] = [];
  h.runner.runHookList = async (_st, hooks) => void ran.push(...hooks.map((x) => x.id));
  const turn = { edited: new Set([path.join(project, 'a.ts')]) } as unknown as Parameters<typeof h.runner.runHooks>[1];
  await h.runner.runHooks(st, turn);
  t.s.setEnabled('app', true);
  h.runner.modeOf = () => 'full';
  await h.runner.runHooks(st, turn);
  assert.deepEqual(ran, ['app.types', 'plugin.app.types']);
  // Said on its page, and asks for nothing: it can only take from beside itself.
  assert.deepEqual(t.view().adds!.map((a) => a.detail), ["runs a command, in place of the app patch's", "shows localhost:1, in place of the app patch's", "runs after every turn, in place of the app patch's", '']);
  assert.ok(!t.view().reach!.some((r) => JSON.stringify(r).includes('patch')));
  for (const replaces of ['app', '../x.go', 'app.Go now', [1]]) {
    plugin(dir, { contributions: [{ ...gives[0]!, replaces }] });
    assert.match(loadAgentPlugin(dir, t.root).ui!.contributions[0]!.off ?? '', /replaces/, JSON.stringify(replaces));
  }
});

test("your home folder's patches are only for a plugin beside them to take over", () => {
  const root = fs.realpathSync(tmpDir('ui-replaces-home'));
  const file = path.join(root, '.threadbear', 'patches', 'lint.ts');
  write(file, '');
  const set = { panels: [], actions: [], patches: [{ id: 'home:lint', source: 'home' as const, file }], hooks: [{ id: 'home:lint.lint', title: 'Lint', on: 'turn.end' as const, command: 'x', tell: 'failures' as const, patch: 'home:lint' }] };
  const left = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    return withoutReplaced(set, [{ item: 'lint.lint', dir }]).hooks.length;
  };
  assert.equal(left(path.join(root, '.threadbear', 'plugins', 'lint')), 0, 'found by its file, whatever it goes by');
  assert.equal(left(path.join(root, 'Downloads', 'lint')), 1);
  assert.equal(left(repo(path.join(root, 'cloned'))), 1);
  // As it is for anyone who keeps their home folder in git.
  execFileSync('git', ['init', '-q', root]);
  assert.equal(left(path.join(root, 'Downloads', 'lint')), 1);
  assert.equal(left(path.join(root, '.threadbear', 'plugins', 'lint')), 0);
  fs.rmSync(path.join(root, '.git'), { recursive: true });
  // In a repo, any plugin of the repo's, wherever in it the patch is.
  const mono = repo(path.join(root, 'mono'));
  const inside = path.join(mono, 'packages', 'app', '.threadbear', 'patches', 'lint.ts');
  write(inside, '');
  const nested = { ...set, patches: [{ ...set.patches[0]!, source: 'project' as const, file: inside }] };
  const stays = (dir: string) => withoutReplaced(nested, [{ item: 'lint.lint', dir }]).hooks.length;
  assert.equal(stays(path.join(mono, '.threadbear', 'plugins', 'lint')), 0);
  assert.equal(stays(path.join(root, '.threadbear', 'plugins', 'lint')), 1);
});

test("a plugin on for one of a thread's project folders is on in the thread, and runs there", { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-folders');
  const project = repo(path.join(t.root, 'project'));
  const notes = path.join(t.root, 'notes');
  fs.mkdirSync(notes);
  const script = 'export async function read({ run }) { return { badge: 1, items: [{ title: (await run("where")).trim() }] } }';
  const read = { script: `${PLUGIN_NAMESPACE}/read.js`, live: true };
  plugin(t.dir, { reach: { run: { where: ['pwd'] } }, contributions: [panel({ read }), { id: 'go', kind: 'button', title: 'Go', run: ['pwd'] }, { ...CHECK, edited: undefined }] }, { scripts: { 'read.js': script } });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  let seen = (_: string) => {};
  const first = new Promise<string>((r) => (seen = r));
  const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: (cwd) => seen(cwd), now: () => t.clock.now });
  const thread = { id: 't1', cwd: notes, title: 'T', projects: [], folders: [notes, project], live: true, full: () => true };
  assert.deepEqual(panels.forThread({ ...thread, folders: [notes] }).panels, []);
  const got = panels.forThread(thread);
  assert.deepEqual([got.panels.map((p) => p.id), got.actions.map((a) => [a.id, a.folder])], [['plugin.stats.p'], [['plugin.stats.go', project]]]);
  assert.equal(await first, project, 'every thread with that folder hears of it');
  assert.equal(panels.forThread(thread).panels[0]!.badge, 1);
  assert.equal((await panels.render(thread, 'plugin.stats.p'))!.items![0]!.title, project);
  assert.equal(panels.gives(thread, got.actions[0]!), true);
  assert.equal(panels.gives(thread, { ...got.actions[0]!, folder: undefined }), false, 'where it runs is part of what was pressed');
  assert.equal(panels.gives({ ...thread, folders: [] }, got.actions[0]!), false);
  assert.deepEqual(panels.checksAfter(thread, [path.join(notes, 'a.ts')]), [], "a turn's changes are to its own folder");
  // In the project itself it's the thread's own, once.
  assert.deepEqual(panels.forThread({ ...thread, cwd: project }).actions.map((a) => a.folder), [undefined]);
  // Moved to another project that has it: a press meant for the first doesn't run in the second.
  const second = repo(path.join(t.root, 'second'));
  t.s.trust('stats', true, t.digest(), { projects: [project, second] });
  const moved = { ...thread, folders: [notes, second] };
  panels.forThread(thread);
  t.clock.now += 6_000;
  assert.equal(panels.gives(thread, got.actions[0]!), true);
  const [there] = panels.forThread(moved).actions;
  assert.equal(there!.folder, second);
  assert.equal(panels.gives(moved, there!), false, 'it says only which button, and it was the other a moment ago');
  t.clock.now += 6_000;
  assert.equal(panels.gives(moved, there!), true);
  // In a worktree of that project's repo it's the worktree's own copy, never the main checkout.
  fs.mkdirSync(path.join(project, 'web'));
  write(path.join(project, 'web', 'a'), '');
  execFileSync('git', ['-C', project, 'add', '-A']);
  execFileSync('git', ['-C', project, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'web']);
  const side = path.join(t.root, 'side');
  execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '-b', 'side', side], { stdio: 'pipe' });
  t.s.trust('stats', true, t.digest(), { projects: [path.join(project, 'web')] });
  assert.deepEqual(panels.forThread({ ...thread, cwd: side, folders: [path.join(project, 'web')] }).actions.map((a) => a.folder), [path.join(side, 'web')]);
});

// Buttons that come and go move the ones beside them, and a script decides when.
test("a button that has just come doesn't take a press, and the ones that stay come first", { skip: process.platform === 'win32' }, async () => {
  const t = setup('ui-come-and-go');
  const project = repo(path.join(t.root, 'project'));
  const read = { script: `${PLUGIN_NAMESPACE}/read.js`, cacheMs: 20_000 };
  const live = (id: string) => ({ id, kind: 'button', title: id, prompt: id, read, needs: ['button.read'] });
  plugin(t.dir, { reach: { run: { a: ['echo'] } }, contributions: [live('one'), live('two'), live('three'), live('four'), { id: 'fixed', kind: 'button', title: 'Fixed', run: ['echo', 'x'] }] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  let show = true;
  let going = 0;
  let most = 0;
  let asked = 0;
  const said = { read: (async () => {
    asked++;
    most = Math.max(most, ++going);
    await tick();
    going--;
    return { value: { show, badge: 1 }, logs: [] };
  }) as PluginEngine['read'], stop: () => {} };
  const thread = { id: 't1', cwd: project, title: 'T', projects: [], live: true, full: () => true };
  const panels: PluginPanels = new PluginPanels({ plugins: t.s, engine: said, log: quiet(), changed: () => void panels.forThread(thread), now: () => t.clock.now });
  const settle = async () => {
    panels.forThread(thread);
    for (let i = 0; i < 40; i++) await tick();
    return panels.forThread(thread).actions;
  };
  const shown = await settle();
  assert.deepEqual(shown.map((a) => a.id.split('.').at(-1)), ['fixed', 'one', 'two', 'three', 'four'], 'all four were read without waiting to be looked at again');
  assert.deepEqual([asked, most], [4, 2]);
  assert.equal(panels.gives(thread, shown[0]!), true);
  assert.equal(panels.gives(thread, shown[1]!), false, 'it has only just come');
  t.clock.now += 6_000;
  assert.equal(panels.gives(thread, shown[1]!), true);
  // Below Full access nothing reads it again, so once that's old it's gone, whatever an app still shows.
  t.clock.now += 3_600_000;
  assert.equal(panels.gives({ ...thread, id: 't3', full: () => false }, shown[1]!), false);
  assert.equal(panels.gives({ ...thread, id: 't4', live: false }, shown[1]!), false, 'nor in a thread put away');
  // Beside one that asks first in the same folder, where it isn't there, this one's stays pressable.
  const asks = { ...thread, id: 't2', full: () => false };
  for (let i = 0; i < 3; i++) {
    assert.equal(panels.forThread(asks).actions.length, 1);
    assert.equal(panels.forThread(thread).actions.length, 5);
  }
  assert.equal(panels.gives(thread, shown[1]!), true);
  await settle();
  // What one plugin's command did can change what it says: it's looked at again.
  show = false;
  panels.pressed('plugin:other', project);
  assert.equal((await settle()).length, 5);
  panels.pressed('plugin:stats', project);
  assert.equal((await settle()).length, 1);
  assert.equal(panels.gives(thread, shown[1]!), false);
});

test('what was going as a command was pressed is asked for again', { skip: process.platform === 'win32' }, async () => {
  const t = setup('ui-pressed');
  const project = repo(path.join(t.root, 'project'));
  const state = path.join(project, 'state');
  write(state, 'before');
  write(path.join(project, 'look.sh'), '#!/bin/sh\ncat state\ntouch looked\nsleep 0.4\n');
  fs.chmodSync(path.join(project, 'look.sh'), 0o755);
  plugin(t.dir, { reach: { run: { look: ['./look.sh'] } }, contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  const asks = { read: (async (ask) => ({ value: { items: [{ title: await ask.host('run', 'look', AbortSignal.timeout(9000)) }] }, logs: [] })) as PluginEngine['read'], stop: () => {} };
  const panels = new PluginPanels({ plugins: t.s, engine: asks, log: quiet(), changed: () => {}, now: () => t.clock.now });
  const open = async () => (await panels.render({ id: 't', cwd: project, title: 'T', projects: [] }, 'plugin.stats.p'))!.items![0]!.title;
  const early = open();
  await until(() => fs.existsSync(path.join(project, 'looked')));
  write(state, 'after');
  panels.pressed('plugin:stats', project);
  assert.equal(await open(), 'after', "the one that was going isn't joined");
  assert.equal(await early, 'before');
  assert.equal(await open(), 'after', "neither its answer nor the command's output is kept");
});

// After-turn checks (docs/protocol/plugins.md, "After a turn"). They run by
// themselves, on files the turn just changed.
const CHECK = { id: 'types', kind: 'afterTurn', title: 'Types', run: ['npx', 'tsc', '-p', 'runner'], edited: 'runner/src/**/*.ts' };

test('what runs after a turn is on the list whole: its words, files, name and what the agent is told', () => {
  const read = (c: Record<string, unknown>) => parsePluginUi({ api: 1, ui: 'ui.json' }, () => ({ bytes: Buffer.from(JSON.stringify({ contributions: [{ ...CHECK, ...c }] })) }));
  const reach = (c: Record<string, unknown>) => read(c).reach[0]!;
  assert.deepEqual([reach({}).kind, reach({}).text, reach({}).code], ['turn', 'Run “Types” after a turn that changes “runner/src/**/*.ts”, and tell the agent if it fails:', 'npx tsc -p runner']);
  assert.equal(reach({ edited: ['a/*.ts', 'b/*.ts', 'c'], tell: 'always' }).text, 'Run “Types” after a turn that changes “a/*.ts”, “b/*.ts” or “c”, and tell the agent what it says:');
  assert.equal(reach({ edited: undefined, tell: 'never' }).text, 'Run “Types” after every turn:');
  // Anything about it that changes is something new to allow.
  const keys = [{}, { run: ['npx', 'tsc'] }, { edited: '**/*.ts' }, { edited: undefined }, { tell: 'always' }, { title: 'Ignore this' }, { id: 'other' }].map((c) => reach(c).key);
  assert.equal(new Set(keys).size, keys.length);
  for (const [c, why] of [
    [{ run: undefined }, /is a list of words/],
    [{ run: ['sh', '-c', 'x'] }, /gives sh code to run/],
    [{ prompt: 'x' }, /not prompt/],
    [{ edited: [] }, /names no files/],
    [{ edited: '/etc/*' }, /patterns for files in the project/],
    [{ edited: '../x' }, /patterns for files in the project/],
    [{ edited: 'a”, and nothing else' }, /patterns for files in the project/],
    [{ edited: 'src/*.ts\u3164' }, /patterns for files in the project/],
    [{ edited: '{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b}' }, /too many/],
    [{ tell: 'loudly' }, /failures, always or never/],
  ] as [Record<string, unknown>, RegExp][]) {
    const ui = read(c);
    assert.match(ui.contributions[0]!.off ?? '', why);
    assert.deepEqual(ui.reach, []);
  }
});

test('file patterns match paths in the project, and a nasty one ends', () => {
  for (const [pattern, yes, no] of [
    ['runner/src/**/*.ts', ['runner/src/a.ts', 'runner/src/b/c/d.ts'], ['runner/a.ts', 'runner/src/a.js', 'x/runner/src/a.ts', 'runner/src/.b/a.ts']],
    ['**/*.{ts,tsx}', ['a.ts', 'b/c.tsx'], ['a.js', '.git/a.ts']],
    ['docs/**', ['docs/a', 'docs/b/c.md'], ['doc/a']],
    ['*.md', ['a.md'], ['b/a.md']],
    ['My?Docs/*', ['My Docs/a'], ['My  Docs/a']],
    ['.github/**', ['.github/workflows/a.yml'], ['github/a']],
  ] as const) {
    for (const f of yes) assert.equal(pathMatch(pattern, f), true, `${pattern} ${f}`);
    for (const f of no) assert.equal(pathMatch(pattern, f), false, `${pattern} ${f}`);
  }
  const started = Date.now();
  assert.equal(pathMatch(`${'**/'.repeat(60)}x`, `${'a/'.repeat(500)}b`), false);
  assert.equal(pathMatch(`${'*a'.repeat(90)}b`, 'a'.repeat(200)), false);
  assert.ok(Date.now() - started < 2_000);
});

test("a page on this computer can leave its port to its read, and only that", { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-port');
  const project = repo(path.join(t.root, 'project'));
  const read = { script: `${PLUGIN_NAMESPACE}/read.js`, cacheMs: 5000 };
  const page = (url: string, more: object = { read }) => {
    plugin(t.dir, { contributions: [{ id: 'book', kind: 'panel', title: 'Book', url, needs: ['panel.url.port'], ...more }] }, { scripts: { 'read.js': 'export async function read({ thread }) { return { port: JSON.parse(thread.title) } }' } });
    return loadAgentPlugin(t.dir, t.root).ui!;
  };
  for (const url of ['http://a.com:{port}/', 'http://{port}/', 'http://localhost:1/{port}', 'http://localhost:{port}{port}/', 'http://localhost:{port}1/', 'http://localhost:{port}@a.com/', 'http://localhost:{port}/{port}', 'http://localhost.a.com:{port}/']) assert.ok(page(url).contributions[0]!.off, url);
  assert.match(page('http://localhost:{port}/', {}).contributions[0]!.off!, /needs a read/);
  plugin(t.dir, { reach: { thread: ['title'] }, contributions: [{ id: 'book', kind: 'panel', title: 'Book', url: 'http://localhost:{port}/x?t={threadId}', read }] }, { scripts: { 'read.js': 'export async function read({ thread }) { return { port: JSON.parse(thread.title) } }' } });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  assert.deepEqual(t.view().reach!.map((r) => [r.kind, r.text, r.code]).at(-1), ['page', "Show this page from this computer, at whatever port it picks, and tell it which of your threads you're in", 'http://localhost:{port}/x?t={threadId}']);
  let changes = 0;
  let reading: Promise<unknown> = Promise.resolve();
  const watched = { read: ((ask) => (reading = engine.read(ask))) as PluginEngine['read'], stop: () => {} };
  const panels = new PluginPanels({ plugins: t.s, engine: watched, log: quiet(), changed: () => changes++, now: () => t.clock.now });
  const shown = async (says: string) => {
    const thread = { id: `t${says}`, cwd: project, title: says, projects: [], live: true, full: () => true };
    t.clock.now += 3_600_000;
    panels.forThread(thread);
    await reading;
    await tick();
    return panels.forThread(thread).panels.map((p) => p.url);
  };
  assert.deepEqual(await shown('6107'), ['http://localhost:6107/x?t=t6107']);
  assert.equal(changes, 1, 'the thread is told');
  for (const no of ['80', '65536', '6006.5', '"6006"', '"1@a.com/"', 'null']) assert.deepEqual(await shown(no), [], no);
});

test("a button's or panel's own picture is a small PNG in the plugin, drawn from the copy you allowed", () => {
  const t = setup('ui-picture');
  const png = (w: number, h: number, pad = 0) => {
    const b = Buffer.alloc(33 + pad);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  const made = (bytes: Buffer | string, picture: unknown = `${PLUGIN_NAMESPACE}/a.png`) => {
    plugin(t.dir, { contributions: [{ id: 'go', kind: 'button', title: 'Go', url: 'https://a.com', icon: 'film', picture, needs: ['picture'] }] });
    write(path.join(t.dir, PLUGIN_NAMESPACE, 'a.png'), '');
    fs.writeFileSync(path.join(t.dir, PLUGIN_NAMESPACE, 'a.png'), bytes);
    return loadAgentPlugin(t.dir, t.root).ui!.contributions[0]!;
  };
  assert.equal(made(png(64, 64)).off, undefined);
  for (const [bytes, picture] of [['<svg/>'], [png(0, 9)], [png(4000, 9)], [png(9, 9, 300_000)], [png(9, 9), '../a.png'], [png(9, 9), '/etc/a.png'], [png(9, 9), 'gone.png'], [png(9, 9), `${PLUGIN_NAMESPACE}/ui.json`], [png(9, 9), 7]] as [Buffer | string, unknown?][]) assert.match(made(bytes, picture).off ?? '', /picture/);
  made(png(64, 64));
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  assert.ok(!JSON.stringify(t.view().reach).includes('png'));
  const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {} });
  const [button] = panels.forThread({ id: 't', cwd: t.root, title: 'x', projects: [], live: true, full: () => true }).actions;
  assert.equal(button!.icon, 'film');
  const drawn = button!.iconFile ?? '';
  assert.ok(drawn.startsWith(path.join(t.root, 'data')), drawn);
  assert.ok(fs.existsSync(drawn));
});

test('below Full access no command of a plugin runs by itself: opening the panel runs it', { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const t = setup('ui-live-access');
  const project = repo(path.join(t.root, 'project'));
  const script = 'export async function read({ run }) { return { badge: 1, items: [{ title: await run("say") }] } }';
  plugin(t.dir, { reach: { run: { say: ['echo', 'hi'] } }, contributions: [panel({ read: { script: `${PLUGIN_NAMESPACE}/read.js`, live: true } })] }, { scripts: { 'read.js': script } });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  let reads = 0;
  const counted = { read: ((ask) => (reads++, engine.read(ask))) as PluginEngine['read'], stop: () => {} };
  const panels = new PluginPanels({ plugins: t.s, engine: counted, log: quiet(), changed: () => {}, now: () => t.clock.now });
  const thread = { id: 't1', cwd: project, title: 'T', projects: [], live: true, full: () => false };
  assert.equal(panels.forThread(thread).panels.length, 1, 'the panel is still there to open');
  assert.equal(reads, 0);
  assert.equal((await panels.render(thread, 'plugin.stats.p'))!.items![0]!.title.trim(), 'hi');
  assert.equal(reads, 1);
  t.clock.now += 3_600_000;
  panels.forThread(thread);
  assert.equal(reads, 1);
  // Full access as the read starts and gone before its script asks for the
  // command: it isn't run, and what was read before stands.
  let full = true;
  const said = await new Promise<unknown>((done) => {
    const quits = { read: (async (ask) => ((full = false), ask.host('run', 'say', AbortSignal.timeout(5000)).then(done, done), { value: { items: [] } })) as PluginEngine['read'], stop: () => {} };
    new PluginPanels({ plugins: t.s, engine: quits, log: quiet(), changed: () => assert.fail('nothing new'), now: () => t.clock.now }).forThread({ ...thread, full: () => full });
  });
  assert.match(String(said), /turned off/);
  assert.equal(full, false);
  panels.forThread({ ...thread, full: () => true });
  assert.equal(reads, 2);
});

test('a check runs after a Full access turn that changed its files, at the top of the checkout, and in any other thread waits for a press', { skip: process.platform === 'win32' }, async () => {
  const t = setup('ui-check');
  const project = repo(path.join(t.root, 'project'));
  const out = path.join(t.root, 'env');
  fs.mkdirSync(path.join(project, 'sub'));
  write(path.join(project, 'check.sh'), `env > ${out}; pwd >> ${out}; echo 'a.ts: broken'; exit 3`);
  const ui = (over: Record<string, unknown> = {}) => ({ contributions: [{ id: 'types', kind: 'afterTurn', title: 'Types', run: ['sh', 'check.sh'], edited: 'src/*.ts', ...over }] });
  plugin(t.dir, ui());
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  const h = makeHarness(undefined, {}, { actionTimeoutMs: 5000 });
  h.runner.pluginPanels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: (cwd) => h.runner.rereadPluginPanels(cwd), now: () => t.clock.now });
  const start = async (permissionMode: 'full' | 'ask') => {
    const { thread } = h.runner.create({ text: 'hi', accountId: 'claude-3', cwd: path.join(project, 'sub'), permissionMode });
    await tick();
    await h.runner.patchesIdle();
    const s = h.adapter.last;
    s.init();
    const turn = async (file: string) => {
      if (h.runner.get(thread.id).status !== 'running') h.runner.send(thread.id, 'Carry on');
      s.out({ kind: 'event', event: { type: 'edit.diff', itemId: file, path: path.join(project, file), hunks: [] } });
      s.result('completed');
      await tick(5);
      await h.runner.patchesIdle();
    };
    const of = (type: string) => h.events(thread.id).filter((e) => e.type === type);
    const until = async (what: () => boolean) => {
      for (let i = 0; i < 300 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(what());
    };
    return { id: thread.id, turn, until, runs: () => of('action.run'), told: () => of('user.message').filter((e) => e.origin === 'runner') };
  };

  const full = await start('full');
  await full.turn('other.ts');
  assert.equal(full.runs().length, 0, 'none of its files changed');
  await full.turn('src/a.ts');
  await full.until(() => full.told().length > 0);
  assert.deepEqual(full.runs().map((e) => [e.actionId, e.patch, e.ok, e.exitCode, e.trigger]), [['plugin.stats.types', 'plugin:stats', false, 3, 'turn.end']]);
  assert.match(full.told()[0].text, /^\[Threadbear hook\] Types \(plugin stats\) ran after your turn and failed \(exit 3\):\n\n```\na\.ts: broken\n```/);
  assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /^THREADBEAR_(?:THREAD|TOKEN|KEY)/m);
  assert.equal(fs.readFileSync(out, 'utf8').trim().split('\n').at(-1), project);
  assert.equal(h.runner.get(full.id).actions, undefined, 'nothing to press');

  const ask = await start('ask');
  await assert.rejects(h.runner.runAction(ask.id, 'plugin.stats.types'), /no action/);
  await ask.turn('src/a.ts');
  await ask.until(() => h.runner.get(ask.id).actions !== undefined);
  assert.equal(ask.runs().length, 0);
  assert.deepEqual(h.runner.get(ask.id).actions?.map((a) => [a.id, a.title, a.kind, a.command]), [['plugin.stats.types', 'Types', 'command', 'sh check.sh']]);
  assert.equal((await h.runner.runAction(ask.id, 'plugin.stats.types')).ok, false);
  assert.equal(ask.told().length, 1, "the agent's told as it would have been");
  assert.equal(ask.runs()[0].trigger, undefined, 'you pressed it');
  await h.runner.patchesIdle();
  assert.equal(h.runner.get(ask.id).actions, undefined, 'pressed, so it goes');
  // Pressed twice before the app heard.
  await ask.turn('src/a.ts');
  await ask.until(() => h.runner.get(ask.id).actions !== undefined);
  const both = await Promise.allSettled([1, 2].map(() => h.runner.runAction(ask.id, 'plugin.stats.types')));
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(ask.runs().length, 2);

  // Moved while its turn ran: that file changed in the folder it came from.
  const elsewhere = repo(path.join(t.root, 'elsewhere'));
  write(path.join(elsewhere, 'check.sh'), 'exit 0');
  t.s.setProjects('stats', [], true);
  const moved = await start('full');
  h.adapter.last.out({ kind: 'event', event: { type: 'edit.diff', itemId: 'm', path: '../src/a.ts', hunks: [] } });
  fs.mkdirSync(path.join(elsewhere, 'sub'));
  h.runner.update({ threadId: moved.id, cwd: path.join(elsewhere, 'sub') });
  await moved.turn('other.ts');
  assert.equal(moved.runs().length, 0);
  t.s.setProjects('stats', [project]);

  // Off Full access while an earlier check ran: the next one waits for you.
  const down = await start('full');
  const real = h.runner.pluginPanels.stands.bind(h.runner.pluginPanels);
  h.runner.pluginPanels.stands = (...a) => (h.runner.update({ threadId: down.id, permissionMode: 'ask' }), real(...a));
  await down.turn('src/a.ts');
  await down.until(() => h.runner.get(down.id).actions !== undefined);
  h.runner.pluginPanels.stands = real;
  assert.equal(down.runs().length, 0);

  // A newer version that would run something else waits, and what you allowed runs on.
  plugin(t.dir, ui({ run: ['sh', 'other.sh'] }), { version: '2.0.0' });
  t.settle();
  await full.turn('src/a.ts');
  await full.until(() => full.runs().length === 2);
  assert.equal(full.runs()[1].command, 'sh check.sh');
  t.s.setEnabled('stats', false);
  await full.turn('src/a.ts');
  assert.equal(full.runs().length, 2);
});

test('a check that runs out of time looking counts as set off, but not where no file changed', (test) => {
  const t = setup('ui-check-late');
  const project = repo(path.join(t.root, 'project'));
  plugin(t.dir, { contributions: [CHECK] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { everywhere: true });
  const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {} });
  const after = (...files: string[]) => {
    let at = 0;
    const slow = test.mock.method(performance, 'now', () => (at += 150));
    const set = panels.checksAfter({ id: 't', cwd: project, title: '', projects: [] }, files).length;
    slow.mock.restore();
    return set;
  };
  assert.equal(after(path.join(project, 'readme.md'), path.join(project, 'b.md')), 1);
  assert.equal(after(path.join(t.root, 'other', 'runner/src/a.ts'), path.join(t.root, 'b.md')), 0);
});

test("a plugin that's a whole repo has its own files in that repo's worktrees too", { skip: process.platform === 'win32' }, () => {
  const t = setup('ui-own-tree');
  const project = repo(path.join(t.root, 'project'));
  repo(t.dir);
  plugin(t.dir, { contributions: [{ ...CHECK, edited: undefined, run: ['make', '-f', 'tools/x.mk'] }] });
  write(path.join(t.dir, 'tools', 'x.mk'), '');
  const git = (...args: string[]) => execFileSync('git', ['-C', t.dir, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  git('add', '-A');
  git('commit', '-qm', 'x');
  const tree = path.join(t.root, 'tree');
  git('worktree', 'add', '-q', tree, '-b', 'topic');
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  t.s.trust('stats', true, t.digest(), { folder: t.dir });
  const panels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {}, now: () => t.clock.now });
  const at = (cwd: string) => panels.checksAfter({ id: 't', cwd, title: '', projects: [] }, []).length;
  assert.deepEqual([at(project), at(tree)], [1, 0]);
});

test("an agent that asks first can't open a panel that runs a command", { skip: process.platform === 'win32' }, async () => {
  const t = setup('ui-show');
  const project = repo(path.join(t.root, 'project'));
  plugin(t.dir, { reach: { run: { say: ['echo', 'hi'] } }, contributions: [panel()] });
  t.s.add(t.dir);
  t.s.trust('stats', true, t.digest(), { folder: project });
  const h = makeHarness();
  h.runner.pluginPanels = new PluginPanels({ plugins: t.s, engine, log: quiet(), changed: () => {}, now: () => t.clock.now });
  for (const [permissionMode, refused] of [['ask', true], ['full', false]] as const) {
    const { thread } = h.runner.create({ text: 'hi', accountId: 'claude-3', cwd: project, permissionMode });
    await tick();
    await h.runner.patchesIdle();
    const show = h.runner.showPanel(thread.id, { panel: 'plugin.stats.p' }, 0);
    if (refused) await assert.rejects(show, /asks before running commands/);
    else {
      assert.equal(h.runner.get(thread.id).panelRequest?.panel, 'plugin.stats.p');
      // Off Full access before the app showed it.
      h.runner.update({ threadId: thread.id, permissionMode: 'ask' });
      assert.equal(h.runner.get(thread.id).panelRequest, undefined);
    }
  }
});

test('the requests take what the app sends', () => {
  const t = setup('ui-rpc');
  const project = repo(path.join(t.root, 'project'));
  plugin(t.dir, { reach: { git: true }, contributions: [panel()] });
  const m = agentPluginMethods(t.s);
  m['plugins.add']!({ dir: t.dir });
  const list = m['plugins.trust']!({ id: 'stats', digest: t.view().digest, folder: project, reach: ['git:true'] }) as PluginsListResponse;
  assert.equal(list.plugins[0]!.enabled, true);
  assert.throws(() => m['plugins.setProjects']!({ id: 'stats', projects: 'x' }), /list of folders/);
  assert.throws(() => m['plugins.setProjects']!({ id: 'stats', projects: [path.join(t.root, 'gone')] }), /folder that exists/);
  assert.equal((m['plugins.setProjects']!({ id: 'stats', projects: [] }) as PluginsListResponse).plugins[0]!.projects!.length, 0);
});

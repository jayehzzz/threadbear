import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { engineProblem } from '../../src/plugin-engine.ts';
import { pluginCommand, previewPage } from '../../src/plugin-cli.ts';
import { tmpDir } from '../helpers/tmp.ts';

// tb plugin new, check and preview (docs/writing-plugins.md).
async function run(args: string[], flags: Record<string, unknown> = {}): Promise<{ code: number; out: string; err: string }> {
  const { log, error } = console;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => void out.push(a.join(' '));
  console.error = (...a: unknown[]) => void err.push(a.join(' '));
  try {
    return { code: await pluginCommand(args, flags), out: out.join('\n'), err: err.join('\n') };
  } finally {
    Object.assign(console, { log, error });
  }
}
const ui = (dir: string) => path.join(dir, 'app.mikecann.threadbear', 'ui.json');

test('the example it starts from passes its own check and draws a page', { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const root = tmpDir();
  const dir = path.join(root, 'Build times');
  assert.equal((await run(['new', dir])).code, 0);
  const again = await run(['new', dir]);
  assert.equal(again.code, 1);
  assert.match(again.err, /already has files/);

  const check = JSON.parse((await run(['check', dir], { json: true })).out) as { name: string; access: string; adds: unknown[]; problems: string[] };
  assert.deepEqual([check.name, check.access, check.adds.length, check.problems], ['build-times', 'limited', 2, []]);

  const repo = path.join(root, 'repo');
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
  fs.mkdirSync(repo);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first <b>one</b>');
  const out = path.join(root, 'page.html');
  // Through tb itself, which reads the options before any of this does.
  const tb = path.join(import.meta.dirname, '../../src/cli.ts');
  const shown = execFileSync(process.execPath, [tb, 'plugin', 'preview', dir, '--in', repo, '--panel', 'recent', '--out', out], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, THREADBEAR_HOME: path.join(root, 'home') } });
  assert.match(shown, /first <b>one<\/b>/);
  const page = fs.readFileSync(out, 'utf8');
  assert.match(page, /first &#60;b&#62;one/);
  assert.doesNotMatch(page, /<b>one/);
});

test("check says what's wrong and runs none of it; preview stays in the plugin's reach", { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const root = tmpDir();
  const dir = path.join(root, 'p');
  await run(['new', dir]);
  const file = JSON.parse(fs.readFileSync(ui(dir), 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(ui(dir), JSON.stringify({ ...file, reach: { run: { mark: ['touch', path.join(root, 'ran')] } } }));
  assert.equal((await run(['check', dir])).code, 0);
  assert.ok(!fs.existsSync(path.join(root, 'ran')));
  const refused = await run(['preview', dir], { in: root });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /isn't in its reach/);

  fs.writeFileSync(ui(dir), JSON.stringify({ ...file, reach: { files: ['~'] } }));
  const bad = await run(['check', dir]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /files/);
});

test("a button's script is previewed too, and check says what an older Threadbear has to be told", { skip: process.platform === 'win32' || engineProblem() }, async () => {
  const root = tmpDir();
  const dir = path.join(root, 'p');
  await run(['new', dir]);
  const read = { script: 'app.mikecann.threadbear/read.js' };
  fs.writeFileSync(path.join(path.dirname(ui(dir)), 'page.json'), '{}');
  fs.writeFileSync(path.join(path.dirname(ui(dir)), 'read.js'), 'export async function read({ panel }) { return { show: panel === "release", badge: 2 }; }');
  const put = (contributions: unknown[]) => fs.writeFileSync(ui(dir), JSON.stringify({ contributions }));
  put([{ id: 'release', kind: 'button', title: 'Release it', prompt: 'x', read }, { id: 'web', kind: 'panel', title: 'Web', url: 'http://localhost:1/', read }]);
  const told = await run(['check', dir]);
  assert.equal(told.code, 1);
  assert.match(told.out, /Release it: list "button\.read"/);
  assert.match(told.out, /Web: list "panel\.url\.read"/);
  put([{ id: 'release', kind: 'button', title: 'Release it', prompt: 'x', read, needs: ['button.read'] }, { id: 'build', kind: 'button', title: 'Build it', prompt: 'x', read, needs: ['button.read'] }]);
  assert.equal((await run(['check', dir])).code, 0);
  assert.match((await run(['preview', dir], { in: root })).out, /^Release it \(2\): shows, read in/);
  assert.match((await run(['preview', dir], { in: root, panel: 'build' })).out, /^Build it \(2\): hidden just now/);
});

test('a preview page has nothing in it that runs', () => {
  const page = previewPage('<script>x</script>', { items: [{ title: '<img src=x onerror=1>', section: '"\'&' }] as never });
  assert.doesNotMatch(page, /<script|<img/);
  assert.match(page, /default-src 'none'/);
});

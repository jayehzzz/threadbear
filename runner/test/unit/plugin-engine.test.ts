// The process a plugin's scripts run in (src/plugin-engine.ts,
// docs/protocol/plugins.md "A read"): what a script can do, and mostly what
// a hostile one can't. Runs the real engine.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineArgs, engineProblem, PluginEngine, type EngineHost } from '../../src/plugin-engine.ts';
import { tmpDir } from '../helpers/tmp.ts';

// Longer than the real limits: a busy check host is slow, not hung.
// On Node 24 no script runs at all, which the test at the end checks.
const old = { skip: engineProblem() };
const engine = new PluginEngine({ readMs: 90_000, silentMs: 60_000 });
after(() => engine.stop());

const refuse: EngineHost = async (kind, arg) => {
  throw new Error(`not allowed: ${kind} ${arg}`);
};
const read = (script: string, ctx: Record<string, unknown> = {}, host: EngineHost = refuse) => engine.read({ owner: 'a@1', script, ctx, host });
const body = (code: string) => `export async function read(ctx) { ${code} }`;

test('a script gets its context, asks by name and answers with data', old, async () => {
  const asked: string[] = [];
  const host: EngineHost = async (kind, arg) => {
    asked.push(`${kind} ${arg}`);
    return kind === 'run' ? '{"users":3}' : [{ name: 'main' }];
  };
  const r = await read(body(`console.log('hi', { a: 1 }); const o = JSON.parse(await ctx.run('overview')); const g = await ctx.git('branch'); return { badge: o.users, items: [{ title: ctx.thread.title + g[0].name }] };`), { thread: { title: 'T ' } }, host);
  assert.deepEqual(r.value, { badge: 3, items: [{ title: 'T main' }] });
  assert.deepEqual(asked, ['run overview', 'git branch']);
  assert.deepEqual(r.logs, ['hi {"a":1}']);
});

test('a script has nothing of Node, the web or the engine around it', old, async () => {
  const r = await read(body(`
    const names = ['process','require','fetch','WebAssembly','Buffer','setTimeout','XMLHttpRequest','WebSocket','Worker','Deno','Bun','std','os','navigator','module','global','window','self','postMessage'];
    const found = names.filter((n) => typeof globalThis[n] !== 'undefined');
    const escape = [ctx.run.constructor('return typeof process')(), (function(){ return typeof this })(), Function('return typeof require')()];
    return { found, escape };`));
  assert.deepEqual(r.value, { found: [], escape: ['undefined', 'undefined', 'undefined'] });
  for (const spec of ['node:fs', 'fs', '/etc/hosts', './other.js', 'https://example.com/x.js']) {
    await assert.rejects(read(`import * as x from ${JSON.stringify(spec)}; ${body('return 1')}`), /could not load|not|error/i, spec);
    await assert.rejects(read(body(`await import(${JSON.stringify(spec)}); return 1`)), /could not load|not|error/i, spec);
  }
});

test('nothing carries over from one read to the next', old, async () => {
  await read(body(`globalThis.kept = 1; Object.prototype.kept = 1; Array.prototype.map = () => 'mine'; return 1`));
  const r = await read(body(`return [typeof globalThis.kept, typeof {}.kept, [1].map((x) => x + 1)]`));
  assert.deepEqual(r.value, ['undefined', 'undefined', [2]]);
});

test("a refusal reaches the script as an error it can catch, and it's told no more", old, async () => {
  const r = await read(body(`try { await ctx.run('rm'); } catch (e) { return e.message }`));
  assert.equal(r.value, 'not allowed: run rm');
  await assert.rejects(read(body(`await ctx.run('rm')`)), /not allowed: run rm/);
});

test('endless loops, recursion and waiting for nothing all end, and the next read works', old, async () => {
  await assert.rejects(read(body('for(;;);')), /over a second of computing/);
  await assert.rejects(read('for(;;); export const read = 1'), /over a second of computing/);
  await assert.rejects(read(body('const again = () => Promise.resolve().then(again); await again()')), /over a second of computing|out of memory/);
  await assert.rejects(read(body('const f = () => f() + 1; f()')), /stack|recursion|memory/i);
  await assert.rejects(read(body('await new Promise(() => {})')), /stopped without an answer/);
  // Cut up by asks, its computing still adds up.
  await assert.rejects(read(body(`for (let i = 0; i < 40; i++) { for (let j = 0; j < 3e6; j++); await ctx.git('x'); } return 1`), {}, async () => 1), /over a second of computing/);
  assert.equal((await read(body('return 1'))).value, 1);
});

test('filling memory fails the read, and leaves the process small', old, async () => {
  const fills = [
    'const a = []; for (;;) a.push(new Uint8Array(1 << 20).fill(7))',
    'const a = []; for (;;) a.push(new Array(1000).fill(1))',
    "let s = 'x'.repeat(1000); const a = []; for (let i = 0; ; i++) a.push(s + i)",
    'new ArrayBuffer(2 ** 31)',
    "'x'.repeat(2 ** 29)",
  ];
  for (const f of fills) await assert.rejects(read(body(f)), /memory|too long|invalid|range/i, f);
  // Again and again: each read's memory has to go with it.
  for (let i = 0; i < 25; i++) await assert.rejects(read(body(fills[0]!)));
  assert.equal((await read(body('return 1'))).value, 1);
  if (process.platform !== 'win32') {
    const kb = Number(spawnSync('ps', ['-o', 'rss=', '-p', String(engine.pids[0])], { encoding: 'utf8' }).stdout.trim());
    assert.ok(kb > 0 && kb < 700 * 1024, `the engine holds ${Math.round(kb / 1024)} MB`);
  }
});

test("an answer that isn't data, or is huge, fails", old, async () => {
  await assert.rejects(read(body(`return 'x'.repeat(2 << 20)`)), /over 1 MB/);
  await assert.rejects(read(body('const a = {}; a.a = a; return a')), /circular/i);
  // Nor an error it could hang or fill the process with.
  await assert.rejects(read(body('let o = {}; for (let i = 0; i < 40; i++) o = { a: o, b: o }; throw o')), /it failed/);
  const loud = await read(body(`console.log('x'.repeat(30e6)); try { await ctx.run('x'.repeat(30e6)); } catch (e) { return e.message }`));
  assert.deepEqual([loud.value, loud.logs], ["that isn't the name of anything", ['(too long to show)']]);
  await assert.rejects(read(body(`throw 'x'.repeat(30e6)`)), /it failed|memory/);
  await assert.rejects(read(body(`throw { get message() { for (;;); } }`)), /second of computing|it failed/);
  assert.equal((await read(body('return undefined'))).value, null);
  assert.equal((await read(body('return () => 1'))).value, null);
  await assert.rejects(read('export const notRead = 1'), /no read function/);
  await assert.rejects(read('export function read( {'), /SyntaxError/);
});

test('over 50 asks is refused', old, async () => {
  let n = 0;
  const r = await read(body(`let ok = 0; for (let i = 0; i < 80; i++) { try { await ctx.git('branch'); ok++ } catch {} } return ok`), {}, async () => ++n);
  assert.equal(r.value, 50);
  assert.equal(n, 50);
});

test('a read past its time is dropped, and what it had running is told to stop', old, async () => {
  const quick = new PluginEngine({ readMs: 3000 });
  let stopped = false;
  try {
    await assert.rejects(
      quick.read({ owner: 'a@1', script: body(`return await ctx.run('slow')`), ctx: {}, host: (_k, _a, signal) => new Promise(() => signal.addEventListener('abort', () => (stopped = true))) }),
      /took over/,
    );
    assert.equal(stopped, true);
    assert.equal((await quick.read({ owner: 'a@1', script: body('return 2'), ctx: {}, host: refuse })).value, 2);
  } finally {
    quick.stop();
  }
});

// A stand-in child that stops answering, as an engine bug could: the watch
// ends it, says whose read it was on, and the next read starts afresh.
test('an engine that stops answering is ended and started again', async () => {
  const dir = tmpDir('engine-hang');
  const child = path.join(dir, 'src', 'child.mjs');
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.writeFileSync(child, `process.stdin.on('data', (d) => { for (const l of String(d).split('\\n').filter(Boolean)) { const m = JSON.parse(l); if (m.t === 'ping') console.log('{"t":"pong"}'); if (m.script === 'hang') { console.log(JSON.stringify({ t: 'on', id: m.id })); setTimeout(() => { for (;;); }, 50); } } })`);
  const e = new PluginEngine({ child, silentMs: 1000 });
  try {
    const [hung, other] = await Promise.allSettled([e.read({ owner: 'a@1', script: 'hang', ctx: {}, host: refuse }), e.read({ owner: 'a@1', script: 'fine', ctx: {}, host: refuse })]);
    assert.match(String((hung as PromiseRejectedResult).reason), /stopped the engine from answering/);
    assert.match(String((other as PromiseRejectedResult).reason), /another of its panels/);
    assert.deepEqual(e.pids, []);
  } finally {
    e.stop();
  }
});

// The second wall, for a script that got out of the first: the process
// itself has no files, programs or network.
test('the process has no files, programs or network of its own', old, () => {
  const args = engineArgs().slice(0, -1);
  const tried = spawnSync(process.execPath, [...args, '--input-type=module', '-e', `
    import fs from 'node:fs'; import cp from 'node:child_process'; import { Worker } from 'node:worker_threads'; import net from 'node:net';
    const t = (n, f) => { try { f(); console.log(n, 'GOT OUT'); } catch (e) { console.log(n, e.code); } };
    t('read', () => fs.readFileSync(${JSON.stringify(path.join(import.meta.dirname, 'plugin-engine.test.ts'))}));
    t('package', () => fs.readdirSync(${JSON.stringify(path.dirname(path.dirname(fileURLToPath(import.meta.resolve('ws')))))}));
    t('home', () => fs.readdirSync(${JSON.stringify(process.env.HOME ?? '/')}));
    t('write', () => fs.writeFileSync(${JSON.stringify(path.join(import.meta.dirname, 'x'))}, 'x'));
    t('spawn', () => cp.spawnSync('ls'));
    t('worker', () => new Worker('1', { eval: true }));
    console.log('env', Object.keys(process.env).filter((k) => !k.startsWith('__')).length);
    await new Promise((r) => { const s = net.connect(9, '127.0.0.1'); s.on('error', (e) => { console.log('net', e.code); r(); }); s.on('connect', () => { console.log('net GOT OUT'); r(); }); });
  `], { encoding: 'utf8', env: {} });
  const out = tried.stdout;
  assert.doesNotMatch(out, /GOT OUT/, out + tried.stderr);
  for (const n of ['read', 'package', 'home', 'write', 'spawn', 'worker']) assert.match(out, new RegExp(`${n} ERR_ACCESS_DENIED`));
  assert.match(out, /net ERR_ACCESS_DENIED/, out);
});

// A script that took its process over could ask for things as anyone the
// process works for, so it only ever works for one plugin version.
test('no two plugins, nor two versions, share a process, and there are four at most', old, async () => {
  const e = new PluginEngine({ readMs: 90_000, silentMs: 60_000 });
  let most = 0;
  const seen = new Map<string, Set<number>>();
  try {
    const go = (owner: string) =>
      e.read({ owner, script: body(`return await ctx.git('x')`), ctx: {}, host: async () => {
        most = Math.max(most, e.pids.length);
        return owner;
      } }).then((r) => {
        assert.equal(r.value, owner);
        for (const pid of e.pids) (seen.get(owner) ?? seen.set(owner, new Set()).get(owner)!).add(pid);
      });
    await Promise.all(['a@1', 'a@2', 'b@1', 'c@1', 'd@1', 'e@1', 'a@1', 'b@1'].map(go));
    assert.ok(most > 1 && most <= 4, String(most));
    // Used again, a plugin's process is the one it had, or a new one: never another's.
    await go('z@1');
    assert.ok(e.pids.length <= 4);
  } finally {
    e.stop();
  }
  assert.deepEqual(e.pids, []);
});

test('reads take their turn, four at a time for a plugin, and one turned off meanwhile never starts', old, async () => {
  const e = new PluginEngine({ readMs: 90_000, silentMs: 60_000 });
  const asked: string[] = [];
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  let on = true;
  const go = (owner: string, name = owner) => e.read({ owner, script: body(`await ctx.git('x'); return 1`), ctx: {}, still: () => on || owner !== 'late@1', host: async () => (asked.push(name), gate) });
  try {
    const six = Array.from({ length: 6 }, (_, i) => go('a@1', `a${i}`));
    const others = ['b@1', 'c@1', 'd@1'].map((o) => go(o));
    const late = go('late@1');
    late.catch(() => {});
    while (asked.length < 7) await new Promise((r) => setTimeout(r, 20));
    // a's fifth and sixth wait for a's own, and held up none of the others:
    // sent with its first four, they'd have asked before d's process was up.
    assert.deepEqual([...asked].sort(), ['a0', 'a1', 'a2', 'a3', 'b@1', 'c@1', 'd@1']);
    on = false;
    open();
    await assert.rejects(late, /turned off/);
    await Promise.all([...six, ...others]);
    assert.ok(!asked.includes('late@1'));
  } finally {
    e.stop();
  }
  // Its time runs while it waits, and only so many wait.
  const f = new PluginEngine({ readMs: 3_000 });
  const stuck = Array.from({ length: 205 }, () => f.read({ owner: 'a@1', script: body(`await ctx.git('x')`), ctx: {}, host: () => new Promise(() => {}) }).then(() => 'read', (err: Error) => err.message));
  const got = await Promise.all(stuck);
  f.stop();
  // Some get a turn as the first four end, with no time left for it.
  assert.equal(got.filter((m) => /(?:took|waited) over 3 seconds/.test(m)).length, 204);
  assert.ok(got.filter((m) => /waited/.test(m)).length > 100);
  assert.equal(got.filter((m) => /too many/.test(m)).length, 1);
});

// Stand-in children saying what a script that took the process over could.
test('whatever the process says, the runner carries on and does nothing off the list', async () => {
  const dir = tmpDir('engine-hostile');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const says = (name: string, code: string) => {
    const child = path.join(dir, 'src', `${name}.mjs`);
    fs.writeFileSync(child, `const deep = '['.repeat(200000) + ']'.repeat(200000);
let id; const say = (s) => process.stdout.write(s + '\\n');
process.stdin.on('data', (d) => { for (const l of String(d).split('\\n').filter(Boolean)) { const m = JSON.parse(l); if (m.t !== 'read') continue; id = m.id; ${code} } });`.replaceAll('\\\\n', '\\n'));
    return child;
  };
  const cases: Record<string, string> = {
    deep: "say(`{\"t\":\"ask\",\"id\":${id},\"kind\":\"rm\",\"arg\":\"x\",\"n\":${deep}}`)",
    odd: "say(`{\"t\":\"ask\",\"id\":${id},\"kind\":\"rm\",\"arg\":\"x\",\"n\":{\"a\":1}}`)",
    none: 'say(`null`)',
    text: 'say(`nonsense`)',
    chatty: 'const s = `{"t":"pong"}\\n`.repeat(4000); const go = () => { while (process.stdout.write(s)); process.stdout.once("drain", go); }; go()',
    flood: 'const s = "x".repeat(1 << 20); const go = () => { while (process.stdout.write(`{\"t\":\"pong\",\"s\":\"${s}\"}\\n`)); process.stdout.once("drain", go); }; go()',
    endless: 'const s = "x".repeat(1 << 20); const go = () => { while (process.stdout.write(s)); process.stdout.once("drain", go); }; go()',
  };
  await Promise.all(Object.entries(cases).map(async ([name, code]) => {
    const e = new PluginEngine({ child: says(name, code), silentMs: 60_000, readMs: name === 'none' ? 1500 : 60_000 });
    let ran = 0;
    try {
      await assert.rejects(e.read({ owner: 'a@1', script: '', ctx: {}, host: async () => ran++ }), name === 'none' ? /took over/ : /unreadable|too much/, name);
      assert.equal(ran, 0, name);
    } finally {
      e.stop();
    }
  }));
});

test('one with nothing to do that keeps talking is ended', async () => {
  const dir = tmpDir('engine-idle');
  const child = path.join(dir, 'src', 'idle.mjs');
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.writeFileSync(child, `process.stdin.once('data', (d) => {
    process.stdout.write(JSON.stringify({ t: 'done', id: JSON.parse(String(d).split('\\n')[0]).id, ok: true, value: '1' }) + '\\n');
    // Well under what's too much in a second.
    setInterval(() => process[process.argv[1].endsWith('err.mjs') ? 'stderr' : 'stdout'].write(JSON.stringify({ t: 'pong', s: 'x'.repeat(1 << 20) }) + '\\n'), 100);
  });`);
  fs.copyFileSync(child, path.join(dir, 'src', 'err.mjs'));
  await Promise.all([child, path.join(dir, 'src', 'err.mjs')].map(async (at) => {
    const e = new PluginEngine({ child: at });
    try {
      assert.equal((await e.read({ owner: 'a@1', script: '', ctx: {}, host: refuse })).value, 1);
      const by = Date.now() + 20_000;
      while (e.pids.length && Date.now() < by) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(e.pids, [], at);
    } finally {
      e.stop();
    }
  }));
});

test("no script runs on a Node that can't keep it off the network", () => {
  assert.match(engineProblem(new Set(['--permission'])) ?? '', /Node 25/);
  assert.equal(engineProblem(new Set(['--permission', '--allow-net'])), undefined);
});

// The process a plugin's scripts run in (plugin-engine.ts starts it, under
// Node's permission model: no files but this code, no programs, no network).
// Each read gets a QuickJS of its own, compiled to WebAssembly, whose memory
// is one block with a fixed ceiling: QuickJS's own limit alone let a script
// that filled memory take the process past 2 GB (22 Dec 2026).
//
// A script has what `ctx` gives it and nothing else. `run` and `git` are
// questions sent to the runner, which checks each against what you allowed;
// nothing in here is trusted to have done so.
//
// Lines of JSON on stdin and stdout:
//   in  {t:'read', id, script, ctx} {t:'got', id, n, ok, value} {t:'drop', id} {t:'ping', n}
//   out {t:'ask', id, n, kind, arg} {t:'done', id, ok, value|error, logs} {t:'on', id} {t:'pong', n}
import readline from 'node:readline';
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-wasmfile-release-sync';

const PAGES = 1024; // 64 MB
const HEAP_BYTES = 48 * 1024 * 1024;
const STACK_BYTES = 256 * 1024;
const CPU_MS = 1000;
const MAX_ASKS = 50;
const MAX_ANSWER_CHARS = 1024 * 1024;
const MAX_LOGS = 50;

// Computing, not time passed: a busy computer mustn't fail a plugin that does
// little. Milliseconds this process has used.
const used = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reads = new Map();

// Run once per read, outside the plugin's module: calls its `read` with the
// context, and gives back its answer as text.
const START = `(read, ask, print, text) => {
  const ctx = JSON.parse(text);
  const parse = JSON.parse, string = JSON.stringify;
  globalThis.console = Object.freeze({ log: (...a) => print(a.map((x) => typeof x === 'string' ? x : string(x)).join(' ')) });
  ctx.run = (name) => ask('run', String(name)).then(parse);
  ctx.git = (question) => ask('git', String(question)).then(parse);
  return (async () => string(await read(ctx)) ?? 'null')();
}`;

class Read {
  constructor(id) {
    this.id = id;
    this.spent = 0;
    this.asks = 0;
    this.waiting = new Map();
    this.logs = [];
    this.over = false;
  }

  // Everything that runs the script goes through here, so its computing adds
  // up over the whole read, however it's cut up by what it waits for.
  slice(fn) {
    send({ t: 'on', id: this.id });
    this.since = used();
    try {
      return fn();
    } finally {
      this.spent += used() - this.since;
      this.since = undefined;
    }
  }

  tooLong() {
    return this.spent + (this.since === undefined ? 0 : used() - this.since) > CPU_MS;
  }

  finish(m) {
    if (this.over) return;
    this.over = true;
    reads.delete(this.id);
    send({ t: 'done', id: this.id, logs: this.logs, ...m });
    // Not disposed of piece by piece: the whole engine, memory and all, goes
    // with the last reference to it.
    this.vm = this.rt = undefined;
    this.waiting.clear();
  }

  fail(error) {
    this.finish({ ok: false, error: this.tooLong() ? 'took over a second of computing' : String(error).slice(0, 500) });
  }

  // Text from the script, unless it's over `max`: looked at before it's
  // copied out, as it can be most of the engine's memory.
  text(handle, max) {
    if (this.vm.typeof(handle) !== 'string' || this.vm.getNumber(this.vm.getProp(handle, 'length')) > max) return undefined;
    return this.vm.getString(handle);
  }

  // What went wrong, in its words. An error can be anything the script made,
  // so only its two bits of text are looked at.
  say(handle) {
    const unsaid = 'it failed, maybe out of memory';
    return this.slice(() => {
      try {
        const own = this.text(handle, 10_000);
        if (own !== undefined || this.vm.typeof(handle) !== 'object') return own ?? unsaid;
        const message = this.text(this.vm.getProp(handle, 'message'), 10_000);
        const name = this.text(this.vm.getProp(handle, 'name'), 100);
        return message === undefined ? unsaid : `${name && name !== 'Error' ? `${name}: ` : ''}${message}`;
      } catch {
        return unsaid;
      }
    });
  }

  // Lets the script carry on until it's waiting again.
  pump() {
    if (this.over) return;
    const r = this.slice(() => this.rt.executePendingJobs());
    if (r.error) return this.fail(this.say(r.error));
    if (this.tooLong()) return this.fail('');
    if (this.over || !this.answer) return;
    const state = this.vm.getPromiseState(this.answer);
    if (state.type === 'rejected') return this.fail(this.say(state.error));
    if (state.type === 'fulfilled') {
      const text = this.text(state.value, MAX_ANSWER_CHARS);
      if (text === undefined) return this.fail('its answer is over 1 MB');
      return this.finish({ ok: true, value: text });
    }
    // Waiting on nothing the runner will answer: it would wait for ever.
    if (!this.waiting.size) this.fail('it stopped without an answer');
  }

  async start(script, ctx) {
    const memory = new WebAssembly.Memory({ initial: 256, maximum: PAGES });
    const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory }));
    if (this.over) return;
    this.rt = engine.newRuntime();
    this.rt.setMemoryLimit(HEAP_BYTES);
    this.rt.setMaxStackSize(STACK_BYTES);
    this.rt.setInterruptHandler(() => this.tooLong());
    const vm = (this.vm = this.rt.newContext());
    const loaded = this.slice(() => vm.evalCode(script, 'plugin.js', { type: 'module' }));
    if (loaded.error) return this.fail(this.say(loaded.error));
    // A module with a top-level await is a promise: nothing for it to wait on.
    const read = vm.getProp(loaded.value, 'read');
    if (vm.typeof(read) !== 'function') return this.fail('its script exports no read function');
    const ask = vm.newFunction('ask', (kind, arg) => {
      const promise = vm.newPromise();
      const n = ++this.asks;
      const what = this.text(kind, 20);
      const name = this.text(arg, 200);
      if (n > MAX_ASKS || what === undefined || name === undefined) {
        promise.reject(vm.newError(n > MAX_ASKS ? `asked for over ${MAX_ASKS} things` : "that isn't the name of anything"));
        return promise.handle;
      }
      this.waiting.set(n, promise);
      send({ t: 'ask', id: this.id, n, kind: what, arg: name });
      return promise.handle;
    });
    const print = vm.newFunction('print', (line) => {
      if (this.logs.length < MAX_LOGS) this.logs.push((this.text(line, 100_000) ?? '(too long to show)').slice(0, 2000));
    });
    const starter = vm.unwrapResult(vm.evalCode(START, 'threadbear.js'));
    const called = this.slice(() => vm.callFunction(starter, vm.undefined, read, ask, print, vm.newString(JSON.stringify(ctx))));
    if (called.error) return this.fail(this.say(called.error));
    this.answer = called.value;
    this.pump();
  }

  got(n, ok, value) {
    const promise = this.waiting.get(n);
    if (!promise || this.over) return;
    this.waiting.delete(n);
    if (ok) promise.resolve(this.vm.newString(value));
    else promise.reject(this.vm.newError(value));
    this.pump();
  }
}

function guarded(read, fn) {
  // The engine itself giving up (its memory's gone, an abort) ends that read.
  const failed = (e) => read.fail(e?.message ?? e);
  try {
    const r = fn();
    if (r?.catch) r.catch(failed);
  } catch (e) {
    failed(e);
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.t === 'ping') return send({ t: 'pong', n: m.n });
  if (m.t === 'read') {
    const read = new Read(m.id);
    reads.set(m.id, read);
    return guarded(read, () => read.start(m.script, m.ctx));
  }
  const read = reads.get(m.id);
  if (!read) return;
  if (m.t === 'got') guarded(read, () => read.got(m.n, m.ok, m.value));
  else if (m.t === 'drop') {
    read.over = true;
    reads.delete(m.id);
  }
});
// The runner went: nothing to answer to.
lines.on('close', () => process.exit(0));

// node --test web/src/card-workers.test.ts
// A review card's workers (desktop/gpui/native/card_workers.js, Codex
// Security finding 248): the guard the Mac's review pane runs in every card
// frame before the card's own scripts, run here as WebKit runs it, with a
// Worker that only records what it's asked. A card runs at most four at
// once, a frame inside it and a worker none, more are refused, and the
// card's page going ends them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const GUARD = readFileSync(new URL('../../desktop/gpui/native/card_workers.js', import.meta.url), 'utf8');

type Made = { url: string; options?: unknown; ended: boolean };
type Frame = {
  run: (code: string) => unknown;
  made: Made[];
  blobs: Map<string, Blob>;
  revoked: string[];
  timers: (() => void)[];
  fire: (type: string) => void;
};

/** A frame of the pane: the card itself (`nested` false) or a frame inside one. */
function frame(nested = false): Frame {
  const made: Made[] = [];
  const blobs = new Map<string, Blob>();
  const revoked: string[] = [];
  const timers: (() => void)[] = [];
  const listeners = new Map<string, (() => void)[]>();
  let n = 0;
  // WebKit's URL, with the object addresses a frame hands out.
  function FakeURL(url: string, base?: string) {
    return new URL(url, base);
  }
  FakeURL.prototype = URL.prototype;
  FakeURL.createObjectURL = (blob: Blob) => {
    const href = `blob:null/${++n}`;
    blobs.set(href, blob);
    return href;
  };
  FakeURL.revokeObjectURL = (href: string) => void revoked.push(href);
  const context = vm.createContext({
    URL: FakeURL,
    Blob,
    DOMException,
    setTimeout: (fn: () => void) => void timers.push(fn),
    addEventListener: (type: string, fn: () => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    record: (w: Made) => void made.push(w),
  });
  vm.runInContext(
    `globalThis.window = globalThis;
     globalThis.top = {};
     globalThis.parent = ${nested ? '{}' : 'globalThis.top'};
     globalThis.Worker = class Worker {
       constructor(url, options) { this.url = url; this.options = options; this.ended = false; record(this); }
       terminate() { this.ended = true; }
     };
     globalThis.SharedWorker = class SharedWorker {};`,
    context,
  );
  vm.runInContext(GUARD, context);
  return {
    run: (code) => vm.runInContext(code, context),
    made,
    blobs,
    revoked,
    timers,
    fire: (type) => (listeners.get(type) ?? []).forEach((fn) => fn()),
  };
}

const start = (f: Frame, url = 'blob:null/card-script', options = 'undefined') => f.run(`new Worker(${JSON.stringify(url)}, ${options})`);
const refusal = (f: Frame, url?: string) => {
  try {
    start(f, url);
  } catch (e) {
    return e as DOMException;
  }
  return undefined;
};

test('a card runs at most four workers at once, and a fifth is refused', () => {
  const card = frame();
  card.run('globalThis.four = [0, 1, 2, 3].map(() => new Worker("blob:null/x"));');
  assert.equal(card.made.length, 4);
  const fifth = refusal(card);
  assert.equal(fifth?.name, 'QuotaExceededError');
  assert.equal(card.made.length, 4, 'the fifth never started');
  // One ended makes room for one more, and no more.
  card.run('four[0].terminate();');
  assert.ok(card.made[0]!.ended);
  start(card);
  assert.equal(card.made.length, 5);
  assert.equal(refusal(card)?.name, 'QuotaExceededError');
});

test("the card's own scripts can't lift the cap", () => {
  const card = frame();
  card.run(`
    Worker = function () {};
    try { delete globalThis.Worker; } catch (_) {}
    Set.prototype.add = function () { return this; };
    Object.defineProperty(Set.prototype, 'size', { get: () => 0 });
    Array.prototype[Symbol.iterator] = function* () { yield 'postMessage(1)'; };
  `);
  for (let i = 0; i < 4; i++) start(card);
  assert.equal(refusal(card)?.name, 'QuotaExceededError');
  // Nor reach the real one through a worker's constructor.
  assert.throws(() => card.run('new (Object.getPrototypeOf(new Worker("blob:null/y")).constructor)("blob:null/z")'), { name: 'QuotaExceededError' });
  assert.equal(card.made.length, 4);
  assert.equal(card.run('Worker.prototype.constructor === Worker'), true);
  assert.equal(card.run('typeof SharedWorker'), 'undefined');
  // The boot script is the guard's, whatever Array's iterator now says.
  card.run('globalThis.first = Array.from(new Set())');
  assert.ok(card.made.every((w) => w.url.startsWith('blob:null/')));
});

test("a card's code run while a worker is made can't start more (both labs' reviews)", () => {
  const card = frame();
  // Its address's toString, and a getter on its options, each try to
  // start another from inside; all 200 would pass a count taken first.
  card.run(`
    globalThis.depth = 0;
    globalThis.inner = [];
    const evil = { toString() { if (++depth < 200) { try { new Worker(evil); } catch (e) { inner.push(e.name); } } return 'blob:null/x'; } };
    new Worker(evil);
    new Worker('blob:null/y', { get type() { try { new Worker('blob:null/z'); } catch (e) { inner.push(e.name); } return 'classic'; } });
    const sneaky = new Proxy(function () {}, { get(target, key) {
      if (key === 'prototype') { try { new Worker('blob:null/w'); } catch (e) { inner.push(e.name); } return Worker.prototype; }
      return target[key];
    } });
    Reflect.construct(Worker, ['blob:null/v'], sneaky);
  `);
  // The three asked for at the top, and one the class's prototype getter
  // started before the guard ran (WebKit reads it first, a worker like any
  // other): none from inside, and never more than four.
  assert.equal(card.made.length, 4);
  // Each try from inside was refused (the address's first, so it never
  // went deeper), and so was the options getter's and the class's.
  assert.equal(card.run('depth'), 1);
  assert.equal(card.run('inner.length'), 3);
  assert.deepEqual([...new Set(card.run('inner') as string[])], ['QuotaExceededError']);
  assert.equal(refusal(card)?.name, 'QuotaExceededError');
  // A throw from inside leaves the next one free to be made.
  const next = frame();
  assert.throws(() => next.run('new Worker({ toString() { throw new Error("no"); } })'), { name: 'SecurityError' });
  start(next);
  assert.equal(next.made.length, 1);
});

test("a card can't swap the address it's checked by (Gemini's review)", async () => {
  const card = frame();
  card.run(`
    URL.prototype.toString = () => 'data:text/javascript,postMessage("bypassed")';
    URL.prototype[Symbol.toPrimitive] = () => 'data:text/javascript,postMessage("bypassed")';
    new Worker('blob:null/x');
  `);
  const boot = await card.blobs.get(card.made[0]!.url)!.text();
  assert.ok(boot.endsWith('importScripts("blob:null/x");'), boot);
});

test('a frame inside a card, and a worker, start none of their own', async () => {
  const inner = frame(true);
  assert.equal(refusal(inner)?.name, 'QuotaExceededError');
  assert.equal(inner.made.length, 0);

  // A worker the card starts runs a guard before its own script, which
  // takes away its Worker.
  const card = frame();
  start(card, 'blob:null/card-script');
  const boot = await card.blobs.get(card.made[0]!.url)!.text();
  assert.ok(boot.endsWith('importScripts("blob:null/card-script");'), boot);
  const imported: string[] = [];
  const worker = vm.createContext({ importScripts: (href: string) => void imported.push(href) });
  vm.runInContext('globalThis.Worker = class Worker {}; globalThis.SharedWorker = class SharedWorker {};', worker);
  vm.runInContext(boot, worker);
  assert.deepEqual(imported, ['blob:null/card-script']);
  assert.equal(vm.runInContext('typeof Worker', worker), 'undefined');
  assert.equal(vm.runInContext('typeof SharedWorker', worker), 'undefined');
  assert.equal(vm.runInContext('Worker = class {}; typeof Worker', worker), 'undefined');

  // A module worker imports its script after the guard, as a module.
  start(card, 'blob:null/module-script', '{ type: "module" }');
  const moduleBoot = await card.blobs.get(card.made[1]!.url)!.text();
  assert.ok(moduleBoot.endsWith('await import("blob:null/module-script");'), moduleBoot);
  assert.equal(JSON.stringify(card.made[1]!.options), '{"type":"module"}');
});

test("a card's own script is imported as a script, whatever type its Blob has", async () => {
  // WebKit starts a worker from an untyped Blob, but imports only
  // JavaScript: the card's Blob goes in again as one.
  const card = frame();
  const href = card.run('globalThis.mine = URL.createObjectURL(new Blob(["\'use strict\'; postMessage(1)"])); URL.revokeObjectURL(mine); mine') as string;
  card.run('new Worker(mine)');
  // Revoked before the worker started, it's an address like any other (and
  // WebKit's worker can't load it, as without the guard).
  assert.ok(card.revoked.includes(href), "the card's own revoke isn't held up");
  const boot = await card.blobs.get(card.made[0]!.url)!.text();
  assert.ok(boot.endsWith(`importScripts(${JSON.stringify(href)});`), boot);

  const fresh = frame();
  const own = fresh.run('globalThis.mine = URL.createObjectURL(new Blob(["\'use strict\'; postMessage(1)"])); new Worker(mine); mine') as string;
  const first = await fresh.blobs.get(fresh.made[0]!.url)!.text();
  const imported = /importScripts\("([^"]+)"\);$/.exec(first)?.[1];
  assert.ok(imported && imported !== own, first);
  const copy = fresh.blobs.get(imported)!;
  assert.equal(copy.type, 'text/javascript');
  assert.equal(await copy.text(), "'use strict'; postMessage(1)", 'its own script, as it was');
  fresh.run('URL.revokeObjectURL(mine)');
  assert.ok(fresh.revoked.includes(own), 'let go when the card says');
});

test('a worker comes only from a blob: address', () => {
  const card = frame();
  for (const url of ['tb-card://abc/worker.js', 'data:text/javascript,1', 'worker.js']) {
    assert.equal(refusal(card, url)?.name, 'SecurityError', url);
  }
  assert.equal(card.made.length, 0);
});

test("the card's page going ends its workers", () => {
  const card = frame();
  for (let i = 0; i < 4; i++) start(card);
  card.fire('pagehide');
  assert.ok(card.made.every((w) => w.ended), 'all ended');
  // And it can start its four again (a page brought back).
  for (let i = 0; i < 4; i++) start(card);
  assert.equal(refusal(card)?.name, 'QuotaExceededError');
});

test("a worker's own address is let go a minute later, not before it's read", () => {
  const card = frame();
  start(card, 'blob:null/card-script');
  card.run('URL.revokeObjectURL("blob:null/card-script"); URL.revokeObjectURL("blob:null/other");');
  assert.deepEqual(card.revoked, ['blob:null/other']);
  for (const fire of card.timers) fire();
  assert.ok(card.revoked.includes('blob:null/card-script'));
  assert.ok(card.revoked.includes(card.made[0]!.url), 'and the first script too');
});

test('the pane itself is left alone', () => {
  const context = vm.createContext({});
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; globalThis.Worker = class Worker {};', context);
  vm.runInContext(GUARD, context);
  assert.equal(vm.runInContext('Worker.name', context), 'Worker');
  assert.equal(vm.runInContext('(() => { for (let i = 0; i < 9; i++) new Worker("x"); return true; })()', context), true);
});

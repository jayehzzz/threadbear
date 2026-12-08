// Daybreak 238 (the scanner's verify, 7 Dec 2026): a live page's scripts
// may start workers, and a worker has createImageBitmap of its own, which
// the guard run in the page's frames never reached. The guard now starts
// every worker the page makes, and every worker that one makes, so a Blob a
// script made is never decoded by Chromium there either. Run here as
// Chromium runs it, in a realm of its own before the page's scripts, with
// stand-ins for the browser's parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { resolveObjectURL } from 'node:buffer';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rules = fs.readFileSync(path.join(here, '../../../desktop/web/src/preview_rules.rs'), 'utf8');
const opening = 'pub const CLIPBOARD_GUARD: &str = r#"';
const start = rules.indexOf(opening) + opening.length;
const GUARD = rules.slice(start, rules.indexOf('"#;', start));

type Made = { url: string; options: unknown };

function realm(href: string) {
  const made: Made[] = [];
  const decoded: unknown[] = [];
  const imported: string[] = [];
  class Worker {
    constructor(url: string, options?: unknown) {
      made.push({ url, options });
    }
  }
  class SharedWorker extends Worker {}
  class Navigator {}
  class Document {
    execCommand() {
      return true;
    }
  }
  const revoked: string[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  // The realm's own URL, so what the guard does to it stays there.
  class PageURL extends URL {
    static override revokeObjectURL(url: string) {
      revoked.push(url);
    }
  }
  const context = vm.createContext({
    Blob,
    URL: PageURL,
    setTimeout: (run: () => void, ms: number) => {
      timers.push({ run, ms });
    },
    Worker,
    SharedWorker,
    Navigator,
    Document,
    location: { href },
    ImageDecoder: class {},
    createImageBitmap: (source: unknown) => {
      decoded.push(source);
      return Promise.resolve('decoded');
    },
    importScripts: (url: string) => {
      imported.push(url);
    },
  });
  return { context, made, decoded, imported, revoked, timers };
}

async function firstScript(url: string): Promise<string> {
  const blob = resolveObjectURL(url);
  assert.ok(blob, `a Blob at ${url}`);
  return blob.text();
}

test('a page can\'t decode a Blob it made, in its frames or in any worker it starts', async () => {
  const page = realm('https://abc.preview.threadbear.invalid/page.html');
  vm.runInContext(GUARD, page.context);
  const run = (code: string) => vm.runInContext(code, page.context);

  // Its own frame: no ImageDecoder, and no Blob to createImageBitmap.
  assert.equal(run('typeof ImageDecoder'), 'undefined');
  await assert.rejects(run('createImageBitmap(new Blob(["x"]))'), /Not available/);
  assert.equal(await run('createImageBitmap({ canvas: true })'), 'decoded', 'what isn\'t a Blob still goes through');
  assert.equal(page.decoded.length, 1);
  assert.equal(run('delete globalThis.createImageBitmap'), false, 'the guard stays');

  // A worker's script is loaded by one that runs the guard first, even with
  // the page's array iterator swapped for its own.
  run('Array.prototype[Symbol.iterator] = function* () { yield "self.onmessage = 0;"; };');
  run('new Worker("blob:https://abc.preview.threadbear.invalid/worker-1")');
  const classic = page.made.at(-1)!;
  assert.notEqual(classic.url, 'blob:https://abc.preview.threadbear.invalid/worker-1', 'never the page\'s own script first');
  const boot = await firstScript(classic.url);
  assert.ok(boot.startsWith('(function pictureGuard()'), boot.slice(0, 80));
  assert.ok(boot.endsWith('importScripts("blob:https://abc.preview.threadbear.invalid/worker-1");'), boot.slice(-120));

  // A module's own imports would run before the guard: it's imported after.
  run('new Worker("blob:https://abc.preview.threadbear.invalid/worker-2", { type: "module" })');
  const module = await firstScript(page.made.at(-1)!.url);
  assert.ok(module.endsWith('await import("blob:https://abc.preview.threadbear.invalid/worker-2");'), module.slice(-120));
  assert.ok(!/\bimport\s*["']/.test(module.slice(module.length - 200)), 'no static import, hoisted before the guard');

  // Its script is read later than Chromium would have, so a page that lets
  // go of the address straight away (Vite's inline workers) has it let go
  // a minute later; any other address goes at once.
  const before = page.timers.length;
  run('URL.revokeObjectURL("blob:https://abc.preview.threadbear.invalid/worker-1")');
  run('URL.revokeObjectURL("blob:https://abc.preview.threadbear.invalid/other")');
  assert.deepEqual(page.revoked, ['blob:https://abc.preview.threadbear.invalid/other']);
  assert.equal(page.timers.length, before + 1);
  assert.ok(page.timers.at(-1)!.ms >= 30_000);
  page.timers.at(-1)!.run();
  assert.deepEqual(page.revoked.at(-1), 'blob:https://abc.preview.threadbear.invalid/worker-1');
  // And each first script's own address goes in time.
  for (const timer of page.timers.slice(0, before)) timer.run();
  for (const one of page.made) assert.ok(page.revoked.includes(one.url), one.url);

  // A type that says one thing when checked and another when used still
  // has the guard first.
  run('let reads = 0; new Worker("blob:https://abc.preview.threadbear.invalid/worker-4", { get type() { return reads++ ? "module" : "classic"; } })');
  assert.ok((await firstScript(page.made.at(-1)!.url)).startsWith('(function pictureGuard()'));

  // Nor is the real constructor in reach: not as Worker, not from its
  // prototype, and SharedWorker goes the same way.
  assert.equal(run('Worker.prototype.constructor === Worker'), true);
  assert.equal(run('delete globalThis.Worker'), false);
  run('new Worker.prototype.constructor("blob:https://abc.preview.threadbear.invalid/worker-3")');
  run('new SharedWorker("blob:https://abc.preview.threadbear.invalid/shared")');
  for (const one of page.made.slice(-2)) {
    assert.ok((await firstScript(one.url)).startsWith('(function pictureGuard()'));
  }
  assert.ok(page.made.every(m => !m.url.includes('/worker-') && !m.url.includes('/shared')), JSON.stringify(page.made));

  // In the worker: the guard runs before its script is loaded, so the
  // script finds createImageBitmap guarded and ImageDecoder gone, and a
  // worker it starts is guarded the same way.
  const worker = realm(classic.url);
  let guardedFirst = false;
  worker.context.importScripts = (url: string) => {
    worker.imported.push(url);
    guardedFirst = vm.runInContext('typeof ImageDecoder', worker.context) === 'undefined';
  };
  vm.runInContext(boot, worker.context);
  assert.deepEqual(worker.imported, ['blob:https://abc.preview.threadbear.invalid/worker-1']);
  assert.ok(guardedFirst, 'guarded before the worker\'s own code');
  await assert.rejects(vm.runInContext('createImageBitmap(new Blob(["x"]))', worker.context), /Not available/);
  vm.runInContext('new Worker("blob:https://abc.preview.threadbear.invalid/nested")', worker.context);
  const nested = await firstScript(worker.made.at(-1)!.url);
  assert.ok(nested.startsWith('(function pictureGuard()') && nested.endsWith('importScripts("blob:https://abc.preview.threadbear.invalid/nested");'));
  assert.equal(worker.decoded.length, 0);
});

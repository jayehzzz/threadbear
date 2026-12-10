// A review card's workers (Codex Security finding 248). Run in the page's
// own world in every frame of the review pane but its own document, before
// the card's scripts (canvas_webkit.m; html_canvas.rs passes it in): a card
// runs at most four workers at once, a frame inside a card and a worker
// none of their own, and they end with the card's page (as WebKit ends them
// anyway once its frame goes). Workers come only from blob: addresses, as
// the card's policy says; each runs a guard that takes away its Worker
// before its own code, loaded by a first script that then imports it. What
// they do with their time is held to the pane's budget by the app
// (card_watch.rs), which no script can see or change.
// Everything used after the card's scripts start is taken before they can
// replace it. web/src/card-workers.test.ts runs this.
(() => {
  if (window.top === window) return;
  const g = globalThis, define = Object.defineProperty, reflect = Reflect.apply, construct = Reflect.construct;
  const lock = (o, k, v) => { try { define(o, k, { value: v, writable: false, configurable: false }); } catch (_) {} };
  lock(g, 'SharedWorker', undefined);
  const Real = g.Worker;
  if (typeof Real !== 'function') return;
  // A card is its own page's frame; one inside it gets none.
  const most = window.parent === window.top ? 4 : 0;
  const running = new Set();
  const sizeOf = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;
  const add = Set.prototype.add, has = Set.prototype.has, drop = Set.prototype.delete, each = Set.prototype.forEach, clear = Set.prototype.clear;
  const blobs = new Map(), find = Map.prototype.get, keep = Map.prototype.set, unkeep = Map.prototype.delete;
  const end = Real.prototype.terminate;
  const Refused = g.DOMException, Address = g.URL, MadeBlob = g.Blob;
  const objectAddress = Address.createObjectURL, forget = Address.revokeObjectURL;
  const protocolOf = Object.getOwnPropertyDescriptor(Address.prototype, 'protocol').get, hrefOf = Object.getOwnPropertyDescriptor(Address.prototype, 'href').get;
  const create = Object.create;
  const blobSize = Object.getOwnPropertyDescriptor(MadeBlob.prototype, 'size').get;
  const isBlob = (x) => { try { reflect(blobSize, x, []); return true; } catch (_) { return false; } };
  const later = g.setTimeout, quote = JSON.stringify, text = String, iterator = Symbol.iterator;
  // In the worker: no workers of its own, nor media encoders or decoders
  // (also off in the web view's settings).
  const guard = "(() => { for (const name of ['Worker', 'SharedWorker', 'MediaRecorder', 'VideoEncoder', 'AudioEncoder', 'VideoDecoder', 'AudioDecoder']) { try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch (_) {} } })();";
  // A Blob of one part, by an iterator of its own: the card's can't swap
  // what Blob reads in.
  const blobOf = (part) => {
    const parts = [part];
    define(parts, iterator, { value: () => {
      let given = false;
      return { next: () => given ? { value: undefined, done: true } : (given = true, { value: part, done: false }) };
    } });
    return new MadeBlob(parts, { type: 'text/javascript' });
  };
  const addressOf = (blob) => {
    const href = reflect(objectAddress, Address, [blob]);
    if (typeof forget === 'function') reflect(later, g, [() => reflect(forget, Address, [href]), 60000]);
    return href;
  };
  // The Blob behind each address the card makes, so a worker's script can
  // be imported as a script whatever type the card gave it (WebKit imports
  // only JavaScript, where it starts a worker of anything).
  lock(Address, 'createObjectURL', function createObjectURL(object) {
    const href = reflect(objectAddress, Address, [object]);
    if (isBlob(object)) reflect(keep, blobs, [href, object]);
    return href;
  });
  // A module worker's own script is read once its guard has run: a card
  // that lets go of the address straight after starting it has it let go a
  // minute later instead.
  const started = new Set();
  if (typeof forget === 'function') {
    lock(Address, 'revokeObjectURL', function revokeObjectURL(url) {
      const href = text(url);
      reflect(unkeep, blobs, [href]);
      if (!reflect(has, started, [href])) return reflect(forget, Address, [href]);
      reflect(drop, started, [href]);
      reflect(later, g, [() => reflect(forget, Address, [href]), 60000]);
    });
  }
  // While one is being made, the card's own code can run (its address's
  // toString, a getter on its options or its class's prototype): no other is
  // made from inside, so none passes the count before this one is in it.
  let making = false;
  const Guarded = function Worker(url, options) {
    if (!new.target) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator.");
    if (making || reflect(sizeOf, running, []) >= most) {
      throw new Refused(most ? 'A review card runs at most ' + most + ' workers at once.' : 'Only a review card itself runs workers.', 'QuotaExceededError');
    }
    making = true;
    try {
      let address;
      try { address = new Address(text(url)); } catch (_) { address = undefined; }
      if (!address || reflect(protocolOf, address, []) !== 'blob:') throw new Refused("A review card's workers come only from blob: addresses.", 'SecurityError');
      const href = reflect(hrefOf, address, []);
      // Its options read once, into a plain record of the app's.
      const given = options !== null && typeof options === 'object' ? options : undefined;
      const made = create(null);
      if (given) {
        const { type, name, credentials } = given;
        if (type !== undefined) made.type = text(type);
        if (name !== undefined) made.name = text(name);
        if (credentials !== undefined) made.credentials = text(credentials);
      }
      const module = made.type === 'module';
      const blob = module ? undefined : reflect(find, blobs, [href]);
      let load;
      if (blob) {
        // Its own script, as a script of its own (its "use strict" kept).
        load = 'importScripts(' + quote(addressOf(blobOf(blob))) + ');';
      } else {
        // A module's own imports would run before the guard: it's imported
        // once the guard has run, as is a script whose Blob isn't known.
        load = module ? 'await import(' + quote(href) + ');' : 'importScripts(' + quote(href) + ');';
        reflect(add, started, [href]);
      }
      const first = addressOf(blobOf(guard + load));
      const worker = construct(Real, [first, made], new.target === Guarded ? Real : new.target);
      reflect(add, running, [worker]);
      return worker;
    } finally {
      making = false;
    }
  };
  Guarded.prototype = Real.prototype;
  // Nor the real one from a worker's own constructor.
  lock(Real.prototype, 'constructor', Guarded);
  lock(Real.prototype, 'terminate', function terminate() {
    reflect(drop, running, [this]);
    return reflect(end, this, []);
  });
  lock(g, 'Worker', Guarded);
  // The card's page going (its frame taken out, or the pane let go) ends
  // them at once.
  g.addEventListener('pagehide', () => {
    reflect(each, running, [(worker) => { try { reflect(end, worker, []); } catch (_) {} }]);
    reflect(clear, running, []);
  }, true);
})();

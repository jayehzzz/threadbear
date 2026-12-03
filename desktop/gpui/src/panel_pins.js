// Pin notes on a web panel's page (panel_pins.rs), run in the page through
// DevTools. Mike clicks anything to pin a note on it; each pin knows the
// element under it (its tag, words, React components), reaching into
// same-site frames such as Storybook's preview. Send hides the toolbar,
// leaves the pins for the app's picture, and hands the notes back through
// `take()`; the app then calls `stop()`.
(() => {
  if (window.__tbPins) return;
  const YELLOW = "#f5c84c";
  let root = null, shadow = null, catcher = null, hover = null, bar = null;
  let pins = [], mode = "pin", pending = null, editing = null, raf = 0;

  const css = `
    :host{all:initial}
    .bar{position:fixed;left:50%;top:10px;transform:translateX(-50%);display:flex;gap:4px;align-items:center;
      background:#232327f2;border:1px solid #3a3a40;border-radius:12px;padding:5px 6px;box-shadow:0 6px 24px #0008;
      font:13px -apple-system,BlinkMacSystemFont,sans-serif;color:#e8e8ea;z-index:3;pointer-events:auto}
    .bar button{all:unset;cursor:pointer;padding:6px 10px;border-radius:8px;color:#c9c9cf}
    .bar button:hover{background:#ffffff14}
    .bar button.on{background:#3a3320;color:${YELLOW}}
    .bar button.send{background:${YELLOW};color:#1b1b1b;font-weight:600}
    .bar button.send[disabled]{opacity:.45;cursor:default}
    .bar .sep{width:1px;height:20px;background:#3a3a40;margin:0 3px}
    .catcher{position:fixed;inset:0;cursor:crosshair;z-index:1;pointer-events:auto}
    .hover{position:fixed;border:1.5px dashed ${YELLOW};border-radius:4px;pointer-events:none;z-index:1;display:none}
    .pin{position:fixed;width:22px;height:22px;margin:-22px 0 0 -2px;border-radius:11px 11px 11px 2px;background:${YELLOW};color:#1b1b1b;
      font:700 12px -apple-system,sans-serif;display:grid;place-items:center;box-shadow:0 2px 8px #0009;z-index:2;pointer-events:auto;cursor:pointer}
    .note{position:fixed;margin:-24px 0 0 26px;background:#232327;border:1px solid ${YELLOW}88;color:#eee;border-radius:9px;
      padding:6px 8px;font:12px -apple-system,sans-serif;max-width:240px;box-shadow:0 6px 20px #000a;z-index:2;pointer-events:auto;white-space:pre-wrap}
    .note small{display:block;color:#8b8b93;font:10.5px ui-monospace,Menlo,monospace;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .note textarea{all:unset;display:block;width:220px;min-height:34px;white-space:pre-wrap;color:#eee}
    .note .hint{color:#6b6b73;font-size:10.5px;margin-top:3px}
  `;

  const h = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  // The deepest element at (x, y), through same-site frames, with the
  // frames it went through (to place its pin as it moves).
  function deepAt(x, y) {
    let doc = document, frames = [], el = null;
    for (let i = 0; i < 6; i++) {
      el = doc.elementFromPoint(x, y);
      if (!el || el.tagName !== "IFRAME") break;
      let inner = null;
      try { inner = el.contentDocument; } catch (_) {}
      if (!inner) break;
      const r = el.getBoundingClientRect();
      frames.push(el);
      x -= r.left; y -= r.top; doc = inner;
    }
    return { el, frames };
  }

  // An element's box in the top page's coordinates.
  function boxOf(el, frames) {
    const r = el.getBoundingClientRect();
    let x = r.left, y = r.top;
    for (const f of frames) { const fr = f.getBoundingClientRect(); x += fr.left; y += fr.top; }
    return { x, y, w: r.width, h: r.height };
  }

  function components(el) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    const names = [];
    let f = key ? el[key] : null;
    while (f && names.length < 3) {
      const t = f.type;
      const n = t && (t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)));
      if (typeof n === "string" && /^[A-Z]/.test(n) && !names.includes(n)) names.push(n);
      f = f.return;
    }
    return names;
  }

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const words = (el.getAttribute("aria-label") || el.innerText || el.value || el.alt || "")
      .replace(/\s+/g, " ").trim();
    const cut = words.length > 60 ? words.slice(0, 57) + "..." : words;
    const comps = components(el);
    let line = tag;
    const testid = el.getAttribute("data-testid");
    if (el.id) line += "#" + el.id;
    else if (testid) line += `[data-testid=${testid}]`;
    if (cut) line += ` "${cut}"`;
    if (comps.length) line += ` (in ${comps.join(" < ")})`;
    return line;
  }

  function place() {
    for (const p of pins) {
      if (!p.el.isConnected) { p.pin.style.display = p.note.style.display = "none"; continue; }
      const b = boxOf(p.el, p.frames);
      const x = b.x + p.fx * b.w, y = b.y + p.fy * b.h;
      p.pin.style.display = p.note.style.display = "";
      p.pin.style.left = p.note.style.left = x + "px";
      p.pin.style.top = p.note.style.top = y + "px";
    }
    raf = requestAnimationFrame(place);
  }

  function refresh() {
    const kept = pins.filter((p) => p.text.trim());
    const send = bar.querySelector(".send");
    send.textContent = kept.length ? `Send ${kept.length}` : "Send";
    send.disabled = !kept.length;
    bar.querySelector(".pinmode").classList.toggle("on", mode === "pin");
    bar.querySelector(".pagemode").classList.toggle("on", mode === "page");
    catcher.style.display = mode === "pin" ? "" : "none";
    if (mode !== "pin") hover.style.display = "none";
  }

  function renumber() {
    pins.forEach((p, i) => { p.n = i + 1; p.pin.textContent = String(p.n); });
  }

  function drawNote(p) {
    p.note.textContent = "";
    p.note.append(h("span", null, p.text), h("small", null, p.line));
  }

  function finishEdit() {
    if (!editing) return;
    const p = editing;
    editing = null;
    p.text = p.area.value.trim();
    if (!p.text) {
      p.pin.remove(); p.note.remove();
      pins = pins.filter((q) => q !== p);
      renumber();
    } else drawNote(p);
    refresh();
  }

  function edit(p) {
    finishEdit();
    editing = p;
    p.note.textContent = "";
    p.area = h("textarea");
    p.area.value = p.text;
    p.area.placeholder = "What should change?";
    p.note.append(p.area, h("small", null, p.line), h("div", "hint", "Return saves, Esc drops it"));
    window.focus();
    p.area.focus();
    setTimeout(() => p.area.focus(), 0);
  }

  function pinAt(x, y) {
    catcher.style.pointerEvents = "none";
    root.style.pointerEvents = "none";
    const { el, frames } = deepAt(x, y);
    catcher.style.pointerEvents = "";
    root.style.pointerEvents = "";
    if (!el || el === document.documentElement || el === document.body && !frames.length) return;
    const b = boxOf(el, frames);
    const p = {
      el, frames, text: "", line: describe(el),
      fx: b.w ? (x - b.x) / b.w : 0, fy: b.h ? (y - b.y) / b.h : 0,
      pin: h("div", "pin"), note: h("div", "note"),
    };
    p.pin.addEventListener("click", (e) => { e.stopPropagation(); edit(p); });
    p.note.addEventListener("click", (e) => { e.stopPropagation(); if (editing !== p) edit(p); });
    shadow.append(p.pin, p.note);
    pins.push(p);
    renumber();
    edit(p);
  }

  async function context() {
    const url = location.href;
    const out = { url, title: document.title, story: null };
    const m = /[?&]path=\/(?:story|docs)\/([^&]+)/.exec(location.search);
    if (m) {
      const id = decodeURIComponent(m[1]);
      try {
        const index = await (await fetch("/index.json", { cache: "no-store" })).json();
        const e = index.entries && index.entries[id];
        if (e) out.story = { id, title: e.title, name: e.name, file: e.importPath };
      } catch (_) {}
      const args = /[?&]args=([^&]+)/.exec(location.search);
      if (args && out.story) out.story.args = decodeURIComponent(args[1]);
    }
    return out;
  }

  function message(ctx, notes) {
    let head;
    if (ctx.story) {
      const s = ctx.story;
      head = `Notes on the Storybook story ${s.title} / ${s.name}`;
      if (s.file) head += ` (\`${s.file.replace(/^\.\//, "")}\`)`;
      if (s.args) head += `, args ${s.args}`;
    } else head = `Notes on the panel page ${ctx.title ? `"${ctx.title}"` : ""}`.trim();
    head += `, ${ctx.url}:`;
    return [head, ...notes.map((n) => `${n.n}. ${n.element}: ${n.note}`)].join("\n");
  }

  async function send() {
    finishEdit();
    const notes = pins.filter((p) => p.text).map((p) => ({ n: p.n, note: p.text, element: p.line }));
    if (!notes.length) return;
    bar.style.display = "none";
    catcher.style.display = hover.style.display = "none";
    // The picture shows the numbered pins; their words are in the message.
    for (const p of pins) p.note.style.visibility = "hidden";
    const ctx = await context();
    pending = { kind: "send", text: message(ctx, notes), context: ctx, notes };
  }

  function cancel() { pending = { kind: "cancel" }; stop(); }

  function stop() {
    cancelAnimationFrame(raf);
    if (root) root.remove();
    root = shadow = catcher = hover = bar = null;
    pins = []; editing = null; mode = "pin";
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", guard, true);
    window.removeEventListener("keypress", guard, true);
  }

  // Keys typed into a note are the note's: stopped before any of the page's
  // listeners (Storybook's M, F, S... shortcuts) hear them, while the letters
  // still go in, as that's the key's default.
  function guard(e) {
    if (root && e.composedPath().includes(root)) e.stopImmediatePropagation();
  }

  function onKey(e) {
    if (root && e.composedPath().includes(root)) {
      e.stopImmediatePropagation();
      if (editing && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); finishEdit(); }
      if (editing && e.key === "Escape") { e.preventDefault(); if (!editing.text) editing.area.value = ""; finishEdit(); }
      return;
    }
    if (editing) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); mode = mode === "pin" ? "page" : "pin"; refresh(); }
  }

  function start() {
    if (root) return;
    pending = null;
    root = h("div");
    root.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    shadow = root.attachShadow({ mode: "open" });
    const style = h("style", null, css);
    catcher = h("div", "catcher");
    hover = h("div", "hover");
    bar = h("div", "bar");
    const btn = (cls, text, title, fn) => {
      const b = h("button", cls, text);
      b.title = title;
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    bar.append(
      btn("pinmode", "Pin", "Click anything on the page to pin a note to it", () => { finishEdit(); mode = "pin"; refresh(); }),
      btn("pagemode", "Use page", "Click through the page as usual; your pins stay (Esc switches)", () => { finishEdit(); mode = "page"; refresh(); }),
      h("span", "sep"),
      btn("cancel", "Cancel", "Drop these pins", cancel),
      btn("send", "Send", "Put these notes and a picture of the page in the message box", () => { void send(); }),
    );
    catcher.addEventListener("mousemove", (e) => {
      catcher.style.pointerEvents = "none"; root.style.pointerEvents = "none";
      const { el, frames } = deepAt(e.clientX, e.clientY);
      catcher.style.pointerEvents = ""; root.style.pointerEvents = "";
      if (!el) { hover.style.display = "none"; return; }
      const b = boxOf(el, frames);
      Object.assign(hover.style, { display: "block", left: b.x + "px", top: b.y + "px", width: b.w + "px", height: b.h + "px" });
    });
    // The click mustn't move the focus into the page, away from the note.
    catcher.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    catcher.addEventListener("mouseleave", () => { hover.style.display = "none"; });
    catcher.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (editing) { finishEdit(); return; }
      pinAt(e.clientX, e.clientY);
    });
    shadow.append(style, catcher, hover, bar);
    document.documentElement.append(root);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", guard, true);
    window.addEventListener("keypress", guard, true);
    refresh();
    place();
  }

  window.__tbPins = {
    start,
    stop,
    send: () => { void send(); },
    active: () => !!root,
    // A pin with its note at (x, y) of the page, as a click and typing make
    // one (the specs' way in: features/steps/web-panels.steps.ts).
    pin: (x, y, text) => {
      if (!root) return false;
      pinAt(x, y);
      if (!editing) return false;
      editing.area.value = text;
      finishEdit();
      return true;
    },
    // What's happened since last asked, once: a send's notes, a cancel, or
    // nothing (and whether it's still up, so a page that moved on is seen).
    take: () => {
      const p = pending;
      pending = null;
      return p || { kind: root ? "open" : "gone" };
    },
  };
})();

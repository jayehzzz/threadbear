// The buttons and panels a thread gets from plugins (docs/protocol/plugins.md):
// what's on for its project, a panel's rows from the plugin's script, and
// the badge, summary and showing that come with them. They go in the thread's
// summary as Actions and Panels like a patch's, so every app draws them
// already (runner/patches.ts adds them).
import fs from 'node:fs';
import path from 'node:path';
import type { ActivePluginUi } from './agent-plugins.ts';
import type { Logger } from './log.ts';
import { realpath, repoTop } from './module-scan.ts';
import { badgeCount, isInside, panelItem, projectRoots, summaryText, type PanelRender, type PatchSet } from './patches.ts';
import { isLocalPath } from './platform.ts';
import { engineProblem, PluginReadError, type PluginEngine } from './plugin-engine.ts';
import { gitAnswer, runWords } from './plugin-host.ts';
import { mainProject, projectHas, repoCheckouts } from './plugin-projects.ts';
import { commandLine, LIVE_MIN_MS, namesOwnFile, needsProject, PLUGIN_FEATURES, portIsRead, shownLine, type PluginContribution } from './plugin-ui.ts';
import type { Action, Hook, Panel, PanelItem } from './protocol.ts';
import { untrustedGit } from './safe-git.ts';
import { globMatch, pathMatch } from './plugin-words.ts';
import { folderHolding } from './worktree-json.ts';

const ITEMS_KEPT = 200;
const ANSWERS_KEPT = 500;
// What commands printed, kept for the next read to use: over this many
// characters the oldest go, and one this big on its own isn't kept.
const OUTPUT_CHARS_KEPT = 8 * 1024 * 1024;
// A read that failed isn't tried again by itself for this long at least.
const FAILED_MS = 60_000;
// Live reads going at once: threads in a hundred worktrees each have their own.
const LIVE_AT_ONCE = 2;
// How long after a button becomes something else a press of it is taken for
// one of what it was: a press says only which button, and an app on a slow
// line may not have drawn the new one.
const JUST_CHANGED_MS = 5_000;
// How long matching a turn's files may take, over every plugin's patterns.
const MATCH_MS = 200;

export type PluginThread = {
  id: string;
  cwd: string;
  title: string;
  projects: string[];
  /** Its Threadbear projects' folders: a plugin on for one of those is on here too, and runs there. */
  folders?: string[];
  /** In the inbox: live panels are read by themselves. */
  live: boolean;
  /** Whether its agent has Full access now, asked again as each command is about to run: below it, none of a plugin's runs here by itself. */
  full: () => boolean;
  /** The afterTurns waiting for a press, by id, as they were when the turn set them off. */
  waiting?: ReadonlyMap<string, PluginCheck>;
};
type InThread = Omit<PluginThread, 'live' | 'full'>;
/** A plugin's afterTurn, as it runs in one thread's checkout. */
export type PluginCheck = { id: string; title: string; patch: string; plugin: string; command: string; edited?: string[]; tell: Hook['tell']; cwd: string };
// One thing a plugin gives a thread, and the folder it's on for: the thread's own, or one of its projects'.
type Given = { plugin: ActivePluginUi; c: PluginContribution; cwd: string };
// A read that's going, and whether anyone opened the panel meanwhile.
type Reading = { answer: Promise<Answer>; opened: boolean };
type Output = { at: number; out: string };
// A command that's going, stopped once nobody waits for it.
type Running = { output: Promise<Output>; stop: AbortController; waiting: number; current: boolean };

// `at` for what was read before a press that may have changed it: old whatever the time.
const OVERTAKEN = -Infinity;
type Answer = { at: number; items: PanelItem[]; badge?: number; summary?: string; port?: number; show: boolean; error?: string };

export type PluginPanelsDeps = {
  plugins: { activeUi(): ActivePluginUi[]; stillOn(id: string, digest: string, cwd: string, picked?: boolean): boolean; noteRead(id: string, problem: string | undefined): void };
  engine: Pick<PluginEngine, 'read' | 'stop'>;
  log: Logger;
  /** What a live read changed shows in this folder's threads. */
  changed: (cwd: string) => void;
  now?: () => number;
  platform?: NodeJS.Platform;
};

const patchOf = (p: ActivePluginUi) => `plugin:${p.id}`;
const itemId = (p: ActivePluginUi, c: PluginContribution) => `plugin.${p.id}.${c.id}`;

const checkOf = (p: ActivePluginUi, c: PluginContribution, cwd: string): PluginCheck => ({ id: itemId(p, c), title: c.title, patch: patchOf(p), plugin: p.name, command: commandLine(c.run!), ...(c.edited ? { edited: c.edited } : {}), tell: c.tell!, cwd });
// How old an answer of something `live` gets before it's read again.
const often = (c: PluginContribution, had: Answer | undefined) => Math.max(LIVE_MIN_MS, c.read!.cacheMs, had?.error ? FAILED_MS : 0);
// Whether a kept answer's key, or a kept output's, is this plugin's here.
const isFor = (key: string, id: string, cwd: string) => key.startsWith(`${JSON.stringify([id, cwd]).slice(0, -1)},`);
const same = (a: PluginCheck | undefined, b: PluginCheck | undefined) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

export class PluginPanels {
  private readonly deps: PluginPanelsDeps;
  private answers = new Map<string, Answer>();
  private reading = new Map<string, Reading>();
  private outputs = new Map<string, Output>();
  private running = new Map<string, Running>();
  private liveNow = 0;
  // The folders whose live reads are waiting for one of those to end.
  private held = new Set<string>();
  private buttons = new Map<string, { is: string; since: number }>();

  constructor(deps: PluginPanelsDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * The folders a thread has plugins from: its own, then its projects'. One in
   * the repo it has a worktree of is the worktree's copy, as for patches.
   */
  places(t: Pick<InThread, 'cwd' | 'folders'>): string[] {
    const others = (t.folders ?? []).filter((f) => path.isAbsolute(f) && isLocalPath(f)).map((folder) => ({ folder, projectId: '' }));
    return [t.cwd, ...projectRoots(t.cwd, others).map((r) => r.folder)];
  }

  // What the plugins on for the thread's folder give it, then those on for
  // its projects' folders, as patches do: a thread about Bruce has Bruce's
  // panel wherever it works. Each once, from the first folder that has it.
  private here(t: Pick<InThread, 'cwd' | 'folders'>): Given[] {
    const active = this.deps.plugins.activeUi();
    if (!active.length) return [];
    const platform = this.deps.platform ?? process.platform;
    const names = new Map<string, string[]>();
    const atTop = (cwd: string) => {
      let had = names.get(cwd);
      if (had) return had;
      try {
        had = fs.readdirSync(repoTop(realpath(cwd)));
      } catch {
        had = [];
      }
      names.set(cwd, had);
      return had;
    };
    const places = this.places(t);
    const out: Given[] = [];
    for (const plugin of active) {
      const on = places.filter((cwd) => (plugin.everywhere ? !needsProject(plugin.ui) : projectHas(plugin.projects, cwd)));
      if (!on.length) continue;
      for (const c of plugin.ui.contributions) {
        if (c.off || (c.platform && !c.platform.includes(platform))) continue;
        // A turn's changes are to the thread's own checkout.
        const cwd = on.find((at) => (c.kind !== 'afterTurn' || at === t.cwd) && (!c.files || atTop(at).some((n) => c.files!.some((g) => globMatch(g, n)))));
        if (cwd !== undefined) out.push({ plugin, c, cwd });
      }
    }
    return out;
  }

  /**
   * What the thread gets from plugins that takes the place of a patch's, by the
   * patch's own ids for it, and where the plugin is: only that repo's patches
   * (or the ones it's beside) are its to replace. Not by one whose script
   * can't run on this computer.
   */
  replaced(t: InThread): { item: string; dir: string }[] {
    const unread = engineProblem() !== undefined;
    return this.here(t).flatMap(({ plugin, c }) => (c.read && unread ? [] : (c.replaces ?? []).map((item) => ({ item, dir: plugin.dir }))));
  }

  /** What the thread gets now. A live panel's badge and the rest are from its last read, and a new one starts when that's old. */
  forThread(t: PluginThread): { panels: Panel[]; actions: Action[]; live: boolean } {
    const panels: Panel[] = [];
    const fixed: Action[] = [];
    // After the rest, so that one coming or going moves none of those from
    // under a pointer.
    const comeAndGo: Action[] = [];
    let live = false;
    for (const { plugin, c, cwd } of this.here(t)) {
      const at = { ...t, cwd };
      const base = { id: itemId(plugin, c), title: c.title, patch: patchOf(plugin), ...(c.icon ? { icon: c.icon } : {}), ...(c.picture ? { iconFile: path.join(plugin.root, c.picture) } : {}), ...(c.note ? { note: c.note } : {}) };
      const place = cwd === t.cwd ? {} : { folder: cwd };
      let had: Answer | undefined;
      if (c.read) {
        had = this.answers.get(this.key(plugin, c, at));
        if (c.read.live) {
          live = true;
          this.readByItself(plugin, c, at, had);
        }
        if (c.kind === 'button') {
          const there = this.there(plugin, c, at, had);
          this.noteButton(plugin, c, at, there);
          if (!there) continue;
        } else if (had && !had.show) continue;
      }
      const says = { ...(had?.badge ? { badge: had.badge } : {}), ...(c.kind === 'panel' && had?.summary ? { summary: had.summary } : {}) };
      if (c.kind === 'button') {
        if (!c.read) this.noteButton(plugin, c, at);
        const button = { ...base, ...place, ...says };
        const actions = c.read ? comeAndGo : fixed;
        if (c.prompt !== undefined) actions.push({ ...button, kind: 'prompt', prompt: c.prompt });
        else if (c.url !== undefined) actions.push({ ...button, kind: 'url', url: c.url });
        else if (c.run) actions.push({ ...button, kind: 'command', command: commandLine(c.run) });
      } else if (c.kind === 'afterTurn') {
        // Only the one the turn set off: not a newer version's, or one in
        // a checkout the thread has moved to since.
        const waits = t.waiting?.get(base.id);
        if (!waits || !same(waits, this.check(t, base.id))) continue;
        this.noteButton(plugin, c, at);
        fixed.push({ ...base, note: c.note ?? "Checks the agent's last changes. It's waiting for you to press it.", kind: 'command', command: commandLine(c.run!) });
      } else if (c.url !== undefined) {
        const url = c.url.replaceAll('{threadId}', encodeURIComponent(t.id));
        if (!portIsRead(url)) panels.push({ ...base, kind: 'url', url, ...says });
        else if (had?.port) panels.push({ ...base, kind: 'url', url: url.replace('{port}', String(had.port)), ...says });
      } else if (c.read) {
        panels.push({ ...base, kind: 'list', ...says });
      }
    }
    return { panels, actions: [...fixed, ...comeAndGo], live };
  }

  // Whether its scripts may be read here with nobody having opened anything,
  // asked again as each goes on.
  // What a command runs is whatever the project's files say, and an agent
  // that asks first may have written those: there, only opening the panel
  // runs one. On Windows git is read where it is, not from a copy of the
  // repo's settings (safe-git.ts), so one on everywhere waits for you to open
  // it in a project you haven't picked.
  private byItself(plugin: ActivePluginUi, t: Pick<PluginThread, 'cwd' | 'full'>): () => boolean {
    const onWindows = (this.deps.platform ?? process.platform) === 'win32';
    return () => (t.full() || !Object.keys(plugin.ui.run).length) && !(onWindows && plugin.ui.git && !this.deps.plugins.stillOn(plugin.id, plugin.digest, t.cwd, true));
  }

  // Starts a read of something `live`, if what it said last is old.
  private readByItself(plugin: ActivePluginUi, c: PluginContribution, t: PluginThread, had: Answer | undefined): void {
    const itself = this.byItself(plugin, t);
    if (!t.live || !itself() || (had && this.now() - had.at < often(c, had)) || this.reading.has(this.key(plugin, c, t))) return;
    if (this.liveNow >= LIVE_AT_ONCE) return void this.held.add(t.cwd);
    this.liveNow++;
    this.read(plugin, c, t, itself).finally(() => this.liveNow--).then((a) => {
      const shows = (x?: Answer) => JSON.stringify([x?.badge, x?.summary, x?.port, c.kind === 'button' ? this.shown(x) : (x?.show ?? true)]);
      // One that had to wait starts now, not when its thread is next looked at.
      const next = this.held.values().next().value;
      if (next !== undefined) this.held.delete(next);
      if (a.at === OVERTAKEN || shows(a) !== shows(had) || next === t.cwd) this.deps.changed(t.cwd);
      if (next !== undefined && next !== t.cwd) this.deps.changed(next);
    }).catch((e) => this.deps.log.warn('a live read of a plugin went wrong', { plugin: plugin.id, error: String(e) }));
  }

  /** Whether a button that depends on an answer is there by this one. */
  private shown(had: Answer | undefined): boolean {
    return had !== undefined && had.show && had.error === undefined;
  }

  // A button that depends on an answer isn't there without one, nor by an old
  // one nothing here will bring up to date.
  private there(plugin: ActivePluginUi, c: PluginContribution, t: PluginThread, had: Answer | undefined): boolean {
    return this.shown(had) && (this.now() - had!.at < often(c, had) || (t.live && this.byItself(plugin, t)()));
  }

  // `there`: whether one that comes and goes is there. As it comes, a press
  // may have meant what was in its place.
  // Since when a button has been what it is here, for this thread.
  private noteButton(p: ActivePluginUi, c: PluginContribution, t: InThread, there = true): number {
    // One that comes and goes can be there in one thread and not in another beside it.
    const id = JSON.stringify([itemId(p, c), t.cwd, ...(c.read ? [t.id] : [])]);
    const does = JSON.stringify([c.kind, c.title, c.prompt, c.url, c.run, c.tell, there]);
    // The thread can come to have it from another of its folders too.
    return Math.max(this.note(id, does), this.note(JSON.stringify([itemId(p, c), t.id]), t.cwd));
  }

  private note(id: string, is: string): number {
    let had = this.buttons.get(id);
    if (had?.is !== is) this.buttons.set(id, (had = { is, since: had ? this.now() : -Infinity }));
    return had.since;
  }

  /**
   * The checks a turn's edits set off (`edited`, whole or from the thread's
   * folder). They run at the top of its checkout, which is where their
   * patterns are from.
   */
  checksAfter(t: InThread, edited: Iterable<string>): PluginCheck[] {
    const here = this.here(t).filter(({ c }) => c.kind === 'afterTurn');
    if (!here.length) return [];
    const cwd = repoTop(realpath(t.cwd));
    // Out of time, the rest count as changed: a check runs that needn't have,
    // rather than a plugin's patterns or a huge turn holding the runner up.
    // Not with none found here, as a check is on in projects no agent's been in.
    const until = performance.now() + MATCH_MS;
    const late = () => performance.now() > until;
    const files: string[] = [];
    for (const e of edited) {
      if (late()) break;
      const rel = path.relative(cwd, realpath(path.resolve(t.cwd, e)));
      if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) files.push(rel.split(path.sep).join('/'));
    }
    const changed = (globs: string[]) => (late() && files.length > 0) || files.some((f) => globs.some((g) => late() || pathMatch(g, f)));
    return here.filter(({ plugin, c }) => !this.ownFile(plugin, c.run!, cwd) && (!c.edited || changed(c.edited))).map(({ plugin, c }) => checkOf(plugin, c, cwd));
  }

  /** Whether a check still is what it was, just before it runs. */
  stands(t: InThread, check: PluginCheck): boolean {
    return same(this.check(t, check.id), check);
  }

  /** The check with this id, if the thread has it and it names none of the plugin's own files. */
  check(t: InThread, id: string): PluginCheck | undefined {
    const found = this.find(t, id);
    if (found?.c.kind !== 'afterTurn') return undefined;
    const cwd = repoTop(realpath(t.cwd));
    return this.ownFile(found.plugin, found.c.run!, cwd) ? undefined : checkOf(found.plugin, found.c, cwd);
  }

  private find(t: InThread, id: string): Given | undefined {
    return this.here(t).find(({ plugin, c }) => itemId(plugin, c) === id);
  }

  has(panelId: string): boolean {
    return panelId.startsWith('plugin.');
  }

  /** Whether opening this panel can run a command. */
  runsCommands(t: InThread, panelId: string): boolean {
    const found = this.find(t, panelId);
    return Boolean(found?.c.read && found.c.url === undefined && Object.keys(found.plugin.ui.run).length);
  }

  /** Whether an action it gave still stands, as its thread's list can be some seconds old when it's pressed. */
  gives(t: PluginThread, action: Action): boolean {
    const found = this.find(t, action.id);
    if (!found || (action.folder ?? t.cwd) !== found.cwd) return false;
    const { plugin, c, cwd } = found;
    const at = { ...t, cwd };
    const there = !c.read || this.there(plugin, c, at, this.answers.get(this.key(plugin, c, at)));
    if (this.now() - this.noteButton(plugin, c, at, there) < JUST_CHANGED_MS || !there) return false;
    if (c.kind === 'afterTurn') return same(t.waiting?.get(action.id), this.check(t, action.id));
    if (action.kind === 'command') return c.run !== undefined && commandLine(c.run) === action.command && !this.ownFile(plugin, c.run, cwd);
    return action.kind === 'prompt' ? c.prompt === action.prompt : c.url === action.url;
  }

  /** A panel opened: its rows, read now unless there's a fresh answer. */
  async render(from: InThread, panelId: string): Promise<PanelRender | undefined> {
    const found = this.find(from, panelId);
    if (!found?.c.read || found.c.kind !== 'panel' || found.c.url !== undefined) return undefined;
    const t = { ...from, cwd: found.cwd };
    const had = this.answers.get(this.key(found.plugin, found.c, t));
    const fresh = had && !had.error && this.now() - had.at < found.c.read.cacheMs;
    const a = fresh ? { ...had, items: had.items.map(stillThere) } : await this.read(found.plugin, found.c, t);
    // Turned off, or changed, while it was being read.
    if (!this.deps.plugins.stillOn(found.plugin.id, found.plugin.digest, t.cwd)) return { note: 'This plugin was turned off or updated. Open the panel again.' };
    return a.error ? { note: `Couldn't fill this panel: ${a.error}` } : { items: a.items, ...(a.items.length ? {} : { note: 'Nothing to show just now.' }) };
  }

  /** A command of this plugin's was pressed here: what it said before may not hold, so it's read again. */
  pressed(patch: string, cwd: string): void {
    const id = patch.slice('plugin:'.length);
    for (const k of this.outputs.keys()) if (isFor(k, id, cwd)) this.outputs.delete(k);
    // Kept to be shown until then.
    for (const [k, a] of this.answers) if (isFor(k, id, cwd)) this.answers.set(k, { ...a, at: OVERTAKEN });
    // And what's going since before the press may have looked before it: the
    // next to ask starts another.
    for (const k of this.reading.keys()) if (isFor(k, id, cwd)) this.reading.delete(k);
    for (const k of this.running.keys()) if (isFor(k, id, cwd)) this.running.delete(k);
  }

  // One answer per version, panel and folder, and per thread only for a
  // script that's told something about the thread.
  private key(p: ActivePluginUi, c: PluginContribution, t: InThread): string {
    return JSON.stringify([p.id, t.cwd, p.digest, c.id, ...(p.ui.thread.length ? [t.id, t.title, t.projects] : [])]);
  }

  // `itself`: it's read with nobody having opened it, for as long as that says
  // it may be.
  private read(p: ActivePluginUi, c: PluginContribution, t: InThread, itself?: () => boolean): Promise<Answer> {
    const key = this.key(p, c, t);
    const going = this.reading.get(key);
    if (going) {
      if (!itself) going.opened = true;
      return going.answer;
    }
    const reading = { opened: !itself } as Reading;
    const still = () => this.deps.plugins.stillOn(p.id, p.digest, t.cwd) && (reading.opened || itself!());
    reading.answer = this.readNow(p, c, t, still).then((a) => {
      if (this.reading.get(key) !== reading) return { ...a, at: OVERTAKEN };
      this.reading.delete(key);
      // Turned off meanwhile, or its thread asks first now: that isn't a read that failed.
      if (!still()) return a;
      this.answers.delete(key);
      this.answers.set(key, a);
      for (const k of this.answers.keys()) {
        if (this.answers.size <= ANSWERS_KEPT) break;
        this.answers.delete(k);
      }
      this.deps.plugins.noteRead(p.id, a.error);
      return a;
    });
    this.reading.set(key, reading);
    return reading.answer;
  }

  private async readNow(p: ActivePluginUi, c: PluginContribution, t: InThread, still: () => boolean): Promise<Answer> {
    let oldest = Infinity;
    try {
      const script = p.scripts.get(c.read!.script);
      if (script === undefined) throw new PluginReadError('its script is missing');
      const thread: Record<string, unknown> = {};
      if (p.ui.thread.includes('title')) thread.title = t.title;
      if (p.ui.thread.includes('projects')) thread.projects = t.projects;
      const { value } = await this.deps.engine.read({
        owner: `${p.id}@${p.digest}`,
        script,
        ctx: { panel: c.id, thread, features: PLUGIN_FEATURES },
        still,
        host: async (kind, arg, signal) => {
          const got = await this.answer(p, t.cwd, kind, arg, { signal, still, maxAge: c.read!.cacheMs, used: (at) => (oldest = Math.min(oldest, at)) });
          // Turned off while that ran: what it found isn't the script's to have.
          if (!still()) throw new Error('it was turned off');
          return got;
        },
      });
      const answer = await readAnswer(value, p.ui.links, t.cwd);
      // As old as what it was made from, or one read just before this would
      // have shown for up to twice as long as it said.
      return { at: Math.min(this.now(), oldest), ...answer };
    } catch (e) {
      const error = shownLine((e as Error)?.message, 300) ?? 'it failed';
      this.deps.log.info('a plugin panel could not be read', { plugin: p.id, panel: c.id, error });
      return { at: this.now(), items: [], show: true, error };
    }
  }

  // The gate: what a script asks for is looked up in the list you allowed,
  // here and now, never taken from what it says.
  private async answer(p: ActivePluginUi, cwd: string, kind: 'run' | 'git', arg: string, o: { signal: AbortSignal; still: () => boolean; maxAge: number; used: (at: number) => void }): Promise<unknown> {
    const { signal } = o;
    if (!o.still()) throw new Error('it was turned off');
    if (kind === 'git') {
      if (!p.ui.git) throw new Error("reading git isn't in its reach");
      return gitAnswer(arg, { cwd, signal });
    }
    const words = Object.hasOwn(p.ui.run, arg) ? p.ui.run[arg] : undefined;
    if (!words) throw new Error(`"${shownLine(arg, 40) ?? ''}" isn't a command in its reach`);
    const own = this.ownFile(p, words, cwd);
    if (own) throw new Error(`it runs ${own}, one of the plugin's own files`);
    // By version too: what one was allowed is no part of what another was.
    const { at, out } = await this.output(JSON.stringify([p.id, cwd, p.digest, arg]), words, cwd, o.maxAge, signal);
    o.used(at);
    return out;
  }

  // What a command printed, up to `maxAge` ago: an App Store panel, its badge
  // and the button for releasing it ask Apple once between them.
  private async output(key: string, words: string[], cwd: string, maxAge: number, signal: AbortSignal): Promise<Output> {
    if (signal.aborted) throw new Error('stopped');
    const had = this.outputs.get(key);
    if (had && this.now() - had.at < maxAge) return had;
    const going = this.running.get(key) ?? this.start(key, words, cwd);
    going.waiting++;
    let left: (() => void) | undefined;
    try {
      return await Promise.race([
        going.output,
        new Promise<never>((_, reject) => {
          left = () => reject(new Error('stopped'));
          signal.addEventListener('abort', left, { once: true });
        }),
      ]);
    } finally {
      if (left) signal.removeEventListener('abort', left);
      if (--going.waiting === 0) {
        if (this.running.get(key) === going) this.running.delete(key);
        going.stop.abort();
      }
    }
  }

  private start(key: string, words: string[], cwd: string): Running {
    const stop = new AbortController();
    const output = runWords(words, { cwd, signal: stop.signal }).finally(() => {
      going.current = this.running.get(key) === going;
      if (going.current) this.running.delete(key);
    }).then((out) => {
      const at = this.now();
      // Not one a press has overtaken.
      if (!going.current) return { at, out };
      this.outputs.delete(key);
      if (out.length <= OUTPUT_CHARS_KEPT / 4) this.outputs.set(key, { at, out });
      const size = ([k, o]: [string, Output]) => k.length + o.out.length;
      let kept = [...this.outputs].reduce((n, o) => n + size(o), 0);
      for (const o of this.outputs) {
        if (kept <= OUTPUT_CHARS_KEPT) break;
        this.outputs.delete(o[0]);
        kept -= size(o);
      }
      return { at, out };
    });
    // Everyone waiting hears of it; with nobody left it was stopped.
    output.catch(() => {});
    const going: Running = { output, stop, waiting: 0, current: true };
    this.running.set(key, going);
    return going;
  }

  // From here too, not only from where the plugin was added: a worktree has
  // the plugin's folder at a path of its own.
  private ownFile(p: ActivePluginUi, words: string[], cwd: string): string | undefined {
    const top = repoTop(realpath(cwd));
    const from = repoTop(realpath(p.dir));
    const rel = path.relative(from, realpath(p.dir));
    // One that's a whole repo is the top of that repo's worktrees, and nothing to another project.
    const there = rel ? !rel.startsWith('..') : mainProject(top) === mainProject(from);
    return namesOwnFile(words, cwd, [p.dir, p.root, ...(there ? [path.join(top, rel)] : [])]);
  }
}

/**
 * A thread's patches without what plugins on for it take over
 * (`PluginPanels.replaced`). A plugin's own neighbours only: a patch in the
 * same repo, whichever checkout of it the thread is in, or in the same
 * `.threadbear` folder where there's no repo, and for your home folder's.
 */
export function withoutReplaced(set: PatchSet, replaced: { item: string; dir: string }[]): PatchSet {
  if (!replaced.length) return set;
  const beside = (dir: string, file: string, home: boolean) => {
    const holds = realpath(folderHolding(file));
    const top = repoTop(holds);
    return !home && fs.existsSync(path.join(top, '.git')) ? projectHas([mainProject(top)], dir) : isInside(realpath(dir), path.join(holds, '.threadbear'));
  };
  const patches = new Map(set.patches.map((p) => [p.id, p]));
  const stays = (x: { id: string; patch: string }) => {
    const { id, file, source } = patches.get(x.patch) ?? {};
    if (!id || !file) return true;
    // By its file's name: one that shares it with another folder's goes by more here.
    const item = path.basename(file, path.extname(file)) + x.id.slice(id.length);
    return !replaced.some((r) => r.item === item && beside(r.dir, file, source === 'home'));
  };
  return { ...set, panels: set.panels.filter(stays), actions: set.actions.filter(stays), hooks: set.hooks.filter(stays) };
}

// As the disk spells it, links and capitals followed: nothing if it isn't there.
function trueName(file: string): string | undefined {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return undefined;
  }
}

// A row kept from before: a folder on the way to its file could be a link out by now.
function stillThere(item: PanelItem): PanelItem {
  if (item.path === undefined || trueName(item.path) === item.path) return item;
  const { path: _gone, ...rest } = item;
  return rest;
}

/** A script's answer, held to what a panel can have: every part of it is a stranger's. */
export async function readAnswer(value: unknown, links: string[], cwd: string): Promise<Omit<Answer, 'at'>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PluginReadError("its answer isn't an object with items");
  const v = value as Record<string, unknown>;
  if (v.items !== undefined && !Array.isArray(v.items)) throw new PluginReadError("its items aren't a list");
  let folders: string[] | undefined;
  const items: PanelItem[] = [];
  for (const raw of ((v.items as unknown[] | undefined) ?? []).slice(0, ITEMS_KEPT)) {
    const read = panelItem(raw);
    if (!read) continue;
    const { toggle: _toggle, url, path: file, icon, ...rest } = read;
    const item: PanelItem = { ...rest, title: shownLine(rest.title, 300) ?? '' };
    if (!item.title) continue;
    for (const [k, max] of [['detail', 2000], ['section', 80], ['trailing', 24]] as const) {
      const s = shownLine(item[k], max);
      if (s) item[k] = s;
      else delete item[k];
    }
    if (icon && /^[a-z0-9][a-z0-9.]{0,79}$/i.test(icon)) item.icon = icon;
    const page = url && allowedLink(url, links);
    if (page) item.url = page;
    // On Windows only looking at a network path sends that computer your login.
    if (file && path.isAbsolute(file) && isLocalPath(file)) {
      if (!folders) {
        const listed = await untrustedGit(cwd, ['worktree', 'list', '--porcelain'], { timeoutMs: 10_000 });
        folders = [repoTop(realpath(cwd)), ...repoCheckouts(cwd, listed.stdout).map((c) => c.path)].flatMap((f) => trueName(f) ?? []);
      }
      // One that's there: a link to nothing yet, or to what can't be read,
      // can't be told to stay inside.
      const real = trueName(file);
      if (real && shownLine(real, 4096) === real && folders.some((f) => isInside(real, f))) item.path = real;
    }
    items.push(item);
  }
  const badge = badgeCount(v.badge);
  const summary = summaryText(v.summary)?.split('\n').map((l) => shownLine(l, 120)).filter(Boolean).join('\n');
  return { items, ...(badge ? { badge } : {}), ...(summary ? { summary } : {}), ...(isPort(v.port) ? { port: v.port } : {}), show: v.show !== false };
}

// None of the ones a computer keeps for itself.
const isPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1024 && v <= 65535;

/** The link as it may be opened, or nothing: https to an allowed host, http to one allowed as "http://…", or either to this computer if "localhost" is. */
export function allowedLink(url: string, links: string[]): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.username || u.password) return undefined;
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (local) return (u.protocol === 'http:' || u.protocol === 'https:') && links.includes('localhost') ? u.href : undefined;
  if (u.protocol === 'http:') return links.includes(u.origin) ? u.href : undefined;
  return u.protocol === 'https:' && !u.port && links.includes(u.hostname.toLowerCase()) ? u.href : undefined;
}

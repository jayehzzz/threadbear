// Patches: reading a folder's patch set, trusting it, running its hooks, actions and live commands, and rendering its panels (patches.ts has the files).
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import { convexFolderFor, type ConvexKey, type ConvexDeployments, type ConvexLogin } from '../convex-keys.ts';
import type { Action, EventBody, Panel } from '../protocol.ts';
import { borrowedPanelId } from './buttons.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { Projects } from '../projects.ts';
import { threadEnv } from '../restart.ts';
import { paths } from '../config.ts';
import { isDirectory } from '../fsutil.ts';
import { inProtectedOutside, offDataVolume } from '../secrets-guard.ts';
import { checkReach, commandFiles, isPatchFile, type ClaudeVerdict } from '../patch-trust.ts';
import type { AgentWrite } from '../adapters/types.ts';
import { CLAUDE_PATCH_ID, claudeCommands, claudeOptions, settingsCommands, settingsNamedPaths, type ClaudeOptions } from '../claude-trust.ts';
import { canonicalPath, inPatchFolder, runsAsCodeByName, type CodeWrite } from '../code-writes.ts';
import type { PatchInfo } from '../protocol.ts';
import { plainLine, waitingWhy } from '../patch-changes.ts';
import { automaticTrust, isInside, EMPTY_PATCH_SET, PATCH_EXTENSIONS, patchDirs, projectRoots, hookApplies, loadPatchSet, applyLive, hasLive, projectPanels, renderListPanel, renderPanel, toggleListPanel, NoSwitches, runCommand, PATCH_SH_MAX_BYTES, type CommandOutcome, type LiveRunOptions, type PanelRender, type PatchSet, type PatchThread, type ProjectFolder, projectPatchFiles, worktreePatchFiles } from '../patches.ts';
import { realpath, repoTop } from '../module-scan.ts';
import { trustBoundEnv } from '../script-trust.ts';
import { plainShell } from '../system-tools.ts';
import { clicksOnly } from '../platform.ts';
import { folderHolding, isWorktreeJson, parseWorktreeJson, readWorktreeJsonBytes } from '../worktree-json.ts';
import { withoutReplaced, type PluginCheck, type PluginThread } from '../plugin-panels.ts';
import { liveCommandEnv } from '../shell-allowlist.ts';
import { SCAN_SHOWN_MS, codeOfUnhashedPatch, commandShown, type CodeScan, type UnsureWhy } from '../unhashed-scan.ts';
import type { EditsAsk } from '../trust-off-thread.ts';
import fs from '../trusted-fs.ts';
import os from 'node:os';
import path from 'node:path';
import type { ThreadState, Turn } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { FOLDER_CACHE_MS, HOOK_TELL_CHARS, HOOK_TELL_LIMIT, LIVE_POLL_MS, LIVE_SHARE_MS, PATCHES_TTL_MS } from './timings.ts';
import { runningSession } from '../cli-session.ts';
import { safeStart } from '../safe-cut.ts';

// One command after a turn, from a patch's hook or a plugin's check. `problem`
// is asked just before it runs: why it mustn't (empty: nothing to say).
type AfterTurn = Pick<PluginCheck, 'id' | 'title' | 'patch' | 'command' | 'tell' | 'cwd'> & {
  from: string;
  problem: () => string | undefined;
  how: () => { command: string; env: NodeJS.ProcessEnv; shell: string[] | undefined };
};

// The files in a Claude login's folder that hold its user settings.
const LOGIN_SETTINGS = /^(settings(\..*)?\.json|\.claude\.json)$/i;

// Credentials a note could carry: a URL's user and password, `key=value`
// for a word like token, and long runs that look like a key.
function redact(text: string): string {
  return text
    .replace(/:\/\/[^\s/@]*@/g, '://...@')
    .replace(/((?:token|key|secret|pass|auth)[\w-]*=)[^\s&`'"]+/gi, '$1...')
    .replace(/(?<![\w/.-])[A-Za-z0-9_+-]{32,}(?![\w/.-])/g, '...');
}

// What's said in the thread and Patches when a patch makes every edit ask.
function editsAskText(patch: string, why: UnsureWhy | undefined): string {
  return redact(editsAskWords(patch, why));
}

function editsAskWords(patch: string, why: UnsureWhy | undefined): string {
  const home = os.homedir();
  const name = patch.startsWith(home + path.sep) ? `~${patch.slice(home.length)}` : patch;
  const head = `Ask and Auto threads ask before every file edit while ${name} is loaded`;
  if (!why) return `${head}, as Threadbear can't tell what it runs.`;
  const real = (f: string) => canonicalPath(f).toLowerCase();
  const where = real(why.file) !== real(patch) ? ` in ${path.basename(why.file)}` : '';
  const line = why.line ? ` (line ${why.line}${where})` : where ? ` (${where.slice(1)})` : '';
  const problem = why.problem
    .trim()
    .replace(/^the command (line \d+ )?/, '')
    .replace(/,? which patch trust can't follow\.?$/, '')
    .replace(/\.$/, '');
  if (!why.command) return `${head}: ${problem}${line}.${why.fix ? ` ${why.fix}` : ''}`;
  const shown = commandShown(why.command);
  return `${head}: Threadbear can't follow \`${shown}\`${line}, as it ${problem}. ${EDITS_ASK_FIX}`;
}


const EDITS_ASK_FIX = "Write the command as plain text, or build it only from constants in the file (like `node ${join(import.meta.dirname, 'x.mjs')}`), so Threadbear can see what it runs.";

export const patchesPart = {
  // The thread as a patch's functions see it (PatchThread).
  patchThread(this: Runner, rec: ThreadRecord): PatchThread {
    return this.projects?.patchThread(rec) ?? { title: rec.title, projects: [] };
  },

  // What the thread's folder gives it (see Runtime.patches): the last set
  // read, with a fresh read started when it's stale.
  patchSet(this: Runner, st: ThreadState): PatchSet {
    const { rec, rt } = st;
    const now = this.clock.now();
    const folders = this.projects?.foldersFor(rec) ?? [];
    // A mode change can change what the folder's Claude settings wait on.
    // The title and projects too, which a patch's `when` can look at
    // (PatchThread): a rename or joining a project reads them again.
    const key = JSON.stringify([rec.cwd, folders, rec.provider === 'claude' && claudeOptions(rec).grants, this.patchThread(rec)]);
    if (rt.patches && rt.patches.cwd === rec.cwd && rt.patches.key !== key) {
      // Same folder, different projects: keep showing what there is while
      // the new set loads, rather than flashing the panels away.
      rt.patches.key = key;
      rt.patches.at = -Infinity;
    }
    if (!rt.patches || rt.patches.cwd !== rec.cwd) {
      // A thread moved to another folder looks at it afresh, rather than
      // through what was read a few seconds ago (rare, unlike startup).
      if (rt.patches) this.forgetFolders();
      // The built-in panels straight away; the files follow.
      let panels: PatchSet['panels'] = [];
      try {
        panels = projectPanels(rec.cwd, this.panelsRoot, folders, this.folderCache);
      } catch (e) {
        this.log.warn('could not read the folder for panels', { threadId: rec.id, cwd: rec.cwd, error: String(e) });
      }
      const set = { ...EMPTY_PATCH_SET, panels };
      rt.patches = { cwd: rec.cwd, key, at: now, base: set, set, refreshing: false, loaded: false };
      void this.refreshPatches(st);
    } else if (!rt.patches.refreshing && now - rt.patches.at > PATCHES_TTL_MS) {
      void this.refreshPatches(st);
    }
    return rt.patches.set;
  },

  // Loads patches on demand when a client opens a thread whose patches were
  // deferred (archived threads skipped by list()). Pushes a fresh summary right
  // away if synchronous built-in panels appear before refreshPatches finishes.
  warmPatches(this: Runner, st: ThreadState): void {
    const had = Boolean(st.rt.patches);
    const set = this.patchSet(st);
    if (!had && (set.panels.length || set.actions.length || set.patches.length)) this.markSummaryDirty(st);
  },

  // Reads the folder's patches again; a change sends a new summary, and a
  // patch file that has appeared or broken since the last read is said in
  // the transcript (not on the first read, which would say it at startup).
  refreshPatches(this: Runner, st: ThreadState): Promise<void> {
    // Only a call that starts the read keeps it: one made while a read runs
    // (a live poll) gets back a finished promise, which would leave
    // threadPatchesIdle spinning on it. readPatches marks the entry
    // refreshing before its first await.
    const started = st.rt.patches && !st.rt.patches.refreshing ? st.rt.patches : undefined;
    // Every caller leaves it to run, so a failure after its loads (an event
    // append on a full disk) is a warning here, not an unhandled rejection.
    const read = this.readPatches(st).catch((e: unknown) => this.log.warn('could not finish reading the patches', { threadId: st.rec.id, error: String(e) }));
    if (started?.refreshing) started.read = read;
    this.patchReads.add(read);
    void read.finally(() => this.patchReads.delete(read));
    return read;
  },

  // Resolves once no thread's patches are being read. For tests: the
  // reads go to the disk asynchronously, so a tick or two isn't enough.
  async patchesIdle(this: Runner): Promise<void> {
    while (this.patchReads.size) await Promise.allSettled([...this.patchReads]);
  },

  // Resolves once this thread's patches are read, including a read asked
  // for again while one ran. What patches.trust and a panel button wait on:
  // patchesIdle waits for every thread's, and with many threads polling
  // live state or slow to read there may never be a moment with none
  // (patches.trust timed out at 120 seconds, 22 Nov).
  async threadPatchesIdle(this: Runner, st: ThreadState): Promise<void> {
    let last: Promise<void> | undefined;
    for (let e = st.rt.patches; e?.refreshing && e.read; e = st.rt.patches) {
      // Never spin on a read already waited for: give the loop a turn.
      if (e.read === last) await new Promise((r) => setImmediate(r));
      last = e.read;
      await e.read.catch(() => {});
    }
  },

  async readPatches(this: Runner, st: ThreadState): Promise<void> {
    const { rec, rt } = st;
    const entry = rt.patches;
    if (!entry || entry.refreshing) return;
    // A box's save holds the thread: its patches' functions (and the live
    // commands they run) wait, as they could write behind the save's copy.
    if (rt.holds?.has('save')) return;
    entry.refreshing = true;
    const cwd = rec.cwd;
    const key = entry.key;
    let base: PatchSet;
    let set: PatchSet;
    let pluginsLive = false;
    try {
      base = await this.loadSharedPatchSet(cwd, this.projects?.foldersFor(rec) ?? [], this.projects?.allFolders() ?? []);
      // Claude threads only: a Codex thread doesn't read them.
      const claude = rec.provider === 'claude' ? await this.claudePatchInfo(cwd, claudeOptions(rec)) : undefined;
      if (claude) base = { ...base, patches: [...base.patches, claude] };
      base = await this.withEditsAsk(base, cwd);
      // `base` keeps what a plugin takes over: the patch still gives it.
      set = await applyLive(this.withoutPluginParts(st, base), { cwd, threadId: rec.id, thread: this.patchThread(rec), run: (command, dir, opts) => this.runLiveCommand(rec.id, command, dir, opts), verify: (file, hash) => this.patchTrust.verify(file, hash), outside: (command, dir, all) => this.patchTrust.outsideProblem?.(command, dir, all) });
      const plugins = this.pluginsFor(st);
      if (plugins?.panels.length || plugins?.actions.length) set = { ...set, panels: [...set.panels, ...plugins.panels], actions: [...set.actions, ...plugins.actions] };
      pluginsLive = plugins?.live ?? false;
      const pressesBefore = entry.presses ?? 0;
      const borrowed = await this.borrowedPanelSet(st);
      if (borrowed.length) set = { ...set, panels: [...set.panels, ...borrowed] };
      // One a press put in the set while this read ran (showPanelButton)
      // stays as the press read it: this read may have looked before it.
      // The read asked for again by that press brings it properly.
      const pressed = new Set(this.borrowedPanels(st).map((b) => borrowedPanelId(b.cwd, b.panelId)));
      const since = new Map(entry.set.panels.filter((x) => x.from && pressed.has(x.id) && (entry.pressed?.get(x.id) ?? 0) > pressesBefore).map((x) => [x.id, x]));
      if (since.size) {
        const panels = set.panels.map((y) => since.get(y.id) ?? y);
        for (const x of since.values()) if (!panels.some((y) => y.id === x.id)) panels.push(x);
        set = { ...set, panels };
      }
    } catch (e) {
      this.log.warn('could not read the folder for patches', { threadId: rec.id, cwd, error: String(e) });
      base = entry.base;
      set = entry.set;
    }
    entry.refreshing = false;
    entry.at = this.clock.now();
    // Asked for again while this read ran (rereadPatches): it may be stale.
    if (entry.again) {
      entry.again = false;
      entry.at = -Infinity;
      if (rt.patches === entry && !rt.deleted) void this.refreshPatches(st);
    }
    // The folder moved on meanwhile: the next summary starts over.
    if (rt.patches !== entry || rec.cwd !== cwd || rt.deleted) return;
    // The projects changed meanwhile: read again.
    if (entry.key !== key) {
      entry.at = -Infinity;
      this.markSummaryDirty(st);
      return;
    }
    // What the files give is said in the transcript; live state (a chip
    // coming and going) only moves the summary, never thread.json.
    if (entry.loaded && JSON.stringify(entry.base) !== JSON.stringify(base)) this.notePatchChanges(st, entry.base, base);
    const changed = JSON.stringify(entry.set) !== JSON.stringify(set);
    entry.base = base;
    entry.set = set;
    entry.live = hasLive(base) || pluginsLive;
    entry.loaded = true;
    if (changed) this.markSummaryDirty(st);
    if (entry.live) this.armLivePoll();
  },

  // What plugins on for this folder's project add (plugin-panels.ts). Never
  // takes the folder's patches down with it.
  pluginsFor(this: Runner, st: ThreadState): { panels: Panel[]; actions: Action[]; live: boolean } | undefined {
    if (!this.pluginPanels) return undefined;
    try {
      return this.pluginPanels.forThread(this.pluginThreadNow(st));
    } catch (e) {
      this.log.warn('could not read what plugins add', { threadId: st.rec.id, error: String(e) });
      return undefined;
    }
  },

  withoutPluginParts(this: Runner, st: ThreadState, base: PatchSet): PatchSet {
    if (!this.pluginPanels) return base;
    try {
      return withoutReplaced(base, this.pluginPanels.replaced(this.pluginThread(st)));
    } catch (e) {
      this.log.warn('could not read what plugins take over', { threadId: st.rec.id, error: String(e) });
      return base;
    }
  },

  // Whose repos may suggest plugins. A project's too: a repo you're between
  // threads in is still one of yours.
  suggestingFolders(this: Runner): string[] {
    const open = [...this.threads.values()].filter((st) => !st.rt.deleted && !st.rec.archivedAt);
    return [...open.map((st) => st.rec.cwd), ...(this.projects?.allFolders() ?? [])];
  },

  // The thread as a plugin may be told of it.
  pluginThreadNow(this: Runner, st: ThreadState): PluginThread {
    return { ...this.pluginThread(st), live: this.bucket(st.rec) === 'inbox', full: () => this.modeOf(st.rec) === 'full' };
  },

  pluginThread(this: Runner, { rec, rt }: ThreadState): Omit<PluginThread, 'live' | 'full'> {
    return { id: rec.id, cwd: rec.cwd, title: rec.title, projects: this.patchThread(rec).projects.map((p) => p.title), folders: (this.projects?.foldersFor(rec) ?? []).map((f) => f.folder), ...(rt.waitingChecks ? { waiting: rt.waitingChecks } : {}) };
  },

  // A plugin's live panel says something new: the folder's threads read it,
  // and the inbox's that have the folder through a project.
  rereadPluginPanels(this: Runner, folder: string): void {
    for (const st of this.threads.values()) {
      if (st.rt.deleted || !st.rt.patches) continue;
      if (st.rec.cwd === folder || (this.bucket(st.rec) === 'inbox' && this.pluginPanels?.places(this.pluginThread(st)).includes(folder))) this.rereadPatches(st);
    }
  },

  // Panel buttons' panels (docs/protocol/events.md, "Reply buttons"): each pressed
  // one's panel as a thread in its folder has it, its badge and summary run
  // there (a patch's server starts from them), under an id of its own and
  // with `{threadId}` left empty: the thread beside it isn't one of that
  // folder's, so the page shouldn't take it for one (the YouTube page then
  // offers its own threads to ask in). One that has gone is left out.
  async borrowedPanelSet(this: Runner, st: ThreadState): Promise<Panel[]> {
    const out: Panel[] = [];
    for (const { cwd, panelId } of this.borrowedPanels(st)) {
      const panel = await this.borrowedPanel(st, cwd, panelId);
      if (panel) out.push(panel);
    }
    return out;
  },

  // One of them, as borrowedPanelSet has it: on its own, a press shows it
  // without waiting for the rest of the thread's patches (showPanelButton).
  async borrowedPanel(this: Runner, st: ThreadState, cwd: string, panelId: string): Promise<Panel | undefined> {
    const shown = await this.folderPanelLive(st, cwd, panelId);
    return shown && { ...shown, id: borrowedPanelId(cwd, panelId), from: cwd, ...(shown.url ? { url: shown.url.replaceAll('{threadId}', '') } : {}) };
  },

  // A folder's web panel as add_button found it (folderPanel), with its
  // live state run in that folder for this thread: its badge and summary,
  // and its `when`, which can hide it (undefined then, or when it's gone).
  async folderPanelLive(this: Runner, st: ThreadState, cwd: string, panelId: string): Promise<Panel | undefined> {
    const { rec } = st;
    try {
      if (!isDirectory(cwd)) return undefined;
      const theirs = await this.loadSharedPatchSet(cwd, [], this.projects?.allFolders() ?? []);
      const panel = theirs.panels.find((p) => p.id === panelId && p.kind === 'url');
      if (!panel) return undefined;
      const one = { ...EMPTY_PATCH_SET, panels: [panel], patches: theirs.patches.filter((p) => p.id === panel.patch) };
      const live = await applyLive(one, { cwd, threadId: rec.id, thread: this.patchThread(rec), run: (command, dir, opts) => this.runLiveCommand(rec.id, command, dir, opts), verify: (file, hash) => this.patchTrust.verify(file, hash), outside: (command, dir, all) => this.patchTrust.outsideProblem?.(command, dir, all) });
      return live.panels[0];
    } catch (e) {
      this.log.warn('could not read a panel button\'s panel', { threadId: rec.id, cwd, error: String(e) });
      return undefined;
    }
  },

  // Puts a pressed panel button's panel among the thread's own now, with
  // the badge and summary it was just read with, until the next read of
  // the thread's patches brings it (with whatever else changed).
  addBorrowedPanel(this: Runner, st: ThreadState, panel: Panel): void {
    const entry = st.rt.patches;
    if (!entry) return;
    entry.presses = (entry.presses ?? 0) + 1;
    (entry.pressed ??= new Map()).set(panel.id, entry.presses);
    const panels = entry.set.panels.some((p) => p.id === panel.id) ? entry.set.panels.map((p) => (p.id === panel.id ? panel : p)) : [...entry.set.panels, panel];
    if (JSON.stringify(panels) === JSON.stringify(entry.set.panels)) return;
    entry.set = { ...entry.set, panels };
    this.markDirty(st);
  },

  // Threads in the same folder with the same projects get the same set, so
  // it's read once per FOLDER_CACHE_MS for all of them: a couple of hundred
  // threads share a few dozen folders, and each reading its own set again
  // every 15 seconds kept the runner busy for seconds on a loaded Mac.
  // Sets aren't changed once made (applyLive makes new ones), so sharing
  // one is safe, as sharing a patch file's module already was.
  loadSharedPatchSet(this: Runner, cwd: string, folders: ProjectFolder[], allFolders: string[]): Promise<PatchSet> {
    const key = JSON.stringify([cwd, folders, allFolders]);
    const now = this.clock.now();
    const hit = this.sharedPatchSets.get(key);
    if (hit && now - hit.at < FOLDER_CACHE_MS) return hit.set;
    const set = loadPatchSet(cwd, this.panelsRoot, this.patchCache, folders, allFolders, this.folderCache, this.patchTrust);
    const entry = { at: now, set };
    this.sharedPatchSets.set(key, entry);
    set.catch(() => {
      if (this.sharedPatchSets.get(key) === entry) this.sharedPatchSets.delete(key);
    });
    return set;
  },

  // Forgets what was read from the folders, after something that may have
  // changed them: the next patch reads go to the disk.
  forgetFolders(this: Runner): void {
    this.folderCache.clear();
    this.claudeChecks.clear();
    this.claudeChecksGen++;
    // And a look already under way isn't shared with the reads after this.
    this.offThread?.forget();
    this.sharedPatchSets.clear();
    // A turn may have changed what they read (comments resolved, a handback).
    // One still running is kept, so it isn't started again beside itself.
    this.dropFinishedLiveRuns();
  },

  // A live state command (when, badge), shared by every thread that runs
  // the same one in the same folder: Tandem's patch runs tandem status and
  // tandem comments for each thread in a video folder every LIVE_POLL_MS.
  // On a loaded Mac each took longer than that, so they piled up, nine at a
  // time, and every spawn blocked the event loop for a second or so. Now
  // one run serves them all for LIVE_SHARE_MS, and a poll that comes round
  // while it's still going joins it. Live state is about the folder (what
  // a tool says about the files there), not about one thread.
  runLiveCommand(this: Runner, threadId: string, command: string, cwd: string, opts?: LiveRunOptions): Promise<CommandOutcome> {
    const key = `${cwd}\u0000${opts?.sanitizePath ? 's' : ''}\u0000${command}`;
    const hit = this.liveRuns.get(key);
    if (hit && (hit.doneAt === undefined || this.clock.now() - hit.doneAt < LIVE_SHARE_MS)) return hit.out;
    // Finished runs past their share go now, not at the next turn's end: a
    // command whose text changes each poll (a timestamp in it) would
    // otherwise keep every output, each up to PATCH_SH_MAX_BYTES (Codex's
    // review, 13 Nov).
    const now = this.clock.now();
    for (const [k, run] of this.liveRuns) if (run.doneAt !== undefined && now - run.doneAt >= LIVE_SHARE_MS) this.liveRuns.delete(k);
    const entry: { doneAt?: number; out: Promise<CommandOutcome> } = { out: this.runPatchCommand(threadId, command, cwd, opts) };
    this.liveRuns.set(key, entry);
    void entry.out.then(
      () => (entry.doneAt = this.clock.now()),
      () => {
        if (this.liveRuns.get(key) === entry) this.liveRuns.delete(key);
      },
    );
    return entry.out;
  },

  // A command a patch's function runs (list panels, live state): in its
  // folder, with the thread's variables, like an action.
  // Each with liveCommandEnv's git settings, which turn off what a repo's
  // own .git/config could make git run (shell-allowlist.ts).
  // Trust-bound project patches (opts.sanitizePath) avoid login-shell PATH
  // modification and run with a sanitized PATH (Daybreak 209).
  runPatchCommand(this: Runner, threadId: string, command: string, cwd: string, opts?: LiveRunOptions) {
    const env = opts?.sanitizePath
      ? trustBoundEnv((runnerPath) => threadEnv(threadId, this.cfg.home, runnerPath), { home: os.homedir(), top: opts.top ?? repoTop(realpath(cwd)) })
      : { ...process.env, ...threadEnv(threadId, this.cfg.home) };
    const shell = opts?.sanitizePath ? (this.actionShell ?? plainShell()) : this.actionShell;
    return runCommand(command, { cwd, env: { ...env, ...liveCommandEnv(env) }, shell, timeoutMs: this.actionTimeoutMs, killGroup: true, maxBytes: PATCH_SH_MAX_BYTES });
  },

  // Reads live state again for the inbox's threads that have any, every
  // LIVE_POLL_MS while there are some. Hibernating and Den threads wait
  // until they're back (patchSet reads again on the next summary). Kept
  // threads on a draining runner keep polling their live state via
  // markSummaryDirty (never rewriting thread.json) until handed over or
  // the drain is lost.
  armLivePoll(this: Runner): void {
    if (this.liveTimer || this.stopping || this.drainLost()) return;
    this.liveTimer = this.clock.setTimeout(() => {
      this.liveTimer = undefined;
      if (this.stopping || this.drainLost()) return;
      let any = false;
      for (const st of this.threads.values()) {
        if (!st.rt.patches?.live || st.rt.deleted || this.bucket(st.rec) !== 'inbox') continue;
        any = true;
        void this.refreshPatches(st);
      }
      if (any) this.armLivePoll();
    }, LIVE_POLL_MS);
  },

  notePatchChanges(this: Runner, st: ThreadState, before: PatchSet, after: PatchSet): void {
    const was = new Map(before.patches.map((p) => [p.id + '@' + p.source, p]));
    for (const p of after.patches) {
      // Claude's settings are said when a session starts without them
      // (noteClaudeSkipped), which is when it matters.
      if (p.source === 'builtin' || p.source === 'claude') continue;
      const old = was.get(p.id + '@' + p.source);
      if (p.error) {
        if (old?.error !== p.error) this.emit(st, { type: 'system.note', text: `Patch ${p.id} couldn't load: ${p.error}` });
        continue;
      }
      if (p.untrusted) {
        if (old?.untrusted !== p.untrusted || old?.hash !== p.hash) {
          this.emit(st, { type: 'system.note', text: `Patch ${plainLine(p.id, 80)} isn't loaded: ${waitingWhy(p)}. Trust it in Patches to load it.` });
        }
        continue;
      }
      if (old && !old.error && !old.untrusted) continue;
      const gives: string[] = [];
      const actions = after.actions.filter((a) => a.patch === p.id).map((a) => a.title);
      const panels = after.panels.filter((x) => x.patch === p.id).map((x) => x.title);
      const hooks = after.hooks.filter((x) => x.patch === p.id).map((x) => x.title);
      if (actions.length) gives.push(`${actions.length === 1 ? 'action' : 'actions'} ${actions.join(', ')}`);
      if (panels.length) gives.push(`${panels.length === 1 ? 'panel' : 'panels'} ${panels.join(', ')}`);
      if (hooks.length) gives.push(`${hooks.length === 1 ? 'hook' : 'hooks'} ${hooks.join(', ')}`);
      this.emit(st, { type: 'system.note', text: `Patch ${p.id} ${old ? 'loads again' : 'added'}: ${gives.join(', ') || 'nothing yet'}.` });
    }
  },

  // patches.trust: trusts the versions of a thread's untrusted patch files
  // that the app showed (by hash), then reads every thread's patches again.
  // Only files the thread lists as untrusted: this isn't a way to trust
  // any path.
  async trustPatches(this: Runner, threadId: string, files: { file: string; hash: string }[]): Promise<{ trusted: string[] }> {
    const st = this.mustGet(threadId);
    const waiting = this.patchSet(st).patches.filter((p) => p.untrusted && p.file);
    for (const { file, hash } of files) {
      const p = waiting.find((w) => w.file === file);
      if (!p) throw new RpcError(ErrorCode.badParams, `${file} isn't one of this thread's patches waiting to be trusted`);
      if (p.hash !== hash) throw new RpcError(ErrorCode.badParams, `${path.basename(file)} has changed since it was shown; look again`);
    }
    const trusted = files
      .filter(({ file, hash }) => (waiting.find((w) => w.file === file)?.source === 'claude' ? this.patchTrust.trustClaude(st.rec.cwd, hash) : this.patchTrust.trust(file, hash)))
      .map((f) => f.file);
    this.log.info('patches trusted', { threadId, files: trusted });
    this.rereadAllPatches();
    await this.threadPatchesIdle(st);
    return { trusted };
  },

  // patches.untrust: stops trusting the repo one of the thread's project
  // patches is in (loaded or waiting), then reads every thread's patches
  // again: its patches wait for a yes in Patches.
  async untrustPatches(this: Runner, threadId: string, file: string): Promise<{ untrusted: boolean }> {
    const st = this.mustGet(threadId);
    const mine = this.patchSet(st).patches.find((p) => p.file === file && p.source === 'project');
    if (!mine) throw new RpcError(ErrorCode.badParams, `${file} isn't one of this thread's project patches`);
    const untrusted = this.patchTrust.untrust(file);
    this.log.info('patches untrusted', { threadId, file, untrusted });
    this.rereadAllPatches();
    await this.threadPatchesIdle(st);
    return { untrusted };
  },

  // Trusts patch files a Full access thread's verified edit wrote (an
  // adapter's 'wrote' on 'full', never a preview: the caller checks), as
  // that edit left them: each only while it still hashes to `sha256`,
  // checked in the same read the trust hash is made from, only inside
  // `folder` (the thread's), only an Edit of trusted bytes or a whole
  // Write, and only when every other file in the patch is bytes trusted
  // before or another verified edit's (patch-trust.ts). A helper the agent
  // edited carries on the patches importing it the same way. With
  // `claude`, the folder's Claude Code settings and the scripts they name
  // count too (claude-trust.ts).
  trustAgentPatches(this: Runner, files: AgentWrite[], folder: string, claude = false): void {
    const done: string[] = [];
    for (const { path: file, sha256, base } of files) {
      done.push(...this.patchTrust.trustAgentWrite(file, sha256, base, folder));
      if (claude && !isPatchFile(file) && this.patchTrust.trustClaudeEdit(folder, file, sha256, base)) done.push(file);
    }
    // A patch file written in a repo already trusted loads as it is: read
    // it now, so the agent sees what it wrote.
    if (done.length || files.some(({ path: f }) => inPatchFolder(f))) this.rereadAllPatches();
  },

  // Whether an edit of `file` (absolute) by the thread `rec` changes code
  // the runner or Claude runs by itself, beyond what code-writes.ts knows
  // by name. Outside Full access such an edit always asks. Fails closed:
  // anything it can't read or follow asks.
  //
  // - The runner's own data dir: patch-trust.json is the trust itself,
  //   runner.json names the CLIs it runs.
  // - Every added agent plugin's folder: its skills and MCP servers.
  // - Every Claude login's user settings (by their own name and what a link
  //   to them points at) and the paths their commands name, there yet or
  //   not, from the login's folder, the thread's or absolute: they run in
  //   every session on that login. The same for the thread folder's
  //   settings.
  // - Patches that load without a hash (home's, Threadbear's own
  //   checkout's): what one is a link to, imports and names, a missing
  //   one included, absolute or `~/` paths in it, and its `./` paths from
  //   where its commands run: the thread's folder, or for a patch from a
  //   project's folder, that folder. One that can run something it can't
  //   follow asks for every edit (Codex review), and answers 'unsure', so
  //   the card doesn't say this file runs. What such a hook runs by name
  //   (`npm test`, a tool on PATH) is the folder's own code, run as its
  //   owner set it up, and isn't followed.
  writeRunsAsCode(this: Runner, rec: ThreadRecord, file: string): CodeWrite {
    const cwd = rec.cwd;
    const home = this.panelsRoot ?? os.homedir();
    // (A Mac's data volume by its other name is the same file: secrets-guard.ts, offDataVolume.)
    const real = offDataVolume(canonicalPath(offDataVolume(path.resolve(file)))).toLowerCase();
    const same = (f: string) => offDataVolume(canonicalPath(f)).toLowerCase() === real;
    if (runsAsCodeByName(file, home)) return true;
    try {
      const data = offDataVolume(canonicalPath(this.cfg.home)).toLowerCase();
      const rel = path.relative(data, real);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
      // And what the runner runs or reads outside it: where a link in the
      // data dir leads (a linked runner.json's target is the setting), and
      // the email watcher's scripts, which run by themselves as a
      // schedule's check does (secrets-guard.ts, protectedOutside).
      if (inProtectedOutside(file, this.cfg.home, cwd)) return true;
      // ask_secret's answers beside the data folder: an answer's .askpass
      // helper is a script sudo, ssh and git run (config.ts paths.answers).
      if (isInside(real, offDataVolume(canonicalPath(paths.answers(this.cfg.home))).toLowerCase())) return true;
      // An added agent plugin's folder: its skills are instructions later
      // sessions follow and its servers run, once the owner trusts the
      // folder as it is (Daybreak 249).
      for (const dir of this.pluginFolders?.() ?? []) {
        if (isInside(real, offDataVolume(canonicalPath(dir)).toLowerCase())) return true;
      }
      if (same(path.join(os.homedir(), '.claude.json'))) return true;
      const logins = new Set([path.join(os.homedir(), '.claude'), ...this.accounts.list().filter((a) => a.provider === 'claude' && a.configDir).map((a) => a.configDir!)]);
      // A settings file straight in a login's folder by its name, there yet
      // or not: writing a new one adds hooks as surely as changing one
      // (Daybreak, 7 Nov 2026: a Token Stats login with no settings.json
      // yet, outside the data dir and not named .claude, lost this when
      // the list below became the files that exist).
      if (LOGIN_SETTINGS.test(path.basename(real)) && [...logins].some((dir) => canonicalPath(dir).toLowerCase() === path.dirname(real))) return true;
      const settings: { file: string; dir: string }[] = [];
      for (const dir of logins) {
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) if (LOGIN_SETTINGS.test(f)) settings.push({ file: path.join(dir, f), dir });
      }
      for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) settings.push({ file: path.join(cwd, rel), dir: cwd });
      const seenCommands = new Set<string>();
      for (const s of settings) {
        if (same(s.file)) return true;
        if (settingsNamedPaths(s.file, s.dir, os.homedir(), cwd).some(same)) return true;
        // Each command as a shell runs it, from where hooks run (the
        // thread's folder) and the login's: the script it names, quoted
        // names with spaces too, and what that imports or runs in turn.
        // What it can't follow doesn't make every edit ask, unlike an
        // unhashed patch's: these are the user's own hooks, and on 6 Nov
        // eight of Mike's thirty didn't follow all the way (a decision
        // for him, in the fix's report).
        for (const command of settingsCommands(s.file)) {
          const text = command.replace(/\$\{?CLAUDE_CONFIG_DIR\}?/g, s.dir).replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, cwd);
          for (const from of new Set([cwd, s.dir])) {
            const key = `${from}\0${text}`;
            if (seenCommands.has(key)) continue;
            seenCommands.add(key);
            if (commandFiles(text, from).files.some(same)) return true;
          }
        }
      }
      const found = claudeCommands(cwd, home);
      if (found && [...found.files, ...found.named, ...(found.bins ?? [])].some(same)) return true;
      // What a schedule's check on this runner reaches: it runs by itself,
      // and its approval is a digest taken just before the shell opens the
      // files, so an edit made after it (or between two runs) would run
      // unasked (Daybreak 126, 15 Nov 2026). Read afresh each time, so a
      // check added or changed counts at once. One that runs something
      // that can't be followed makes every edit in its repo ask: what it
      // runs there isn't known.
      const checks = this.scheduleChecks?.() ?? [];
      // A check the runner handing over is running, that doesn't say what;
      // or any live Claude session in this folder (or in a child folder
      // containing the edited file) that started with project settings before
      // this folder became an unchecked container, so no thread here can
      // silently edit its hook helpers.
      const cwdCanon = canonicalPath(cwd).toLowerCase();
      const liveTrustedClaude = Boolean(found?.silent) && [...this.threads.values()].some((t) => {
        if (!runningSession(t.rt) || t.rec.provider !== 'claude' || t.rt.claudeSkipped) return false;
        const tCwd = canonicalPath(t.rec.cwd).toLowerCase();
        return tCwd === cwdCanon || (isInside(tCwd, cwdCanon) && isInside(real, tCwd));
      });
      let checkUnsure = (checks as { unknown?: boolean }).unknown === true || liveTrustedClaude;
      const seenChecks = new Set<string>();
      for (const c of checks) {
        const key = `${c.cwd}\0${c.command}`;
        if (seenChecks.has(key)) continue;
        seenChecks.add(key);
        const reach = checkReach(c.command, c.cwd);
        if (reach.files.some(same)) return true;
        if (reach.problem && isInside(real, canonicalPath(reach.top).toLowerCase())) checkUnsure = true;
      }
      // Every patch folder the thread reads, as loadPatchSet does, its
      // projects' too, as their hooks run at the end of its turns: the ones
      // that load without a hash.
      const dirs = new Map<string, { source: 'home' | 'project'; from: string }>();
      for (const d of patchDirs(cwd, home)) dirs.set(d.dir, { source: d.source, from: cwd });
      for (const root of projectRoots(cwd, this.projects?.foldersFor(rec) ?? [])) {
        for (const d of patchDirs(root.folder, home)) if (!dirs.has(d.dir)) dirs.set(d.dir, { source: d.source, from: root.folder });
      }
      // Files one is sure of win over another's "can't tell", for the card.
      let unsure: { patch: string; why?: UnsureWhy } | undefined;
      for (const [dir, { source, from }] of dirs) {
        if (source === 'project' && !this.patchTrust.loadsUnhashed(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!PATCH_EXTENSIONS.includes(path.extname(name)) || name.endsWith('.d.ts') || name.startsWith('.')) continue;
          const p = path.join(dir, name);
          if (same(p)) return true;
          let scan: CodeScan;
          try {
            scan = codeOfUnhashedPatch(p, from, this.clock.now());
          } catch {
            continue; // can't be read, so can't be loaded either
          }
          if (scan.files.has(real)) return true;
          if (scan.all) unsure ??= { patch: p, ...(scan.why ? { why: scan.why } : {}) };
        }
      }
      // A worktree.json's teardown, the same way: it runs in the worktree as
      // the agent left it. Its setup and check don't, as a patch's don't.
      for (const file of worktreePatchFiles(cwd, home)) {
        if (!isWorktreeJson(file) || !this.patchTrust.loadsUnhashed(file)) continue;
        const parsed = parseWorktreeJson(readWorktreeJsonBytes(file));
        const command = 'value' in parsed && Object.hasOwn(parsed.value, 'teardown') ? parsed.value.teardown : undefined;
        if (typeof command !== 'string') continue;
        // From the worktree's root, where one loaded without a hash runs.
        const reach = commandFiles(command, repoTop(folderHolding(file)));
        if (reach.files.some(same)) return true;
        if (reach.problem) unsure ??= { patch: file, why: { file, command, problem: reach.problem } };
      }
      if (!unsure) return checkUnsure ? 'unsure' : false;
      this.noteEditsAsk(rec.id, unsure.patch, unsure.why);
      return 'unsure';
    } catch {
      return 'unsure';
    }
  },

  // Says in the thread, once per patch and command, which patch makes every
  // edit ask and what to change, the first time an edit asks for it: on 11
  // Nov Ville's Auto threads asked about every edit and nothing said why.
  noteEditsAsk(this: Runner, threadId: string, patch: string, why: UnsureWhy | undefined): void {
    const st = this.threads.get(threadId);
    if (!st) return;
    const key = JSON.stringify([patch, why?.file, why?.line, why?.command]);
    if (st.rt.editsAskNoted === key) return;
    st.rt.editsAskNoted = key;
    this.emit(st, { type: 'system.note', text: `${editsAskText(patch, why)} Patches shows this too.` }, st.rt.turn?.turnId);
  },

  // The patch list with `editsAsk` on each patch that loads without a hash
  // and runs something it can't follow from where it runs (writeRunsAsCode).
  // The scan runs on the trust worker (trust-off-thread.ts): it follows
  // every command from each thread's folder, and held the main thread for
  // seconds at a time (19 Nov).
  async withEditsAsk(this: Runner, set: PatchSet, cwd: string): Promise<PatchSet> {
    let changed = false;
    const patches = await Promise.all(
      set.patches.map(async (info) => {
        if (!info.file || info.error || info.untrusted || isWorktreeJson(info.file)) return info;
        const unhashed = info.source === 'home' || (info.source === 'project' && this.patchTrust.loadsUnhashed(path.dirname(info.file)));
        if (!unhashed) return info;
        let scan: EditsAsk;
        const from = info.source === 'home' ? cwd : (info.folder ?? cwd);
        try {
          scan = this.offThread ? await this.offThread.editsAsk(info.file, from, this.clock.now(), SCAN_SHOWN_MS) : codeOfUnhashedPatch(info.file, from, this.clock.now(), SCAN_SHOWN_MS);
        } catch {
          return info;
        }
        if (!scan.all) return info;
        changed = true;
        return { ...info, editsAsk: editsAskText(info.file, scan.why) };
      }),
    );
    return changed ? { ...set, patches } : set;
  },

  // The thread folder's Claude Code settings, as an entry in its patch
  // list while they run commands that aren't trusted, so Patches shows
  // them with a Trust button as it does a waiting patch file.
  // A thread that asks before tools run also waits on what would let them
  // run unasked (`grants`, listed for the app to show), so the check is
  // kept per folder and kind of thread. One that can't be checked shows
  // why, with nothing to trust.
  // The look at the folder runs on the trust worker where there is one
  // (lookClaude): a folder that isn't a git checkout is walked, up to
  // 20,000 folders, which held the main thread for seconds (19 Nov). It's
  // judged here each time, so a Trust click counts at once.
  async claudePatchInfo(this: Runner, cwd: string, opts: ClaudeOptions = {}): Promise<PatchInfo | undefined> {
    const key = `${opts.grants ? 'grants' : 'full'}\0${cwd}`;
    let hit = this.claudeChecks.get(key);
    if (!hit || this.clock.now() - hit.at >= FOLDER_CACHE_MS) {
      const at = this.clock.now();
      const gen = this.claudeChecksGen;
      const look = this.offThread && this.patchTrust.lookClaude ? await this.patchTrust.lookClaude(cwd, opts) : undefined;
      // Without a worker (box mode, tests) the verdict is kept, as looking
      // again would be on this thread.
      hit = look ? { at, look } : { at, verdict: this.patchTrust.checkClaude(cwd, opts) };
      // Not when forgetFolders cleared them meanwhile (the next read looks
      // again), nor over a newer look.
      const now = this.claudeChecks.get(key);
      if (gen === this.claudeChecksGen && (!now || now.at <= at)) this.claudeChecks.set(key, hit);
    }
    const v = hit.verdict ?? this.patchTrust.checkClaude(cwd, opts, hit.look);
    if (v.trusted || (v.reason === 'unchecked' && v.silent)) return undefined;
    if (v.reason === 'unchecked') return { id: CLAUDE_PATCH_ID, source: 'claude', ...(v.files.length ? { file: v.files[0] } : {}), error: `Skipped, and can't be trusted as they are: ${v.problem}` };
    const helpers = [...v.files.slice(1), ...v.named];
    return { id: CLAUDE_PATCH_ID, source: 'claude', file: v.files[0], untrusted: v.reason, hash: v.hash, ...(helpers.length ? { helpers } : {}), ...(v.grants?.length ? { grants: v.grants } : {}) };
  },

  // Says in the thread, once per version, that the CLI started without the
  // folder's Claude Code settings and how to have them.
  noteClaudeSkipped(this: Runner, st: ThreadState, v: Extract<ClaudeVerdict, { trusted: false }>): void {
    const { rt } = st;
    if (rt.claudeNoted === v.hash) return;
    rt.claudeNoted = v.hash;
    const what = v.files.map((f) => path.relative(st.rec.cwd, f)).join(' and ') || 'its .claude folders';
    if (v.reason === 'unchecked') {
      const lead = v.files.length
        ? `Skipped this folder's Claude Code hooks, commands, permissions and environment settings (${what})`
        : `Skipped this folder's project Claude Code settings`;
      this.emit(st, { type: 'system.note', text: `${lead}: ${v.problem} Its other settings and CLAUDE.md still apply.` }, rt.turn?.turnId);
      return;
    }
    const why = v.reason === 'changed' ? 'they changed since you trusted them' : "you haven't trusted them yet";
    this.emit(st, { type: 'system.note', text: `Skipped this folder's Claude Code hooks, commands, permissions and environment settings (${what}): ${why}. Its other settings and CLAUDE.md still apply. Trust them in Patches to run them from your next message.` }, rt.turn?.turnId);
  },

  // Every thread whose patches have been read reads them again now: a
  // trusted file can matter to threads in other folders (a project's).
  // Forgets the live commands' finished output (it may be out of date),
  // keeping any still running for the reads that join them.
  dropFinishedLiveRuns(this: Runner): void {
    for (const [key, run] of this.liveRuns) if (run.doneAt !== undefined) this.liveRuns.delete(key);
  },

  // Reads one thread's patches again now. A read already under way may have
  // started before whatever asked for this, so it goes again once it ends.
  rereadPatches(this: Runner, st: ThreadState): void {
    const entry = st.rt.patches;
    if (!entry) return;
    entry.at = -Infinity;
    if (entry.refreshing) entry.again = true;
    else void this.refreshPatches(st);
  },

  // Through rereadPatches, so a thread whose read is already going reads
  // again once it ends: that read may have looked before the change (Trust
  // pressed on a second patch while the first was still loading stayed
  // "changed since you trusted it" until the next poll).
  rereadAllPatches(this: Runner): void {
    this.forgetFolders();
    for (const st of this.threads.values()) {
      if (!st.rt.deleted) this.rereadPatches(st);
    }
  },

  // A first start with patch trust (no patch-trust.json yet): the patch
  // files of every thread's folder and every project's are trusted as they
  // are, since this runner was already running them. Anything new after
  // this asks.
  seedPatchTrust(this: Runner, threadFolders: string[]): void {
    // A saved thread on a new box brings its folder, never an approval.
    if (this.boxThread !== undefined || this.patchTrust.existed) return;
    const home = this.panelsRoot ?? os.homedir();
    const folders = new Set<string>(threadFolders);
    for (const f of Projects.savedFolders(this.cfg.home)) folders.add(f);
    const files = new Set<string>();
    for (const folder of folders) {
      try {
        for (const f of projectPatchFiles(folder, home)) files.add(f);
      } catch {
        // a folder that's gone
      }
    }
    // Not a worktree another runner's move brought work into: those wait
    // for trust like any folder's (settleUnvouched has run by now).
    const done = this.patchTrust.trustCurrent([...files].filter((f) => !this.patchTrust.isUnvouched?.(f)));
    this.patchTrust.save();
    this.log.info('patch trust seeded', { files: done.length });
  },

  // Draws an image panel (the Simulator's screenshot) for `panels.render`.
  async renderPanel(this: Runner, threadId: string, panelId: string): Promise<PanelRender> {
    const st = this.mustGet(threadId);
    const panel = this.patchSet(st).panels.find((p) => p.id === panelId);
    if (!panel) throw new RpcError(ErrorCode.badParams, `This thread has no panel called ${panelId}`);
    if (this.pluginPanels?.has(panel.id)) return (await this.pluginPanels.render(this.pluginThread(st), panel.id)) ?? { note: 'This panel has nothing to show.' };
    if (panel.kind === 'list') return renderListPanel(panel, this.patchSet(st), this.listPanelContext(threadId));
    return renderPanel(panel, paths.panels(this.cfg.home, threadId), this.screenshot);
  },

  // A list row's switch pressed (`panels.toggle`): the patch's toggle
  // function, then the panel's rows again.
  async togglePanel(this: Runner, threadId: string, panelId: string, toggleId: string, on: boolean): Promise<PanelRender> {
    const st = this.mustGet(threadId);
    const panel = this.patchSet(st).panels.find((p) => p.id === panelId);
    if (!panel || panel.kind !== 'list') throw new RpcError(ErrorCode.badParams, `This thread has no list panel called ${panelId}`);
    try {
      return await toggleListPanel(panel, this.patchSet(st), this.listPanelContext(threadId), toggleId, on);
    } catch (e) {
      if (e instanceof NoSwitches) throw new RpcError(ErrorCode.badParams, e.message);
      throw new RpcError(ErrorCode.other, String((e as Error)?.message ?? e));
    }
  },

  // What a list panel's functions run with: the thread's folder and its
  // patch commands, checked against what trusting the patch covers.
  listPanelContext(this: Runner, threadId: string) {
    const st = this.mustGet(threadId);
    return {
      cwd: st.rec.cwd,
      threadId,
      thread: this.patchThread(st.rec),
      run: (command: string, cwd: string, opts?: LiveRunOptions) => this.runPatchCommand(threadId, command, cwd, opts),
      verify: (file: string, hash: string) => this.patchTrust.verify(file, hash),
      outside: (command: string, dir: string, all?: boolean) => this.patchTrust.outsideProblem?.(command, dir, all),
    };
  },

  // The Convex panel's deployments: its own, and the project's cloud ones through its CLI.
  async convexPanelDeployments(this: Runner, threadId: string, panelId: string, refresh = false): Promise<ConvexDeployments> {
    const { convex, folder } = this.convexPanelContext(threadId, panelId);
    return this.convexKeys.deployments(folder, convex, refresh);
  },

  // A deploy key for the embedded dashboard. Other choices must resolve in
  // this panel's project before they can get a key.
  async convexPanelKey(this: Runner, threadId: string, panelId: string, renew = false, selected?: string): Promise<ConvexKey> {
    const { convex, folder } = this.convexPanelContext(threadId, panelId);
    let target = convex;
    if (selected && selected !== convex.deployment) {
      const choices = await this.convexKeys.deployments(folder, convex);
      const choice = choices.deployments.find(d => d.deployment === selected);
      if (!choice) throw new RpcError(ErrorCode.badParams, `This project's panel has no deployment called ${selected}`);
      target = choice;
    }
    const { deployment, deploymentUrl } = target;
    const team = deployment === convex.deployment ? convex.team : undefined;
    return { deployment, deploymentUrl, adminKey: await this.convexKeys.key(deployment, folder, renew, { deploymentUrl, team }) };
  },

  // Signs this runner's Convex CLI in, for a panel that said it's signed
  // out (or can't reach its deployment, with `force`). `check` only says
  // how the sign-in going is getting on.
  async convexPanelLogin(this: Runner, threadId: string, panelId: string, check = false, force = false): Promise<ConvexLogin> {
    this.convexPanelContext(threadId, panelId);
    return this.convexKeys.login(check, force);
  },

  convexPanelContext(this: Runner, threadId: string, panelId: string) {
    const st = this.mustGet(threadId);
    const panel = this.patchSet(st).panels.find((p) => p.id === panelId);
    if (!panel) throw new RpcError(ErrorCode.badParams, `This thread has no panel called ${panelId}`);
    if (!panel.convex) throw new RpcError(ErrorCode.badParams, `${panelId} isn't a Convex deployment's panel`);
    const { deployment } = panel.convex;
    const starts = [st.rec.cwd, ...(this.projects?.foldersFor(st.rec) ?? []).map((f) => f.folder)];
    const folder = convexFolderFor(deployment, starts, this.panelsRoot ?? os.homedir());
    if (!folder) throw new RpcError(ErrorCode.badParams, `Couldn't find the Convex project for ${deployment}`);
    return { convex: panel.convex, folder };
  },

  // Runs the folder's turn.end hooks for a turn that just completed: each
  // command's output goes into the transcript as an action.run, and when
  // the hook's `tell` says so (failures by default), to the agent as a
  // message from the runner, which starts a turn. A hook whose turn fails
  // the same way again is told HOOK_TELL_LIMIT times, then only posted.
  async runHooks(this: Runner, st: ThreadState, turn: Turn): Promise<void> {
    // Asked again: a plugin may have taken one over since the folder was read.
    const hooks: AfterTurn[] = this.withoutPluginParts(st, this.patchSet(st)).hooks.filter((h) => h.on === 'turn.end' && hookApplies(h, turn.edited, st.rec.cwd)).map((h) => this.patchJob(st, h));
    hooks.push(...this.pluginChecks(st, turn).map((c) => this.pluginJob(st, c)));
    if (!hooks.length) return;
    st.rt.hooksRunning = (st.rt.hooksRunning ?? 0) + 1;
    try {
      await this.runHookList(st, hooks);
    } finally {
      st.rt.hooksRunning--;
      // Before the handover check, which then waits for what this starts.
      // Not while stopping: the next runner picks it up (cleanupOwed), and
      // two cleanups shouldn't run side by side.
      if (!this.stopping) this.archiveWhenGone(st);
      if (this.draining) this.queueHandoverCheck();
      // A restart waiting for this hook hears through thread.updated.
      this.markDirty(st);
    }
  },

  // The threads a turn-end hook is running for, which a restart waits for.
  threadsWithHooksRunning(this: Runner): string[] {
    return [...this.threads.values()].filter((st) => st.rt.hooksRunning && !st.rt.deleted).map((st) => st.rec.id);
  },

  // The threads running a card's Run command or a patch action, or tearing
  // down a worktree after archiving. A release restart doesn't wait for
  // these (it hands over); a LaunchAgent reinstall (reinstall.ts) does, as
  // it stops every runner at once, and shutting down doesn't wait for a
  // teardown. Each has its own time limit.
  threadsRunningActions(this: Runner): string[] {
    return [...this.threads.values()].filter((st) => (st.rt.runningActions?.size && !st.rt.deleted) || st.rt.cleaning !== undefined).map((st) => st.rec.id);
  },

  // The threads a restart waits for between turns: one going back to an
  // earlier message (editMessage), as one cut off between putting the files
  // back and writing thread.rewound loses the edit but keeps the files'
  // undoing; and one whose new worktree is being made or set up after Stop,
  // as the next runner would start its CLI before the setup was done
  // (Codex's review). Each takes seconds, or the setup's own time limit.
  threadsBetweenTurns(this: Runner): string[] {
    return [...this.threads.values()].filter((st) => (st.rt.editing || st.rt.preparing) && !st.rt.deleted).map((st) => st.rec.id);
  },

  // The plugins' checks a turn sets off (docs/protocol/plugins.md, "After a
  // turn"). One runs what the project's files say, as you, by itself, and the
  // turn has just changed those files. So it does that only where the agent
  // had Full access and could have run it anyway. In any other thread, and on
  // Windows for now, it waits as a button above the message box: there too,
  // nothing runs unless you say so.
  pluginChecks(this: Runner, st: ThreadState, turn: Turn): PluginCheck[] {
    let checks: PluginCheck[] = [];
    try {
      checks = this.pluginPanels?.checksAfter(this.pluginThread(st), turn.edited) ?? [];
    } catch (e) {
      this.log.warn("could not read plugins' checks", { threadId: st.rec.id, error: String(e) });
    }
    if (!checks.length) return [];
    const itself = this.modeOf(st.rec) === 'full' && !clicksOnly();
    const waiting = new Map(st.rt.waitingChecks);
    for (const c of checks) if (itself) waiting.delete(c.id); else waiting.set(c.id, c);
    this.setWaitingChecks(st, waiting);
    return itself ? checks : [];
  },

  setWaitingChecks(this: Runner, st: ThreadState, waiting: ReadonlyMap<string, PluginCheck>): void {
    const list = (of?: ReadonlyMap<string, PluginCheck>) => JSON.stringify([...(of?.values() ?? [])]);
    if (list(waiting) === list(st.rt.waitingChecks)) return;
    st.rt.waitingChecks = waiting.size ? waiting : undefined;
    this.rereadPatches(st);
  },

  pluginJob(this: Runner, st: ThreadState, check: PluginCheck): AfterTurn {
    const { rewinds } = st.rt;
    return {
      ...check,
      from: `plugin ${check.plugin}`,
      // Turned off, updated or its folder moved on since the turn ended: that's
      // no longer what you allowed, or it's for the next turn to say.
      problem: () => {
        // Its turn may have been taken back meanwhile, too.
        if (st.rt.rewinds !== rewinds || !this.pluginPanels?.stands(this.pluginThread(st), check)) return '';
        if (this.modeOf(st.rec) === 'full') return undefined;
        // Taken off Full access while the ones before it ran.
        this.setWaitingChecks(st, new Map(st.rt.waitingChecks).set(check.id, check));
        return '';
      },
      // As a plugin's button runs (runAction): not the thread's agent, and its
      // first word a program.
      how: () => ({ command: `exec ${check.command}`, env: trustBoundEnv(() => ({}), { home: os.homedir(), top: check.cwd }), shell: this.actionShell ?? plainShell() }),
    };
  },

  patchJob(this: Runner, st: ThreadState, hook: PatchSet['hooks'][number]): AfterTurn {
    // As it's about to run: the thread may have moved while others ran.
    const cwd = () => (Object.hasOwn(hook, 'folder') && typeof hook.folder === 'string' ? hook.folder : undefined) ?? st.rec.cwd;
    return {
      id: hook.id,
      title: hook.title,
      patch: hook.patch,
      command: hook.command,
      tell: hook.tell,
      get cwd() {
        return cwd();
      },
      from: `patch ${hook.patch}`,
      // A hook bound to a hashed script runs from the folder, so the patch
      // must still hash to the version that approved it, read afresh now:
      // a script changed since the last look isn't run.
      problem: () => {
        if (!hook.exec) return undefined;
        const by = automaticTrust(hook.exec);
        if (by && this.patchTrust.verify(by.file, by.hash) && !this.patchTrust.outsideProblem?.(hook.exec, folderHolding(by.file))) return undefined;
        this.rereadAllPatches();
        return `Didn't run the hook "${hook.title}": its patch or a script it runs changed since it was trusted.`;
      },
      how: () => ({
        command: hook.exec ?? hook.command,
        env: hook.exec
          ? trustBoundEnv((runnerPath) => threadEnv(st.rec.id, this.cfg.home, runnerPath), { home: os.homedir(), top: repoTop(realpath(cwd())) })
          : { ...process.env, ...threadEnv(st.rec.id, this.cfg.home) },
        shell: hook.exec ? (this.actionShell ?? plainShell()) : this.actionShell,
      }),
    };
  },

  async runHookList(this: Runner, st: ThreadState, hooks: AfterTurn[]): Promise<void> {
    for (const hook of hooks) {
      if (st.rt.deleted || this.stopping) return;
      const problem = hook.problem();
      if (problem !== undefined) {
        if (problem) this.emit(st, { type: 'system.note', text: problem });
        continue;
      }
      const { cwd } = hook;
      const { command, env, shell } = hook.how();
      const outcome = await runCommand(command, {
        cwd,
        env,
        shell,
        timeoutMs: this.actionTimeoutMs,
        background: this.backgroundJobs,
        // An archive's cleanup and a handover wait for this, so it has to
        // end: SIGKILL for one that ignores SIGTERM, and nothing it left
        // running can hold the pipes open.
        killGroup: true,
      });
      if (st.rt.deleted || this.stopping) return;
      // An archive waits for its hooks, but a folder can go other ways (by
      // hand, say). What ran then failed on missing files, not on the code,
      // so it isn't a result to act on.
      if (!isDirectory(cwd)) {
        this.emit(st, { type: 'system.note', text: `The hook "${hook.title}" had its folder ${cwd} removed while it ran, so its result says nothing about the code.` }, st.rt.turn?.turnId);
        this.markDirty(st);
        continue;
      }
      const body: EventBody = {
        type: 'action.run',
        actionId: hook.id,
        patch: hook.patch,
        title: hook.title,
        command: hook.command,
        ok: outcome.ok,
        text: outcome.text,
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        trigger: 'turn.end',
      };
      if (outcome.exitCode !== undefined) body.exitCode = outcome.exitCode;
      this.emit(st, body, st.rt.turn?.turnId);
      this.markDirty(st);
      this.tellHook(st, hook, outcome);
    }
  },

  // What an after-turn command said, to the agent as a message, when its
  // `tell` asks for that.
  tellHook(this: Runner, st: ThreadState, hook: Pick<AfterTurn, 'id' | 'title' | 'patch' | 'from' | 'tell'>, outcome: CommandOutcome): void {
    const tell = hook.tell === 'always' || (hook.tell === 'failures' && !outcome.ok);
    if (!tell) return;
    // Telling starts a turn, which brings an archived thread back: worth
    // it for a failure, not for "passed, nothing to do".
    if (outcome.ok && st.rec.archivedAt) return;
    const counts = (st.rt.hookTurns ??= new Map());
    const key = `${hook.patch} ${hook.id}`;
    const sofar = counts.get(key) ?? 0;
    if (sofar >= HOOK_TELL_LIMIT) {
      this.log.info('hook result not told again', { threadId: st.rec.id, hook: hook.id, times: sofar });
      return;
    }
    counts.set(key, sofar + 1);
    // Its last part, begun where no secret is cut in two (safe-cut.ts): it goes to Convex as a message.
    const shown = outcome.text.length > HOOK_TELL_CHARS ? outcome.text.slice(safeStart(outcome.text, outcome.text.length - HOOK_TELL_CHARS)) : outcome.text;
    const verdict = outcome.ok ? 'passed' : `failed${outcome.exitCode !== undefined ? ` (exit ${outcome.exitCode})` : ''}`;
    const text =
      `[Threadbear hook] ${hook.title} (${hook.from}) ran after your turn and ${verdict}:\n\n` +
      '```\n' + (shown.trim() || '(no output)') + '\n```\n\n' +
      (outcome.ok ? 'Nothing to do unless something above surprises you.' : 'If this is from your change, fix it; if not, say so and carry on.');
    try {
      this.sendTo(st, text, [], { origin: 'runner', wakeReason: `${hook.title} ${verdict}` });
    } catch (e) {
      this.log.warn('could not tell the agent a hook result', { threadId: st.rec.id, hook: hook.id, error: String(e) });
    }
  },

  // Runs an action for `actions.run`: a prompt action is a message to the
  // thread; a command action runs in its folder, and what it printed goes
  // into the transcript as an action.run event. One run of an action at a
  // time per thread.
  async runAction(this: Runner, threadId: string, actionId: string): Promise<{ turnId?: string; ok?: boolean; exitCode?: number; durationMs?: number; seq?: number }> {
    const st = this.mustGet(threadId);
    const set = this.patchSet(st);
    const action = this.actionsOf(st, set).find((a) => a.id === actionId);
    if (!action) throw new RpcError(ErrorCode.badParams, `This thread has no action called ${actionId}`);
    // A plugin turned off, changed or gone since the thread's list was read.
    const plugin = action.patch.startsWith('plugin:');
    const stillGiven = () => {
      if (!plugin || this.pluginPanels?.gives(this.pluginThreadNow(st), action)) return;
      if (st.rt.runningActions?.has(actionId)) throw new RpcError(ErrorCode.busy, `${action.title} is already running.`);
      this.rereadPatches(st);
      // A check that isn't waiting any more: a press took it.
      if (!st.rt.waitingChecks?.has(actionId) && this.pluginPanels?.check(this.pluginThread(st), actionId)) throw new RpcError(ErrorCode.other, `${action.title} has already run since the agent's last turn.`);
      throw new RpcError(ErrorCode.other, `Didn't run ${action.title}: its plugin has just changed, isn't on here now, or runs one of its own files. Look at it again, or in Plugins.`);
    };
    stillGiven();
    if (action.kind === 'prompt') return this.send(threadId, action.prompt ?? '');
    if (action.kind === 'url') {
      // Apps that know url actions open the page themselves, on the device
      // it was pressed on, and never call this. An older Mac app reads the
      // unknown kind as a command and asks here, so open it on this Mac,
      // with nothing in the transcript, which is where that app is.
      const started = Date.now();
      await this.openUrl(action.url ?? '');
      return { ok: true, durationMs: Date.now() - started };
    }
    // A thread whose worktree was removed hasn't moved out of it until its
    // next message (leaveRemovedWorktree), and the folder may be another
    // thread's or a borrower's by now, so nothing runs there (Codex, 8 Nov).
    // An archive's cleanup running now decides whether the folder stays.
    while (st.rt.cleaning) await st.rt.cleaning;
    stillGiven();
    const gone = st.rec.worktree;
    if (gone?.removedAt && isInside(action.folder ?? st.rec.cwd, gone.path)) {
      throw new RpcError(ErrorCode.other, `Didn't run ${action.title}: this thread's worktree at ${gone.path} was removed when it was archived, and the folder may be another thread's now. Send the thread a message first, and it carries on in a fresh worktree.`);
    }
    const running = (st.rt.runningActions ??= new Set());
    if (running.has(actionId)) throw new RpcError(ErrorCode.busy, `${action.title} is already running.`);
    // A press runs the command as you, as written, from the folder (yours to
    // press, as running it in a terminal would be), while its repo is still
    // trusted: one untrusted since, or whose folder waits again, doesn't.
    const info = set.patches.find((p) => p.id === action.patch);
    if (info?.untrusted || info?.error) {
      this.rereadAllPatches();
      throw new RpcError(ErrorCode.other, `Didn't run ${action.title}: its patch isn't trusted now. Look in Patches.`);
    }
    const command = Object.getOwnPropertyDescriptor(action, 'command')?.value;
    if (typeof command !== 'string') throw new RpcError(ErrorCode.other, `Didn't run ${action.title}: it has no command.`);
    running.add(actionId);
    try {
      // A plugin's check that waited for this press (pluginChecks).
      const check = plugin && this.pluginPanels?.check(this.pluginThread(st), actionId) ? st.rt.waitingChecks?.get(actionId) : undefined;
      if (check) this.setWaitingChecks(st, new Map([...st.rt.waitingChecks!].filter(([id]) => id !== actionId)));
      const actionCwd = check?.cwd ?? (Object.hasOwn(action, 'folder') && typeof action.folder === 'string' ? action.folder : undefined) ?? st.rec.cwd;
      // A plugin's isn't the thread's agent: no thread key, and nothing in the
      // project ahead of your own programs on PATH, as its panels' commands run.
      const env = plugin ? trustBoundEnv(() => ({}), { home: os.homedir(), top: repoTop(realpath(actionCwd)) }) : { ...process.env, ...threadEnv(threadId, this.cfg.home) };
      // `exec`: a plugin's first word is a program, never one of the shell's
      // own commands (`eval`, `.`), which would read the others as more shell.
      const outcome = await runCommand(plugin ? `exec ${command}` : command, {
        cwd: actionCwd,
        env,
        shell: plugin ? (this.actionShell ?? plainShell()) : this.actionShell,
        // Landing waits for the repo lock as well as the remote check
        // queue. The ordinary ten-minute action limit can kill it before
        // validation has even started.
        timeoutMs: action.id === 'worktree.land' && action.patch === 'worktree' ? 60 * 60_000 : this.actionTimeoutMs,
      });
      if (st.rt.deleted) return { ok: outcome.ok, exitCode: outcome.exitCode, durationMs: outcome.durationMs };
      const body: EventBody = {
        type: 'action.run',
        actionId,
        patch: action.patch,
        title: action.title,
        command,
        ok: outcome.ok,
        text: outcome.text,
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
      };
      if (outcome.exitCode !== undefined) body.exitCode = outcome.exitCode;
      const event = this.emit(st, body, st.rt.turn?.turnId);
      st.rec.lastActivityAt = this.isoNow();
      this.markDirty(st);
      if (check) this.tellHook(st, { ...check, from: `plugin ${check.plugin}` }, outcome);
      // Land (or any command) may have moved the branch or the files.
      this.recheckLooseEnds(st);
      // What a command did is often what its chips' `when` and badges ask
      // (a Run that starts a server swaps for its Stop): read them now,
      // rather than at the next poll up to LIVE_POLL_MS later. The live
      // commands' finished output is from before it ran, so it goes too;
      // one still running is kept, so a slow command shared by many
      // threads isn't started again beside itself.
      if (plugin) {
        this.pluginPanels?.pressed(action.patch, actionCwd);
        this.rereadPluginPanels(actionCwd);
      }
      if (st.rt.patches) {
        this.dropFinishedLiveRuns();
        this.rereadPatches(st);
      }
      return { ok: outcome.ok, exitCode: outcome.exitCode, durationMs: outcome.durationMs, seq: event.seq };
    } finally {
      running.delete(actionId);
      // An archive held for it (archiveWhenGone) goes ahead now.
      if (running.size === 0) this.archiveWhenGone(st);
    }
  },
};

export type PatchesPart = RunnerPart<typeof patchesPart>;

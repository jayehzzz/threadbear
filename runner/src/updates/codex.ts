// Threadbear's own Codex copies, which nothing else installs into:
//
//   <home>/tools/codex/
//     0.164.0/        an `npm install --prefix` of @openai/codex@0.164.0
//     0.165.0/
//     current -> 0.165.0
//     state.json      { current, previous, hold?, installs: [...] }
//     .lock           the pid of the runner installing
//
// The shared npm copy is reinstalled daily by Token Stats and at any time by
// T3's "Update all", which swaps the files under a running Codex's helpers.
// A version folder here never changes once it's there: running sessions
// keep theirs, and new ones start whatever `current` points at.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFileSync, readJsonSync } from '../fsutil.ts';
import { fetchCodexPins, isStableCodexVersion, readCodexPins } from './codex-provenance.ts';
import { installCodexArtifacts, codexProbeEnv, pinnedCodexVersion } from './codex-artifacts.ts';
import { CODEX_PINS } from './codex-pins.ts';
import { CodexIntegrity, recordTestInstall, testInstallIntact } from './codex-integrity.ts';
import { VERSION_RE, compareVersions, type Exec } from './exec.ts';

const CODEX_PACKAGE = '@openai/codex';
export const NPM_LATEST = 'https://registry.npmjs.org/@openai/codex/latest';

// A's resolver (adapters/codex/appserver.ts resolveCodexBinary): from an
// install folder, a launcher or codex.js to the native binary behind it.
export type CodexResolver = (start: string) => { command: string; native: boolean; packageRoot?: string };
// A's schema gate (adapters/codex/surface.ts checkSurface): what the runner
// relies on that a generated schema lacks, and what's new in it.
export type SurfaceCheck = (generatedDir: string) => { missing: string[]; added: string[] };

// threadId: the thread started to look into a protocol hold (manager.ts
// heldBack), so the Updates panel links it rather than leaving Mike to.
export type CodexHold = { version: string; reason: string; missing?: string[]; added?: string[]; threadId?: string };
export type CodexState = {
  current?: string;
  previous?: string;
  hold?: CodexHold;
  installs: { version: string; at: string; result: 'activated' | 'held' | 'failed'; message?: string }[];
};

export type InstallOutcome =
  | { kind: 'ready'; added: string[]; output: string }
  | { kind: 'held'; missing: string[]; added: string[]; output: string }
  | { kind: 'failed'; message: string; output: string };

export type CodexCopiesOptions = {
  dir: string; // <home>/tools/codex
  exec: Exec;
  npmPath: string; // the npm next to the runner's Node
  platform?: NodeJS.Platform; // tests
  resolve: CodexResolver;
  checkSurface: SurfaceCheck;
  tmpDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  // Tests only: installs from somewhere other than the pinned archives, and
  // trusts what it installed by a plain manifest. Production never sets it.
  installArtifacts?: (folder: string, version: string) => Promise<void>;
  // A personal cloud runner's: what was read is kept across its sleeps (codex-integrity.ts).
  rememberChecks?: boolean;
  arch?: string; // tests
};

export class CodexCopies {
  readonly dir: string;
  private o: CodexCopiesOptions;
  private integrity: CodexIntegrity;
  private verified = new Map<string, Record<string, string>>();

  private get platform(): string {
    return `${this.o.platform ?? process.platform}-${this.o.arch ?? process.arch}`;
  }

  constructor(o: CodexCopiesOptions) {
    this.o = o;
    this.dir = o.dir;
    this.integrity = new CodexIntegrity(o.rememberChecks ? { remember: path.join(o.dir, 'checked.json') } : {});
  }

  // The `current` link, or on Windows (where a symlink needs admin or
  // Developer Mode) a text file naming the version, as runner releases
  // have it there (launch.mjs, readCurrentLink).
  private get pointer(): string {
    return path.join(this.dir, 'current');
  }

  // What to start Codex from: the link, or on Windows the folder the
  // file names (the pointer itself until there is one).
  get currentLink(): string {
    if ((this.o.platform ?? process.platform) !== 'win32') return this.pointer;
    const v = this.currentVersion();
    return v ? path.join(this.dir, v) : this.pointer;
  }

  state(): CodexState {
    const s = readJsonSync<CodexState>(path.join(this.dir, 'state.json'));
    return { installs: [], ...s };
  }

  private saveState(s: CodexState): void {
    // The newest 50 installs are plenty to see what happened.
    atomicWriteFileSync(path.join(this.dir, 'state.json'), JSON.stringify({ ...s, installs: s.installs.slice(-50) }, null, 2) + '\n');
  }

  // The version `current` names, from the link itself, checked or not.
  private pointedAt(): string | undefined {
    try {
      const v = (this.o.platform ?? process.platform) === 'win32' ? fs.readFileSync(this.pointer, 'utf8').trim() : fs.readlinkSync(this.pointer);
      return path.basename(v) === v ? v : undefined;
    } catch {
      return undefined;
    }
  }

  // The version `current` points at, once its copy checks out.
  currentVersion(): string | undefined {
    const v = this.pointedAt();
    return v && this.has(v) ? v : undefined;
  }

  // Reads what the checks of the current copy, the previous one (the
  // Updates panel offers it back) and a held one need, off this thread and
  // all at once, so the first Codex process after a start doesn't wait on
  // them (codex-integrity.ts prepare). With updates off nothing starts the
  // current copy, so it isn't read.
  async prepare(o: { current: boolean } = { current: true }): Promise<void> {
    if (this.o.installArtifacts) return;
    let versions: Set<string | undefined>;
    try {
      const s = this.state();
      versions = new Set([o.current ? this.pointedAt() : undefined, s.previous, s.hold?.version]);
    } catch {
      return;
    }
    await Promise.all([...versions].map(async (v) => {
      if (!v || !isStableCodexVersion(v)) return;
      const folder = path.join(this.dir, v);
      await this.integrity.prepare(folder, this.artifactPins(v));
    }));
  }

  stopPreparing(): void {
    this.integrity.stop();
  }

  has(version: string): boolean {
    if (!VERSION_RE.test(version)) return false;
    const folder = path.join(this.dir, version);
    const intact = this.o.installArtifacts ? testInstallIntact(folder) : this.integrity.check(folder, this.artifactPins(version));
    return intact && fs.existsSync(path.join(folder, 'node_modules', ...CODEX_PACKAGE.split('/'), 'package.json'));
  }

  newestPin(): string | undefined {
    return Object.keys(CODEX_PINS).filter((v) => pinnedCodexVersion(v, this.platform)).sort(compareVersions).at(-1);
  }

  // The archives this platform's install is made from, and their pins.
  private artifactPins(version: string): Record<string, string> | undefined {
    const platform = this.platform;
    // Also covers a retained version outside the startup read-ahead set.
    if (!Object.hasOwn(CODEX_PINS, version) && !this.verified.has(version) && isStableCodexVersion(version)) {
      try {
        this.verified.set(version, readCodexPins(path.join(this.dir, version), version, platform));
      } catch {
        return undefined;
      }
    }
    const pins = Object.hasOwn(CODEX_PINS, version) ? CODEX_PINS[version] : this.verified.get(version);
    if (!pins?.launcher || !pins[platform]) return undefined;
    return { launcher: pins.launcher, [platform]: pins[platform]! };
  }

  versions(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((n) => VERSION_RE.test(n) && fs.statSync(path.join(this.dir, n)).isDirectory()).sort(compareVersions);
    } catch {
      return [];
    }
  }

  // One install at a time per home, across runners: a dev runner on the
  // same home must never install over this one. A lock whose pid is gone
  // is stale and taken over.
  lock(): boolean {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, '.lock');
    for (let i = 0; i < 2; i++) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
        return true;
      } catch {
        const pid = Number(fs.readFileSync(file, 'utf8').trim());
        if (pid === process.pid) return true;
        if (pid > 0 && alive(pid)) return false;
        fs.rmSync(file, { force: true });
      }
    }
    return false;
  }

  unlock(): void {
    const file = path.join(this.dir, '.lock');
    try {
      if (Number(fs.readFileSync(file, 'utf8').trim()) === process.pid) fs.rmSync(file, { force: true });
    } catch {
      // Not ours, or gone.
    }
  }

  // An install that died part way leaves a <v>.partial folder.
  cleanPartials(): string[] {
    const removed: string[] = [];
    try {
      for (const n of fs.readdirSync(this.dir)) {
        if (!n.endsWith('.partial')) continue;
        fs.rmSync(path.join(this.dir, n), { recursive: true, force: true });
        removed.push(n);
      }
    } catch {
      // No folder yet.
    }
    return removed;
  }

  // Installs a version into <v>.partial, checks it runs and still speaks the
  // protocol the runner uses, then renames it to <v>. A held version is
  // kept too, so "Update anyway" needn't download it again; only activate()
  // makes a version current.
  async install(version: string, opts: { force?: boolean } = {}): Promise<InstallOutcome> {
    if (!VERSION_RE.test(version)) return { kind: 'failed', message: `Not a version: ${version}`, output: '' };
    if (!this.o.installArtifacts && !isStableCodexVersion(version)) return { kind: 'failed', message: 'Expected a stable Codex release', output: '' };
    fs.mkdirSync(this.dir, { recursive: true });
    const partial = path.join(this.dir, `${version}.partial`);
    fs.rmSync(partial, { recursive: true, force: true });
    let output = '';
    try {
      if (this.o.installArtifacts) await this.o.installArtifacts(partial, version);
      else {
        if (!Object.hasOwn(CODEX_PINS, version)) {
          const pins = await fetchCodexPins(partial, version, this.platform);
          this.verified.set(version, pins);
        }
        const pins = this.artifactPins(version);
        if (!pins) throw new Error('Missing verified Codex archive digests');
        await installCodexArtifacts(partial, version, this.o.exec, { platform: this.platform, pins: { [version]: pins } });
      }

      // Nothing extracted runs until every file matches its pinned archive.
      if (!this.o.installArtifacts && !this.integrity.check(partial, this.artifactPins(version))) return this.fail(partial, "Codex's extracted files don't match its pinned archives", output);
      const verify = await this.verify(partial, version);
      output += verify.output;
      if (!verify.binary) return this.fail(partial, verify.message, output);

      let gate: { missing: string[]; added: string[] } = { missing: [], added: [] };
      if (!opts.force) {
        const g = await this.gate(verify.binary);
        output += g.output;
        if (!g.result) return this.fail(partial, g.message, output);
        gate = g.result;
      }
      fs.rmSync(path.join(partial, '.verify-home'), { recursive: true, force: true });
      if (this.o.installArtifacts) recordTestInstall(partial);
      if (!this.o.installArtifacts && !this.integrity.check(partial, this.artifactPins(version))) return this.fail(partial, "Codex's files changed while it was being checked", output);
      const final = path.join(this.dir, version);
      fs.rmSync(final, { recursive: true, force: true });
      fs.renameSync(partial, final);
      if (gate.missing.length) return { kind: 'held', missing: gate.missing, added: gate.added, output };
      return { kind: 'ready', added: gate.added, output };
    } catch (e) {
      return this.fail(partial, (e as Error).message, output || (e as Error).message);
    }
  }

  private fail(partial: string, message: string, output: string): InstallOutcome {
    fs.rmSync(partial, { recursive: true, force: true });
    return { kind: 'failed', message, output };
  }

  // The native binary is found, prints the version and runs app-server.
  private async verify(folder: string, version: string): Promise<{ binary?: string; message: string; output: string }> {
    let found: ReturnType<CodexResolver>;
    try {
      found = this.o.resolve(folder);
    } catch (e) {
      return { message: `Codex's binary wasn't found: ${(e as Error).message}`, output: '' };
    }
    if (!found.native) return { message: "Codex's native binary wasn't found in the install", output: '' };
    const relative = path.relative(fs.realpathSync(folder), fs.realpathSync(found.command));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { message: 'Codex resolved outside its authenticated install', output: '' };
    const v = await this.o.exec(found.command, ['--version'], { timeoutMs: 30_000, cwd: folder, env: codexProbeEnv(folder) });
    if (v.code !== 0 || !v.stdout.includes(version)) return { message: `codex --version said ${JSON.stringify((v.stdout || v.stderr).trim().slice(0, 80))}, not ${version}`, output: v.stdout + v.stderr };
    const help = await this.o.exec(found.command, ['app-server', '--help'], { timeoutMs: 30_000, cwd: folder, env: codexProbeEnv(folder) });
    if (help.code !== 0) return { message: `codex app-server --help failed (exit ${help.code})`, output: help.stdout + help.stderr };
    return { binary: found.command, message: '', output: '' };
  }

  // Offline: Codex writes out its own protocol, and checkSurface compares it
  // with what the runner relies on.
  private async gate(binary: string): Promise<{ result?: { missing: string[]; added: string[] }; message: string; output: string }> {
    const out = fs.mkdtempSync(path.join(this.o.tmpDir ?? os.tmpdir(), 'tb-codex-schema-'));
    try {
      const g = await this.o.exec(binary, ['app-server', 'generate-ts', '--experimental', '--out', out], { timeoutMs: 60_000, cwd: out, env: codexProbeEnv(out) });
      if (g.code !== 0) return { message: `codex app-server generate-ts failed (exit ${g.code})`, output: g.stdout + g.stderr };
      return { result: this.o.checkSurface(out), message: '', output: '' };
    } catch (e) {
      return { message: `The schema check failed: ${(e as Error).message}`, output: '' };
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }

  // Points `current` at an installed version by renaming a new link over
  // it, as runner releases do, so there's never a moment without one.
  activate(version: string): { previous?: string } {
    if (!this.has(version)) throw new Error(`Codex ${version} isn't installed`);
    const before = this.currentVersion();
    const tmp = path.join(this.dir, `.current-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    if ((this.o.platform ?? process.platform) === 'win32') fs.writeFileSync(tmp, version + '\n');
    else fs.symlinkSync(version, tmp);
    fs.renameSync(tmp, this.pointer);
    const s = this.state();
    if (before && before !== version) s.previous = before;
    if (s.previous === version) s.previous = before !== version ? before : undefined;
    s.current = version;
    if (s.hold && compareVersions(version, s.hold.version) >= 0) delete s.hold;
    s.installs.push({ version, at: new Date(this.now()).toISOString(), result: 'activated' });
    this.saveState(s);
    return { previous: before !== version ? before : undefined };
  }

  // A held version's kept copy through the gate again, as the runner's
  // lists may have changed since (a fix landed that takes something off
  // them). undefined when it can't be checked.
  async regate(version: string): Promise<{ missing: string[]; added: string[] } | undefined> {
    if (!this.has(version)) return undefined;
    const v = await this.verify(path.join(this.dir, version), version);
    if (!v.binary) return undefined;
    return (await this.gate(v.binary)).result;
  }

  async checkKept(version: string): Promise<InstallOutcome> {
    const gate = await this.regate(version);
    if (!gate) return { kind: 'failed', message: `Could not check Codex ${version}`, output: '' };
    return gate.missing.length ? { kind: 'held', ...gate, output: '' } : { kind: 'ready', added: gate.added, output: '' };
  }

  // Updates the hold in place (its missing list, its thread), if it's
  // still that version's.
  updateHold(version: string, patch: Partial<CodexHold>): void {
    const s = this.state();
    if (s.hold?.version !== version) return;
    s.hold = { ...s.hold, ...patch };
    this.saveState(s);
  }

  clearHold(version: string): void {
    const s = this.state();
    if (s.hold?.version !== version) return;
    delete s.hold;
    this.saveState(s);
  }

  setHold(hold: CodexHold): void {
    const s = this.state();
    s.hold = hold;
    s.installs.push({ version: hold.version, at: new Date(this.now()).toISOString(), result: 'held', message: hold.reason });
    this.saveState(s);
  }

  recordFailure(version: string, message: string): void {
    const s = this.state();
    s.installs.push({ version, at: new Date(this.now()).toISOString(), result: 'failed', message });
    this.saveState(s);
  }

  // Deletes versions beyond the newest `keep` (current and previous always
  // stay, and a held one, which "Update anyway" uses), but only ones no
  // process runs: not named by the runner's own Codex processes, and not in
  // any process's arguments (`ps -axo args=`: arguments only, never
  // environments).
  cleanup(keep: number, binariesInUse: string[], processArgs: string): string[] {
    const s = this.state();
    const keepSet = new Set<string>([s.current, s.previous, s.hold?.version, this.currentVersion()].filter((v): v is string => !!v));
    const versions = this.versions().reverse(); // newest first
    for (const v of versions) {
      if (keepSet.size >= keep) break;
      keepSet.add(v);
    }
    const inUse = binariesInUse.flatMap((b) => [b, realpath(b)]);
    const removed: string[] = [];
    for (const v of versions) {
      if (keepSet.has(v)) continue;
      const folder = path.join(this.dir, v);
      // Windows paths are compared without case (a command line can say
      // c:\users where the folder is C:\Users).
      const fold = (p: string) => ((this.o.platform ?? process.platform) === 'win32' ? p.toLowerCase() : p);
      const forms = [folder, realpath(folder)].map(fold);
      const args = fold(processArgs);
      const used = inUse.some((b) => forms.some((f) => fold(b) === f || fold(b).startsWith(f + path.sep))) || forms.some((f) => args.includes(f + path.sep) || args.split(/\r?\n/).some((l) => l.trim() === f));
      if (used) continue;
      fs.rmSync(folder, { recursive: true, force: true });
      removed.push(v);
    }
    return removed;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }
}

// The version of the @openai/codex package a path belongs to: an install
// folder, the npm launcher link, or codex.js.
export function codexPackageVersion(start: string): string | undefined {
  const candidates: string[] = [];
  try {
    if (fs.statSync(start).isDirectory()) candidates.push(path.join(start, 'node_modules', ...CODEX_PACKAGE.split('/'), 'package.json'));
  } catch {
    return undefined;
  }
  let dir = path.dirname(realpath(start));
  for (let i = 0; i < 4; i++) {
    candidates.push(path.join(dir, 'package.json'));
    dir = path.dirname(dir);
  }
  for (const c of candidates) {
    const pkg = readJsonSync<{ name?: string; version?: string }>(c);
    if (pkg?.name === CODEX_PACKAGE && typeof pkg.version === 'string') return pkg.version;
  }
  return undefined;
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

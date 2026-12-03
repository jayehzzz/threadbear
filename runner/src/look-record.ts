// A look at a folder's Claude Code settings taken ahead (a new thread's
// page opening, runner/warm-start.ts) and used at Enter only when nothing
// it read has changed since: the look itself is claude-trust.ts's, this
// records what it read and checks that again (docs/protocol/trust.md,
// "Looking ahead").
//
// The guarantee stays the one a look at Enter gives: what the CLI loads is
// what the folder holds as the message goes. Every path the look touches
// is stat'ed (lstat and stat, so a link swapped on the way shows too)
// before it's used, and at Enter each must stat the same: device, inode,
// mode, owner, links, size, and mtime and ctime to the nanosecond. ctime
// moves on every change to a file or a folder's entries (a write, a
// rename, chmod, utimes) and nobody but the kernel sets it, so a change
// since can't stat the same, even with its mtime set back. A folder's
// entries are covered by the folder's own times, its files by theirs.
// What it can't see, it doesn't take (lookPrint says why):
// - anything changed within RACY_MS of the look (a change in the same
//   clock tick as the one it saw would stat the same, as racy-git's), or
//   with a time in the future;
// - a filesystem whose times can't be relied on (network or FUSE ones);
// - a look that ran anything but the git listing claude-trust.ts runs
//   itself, whose own reads are made up for there (nestedSkills).
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { natives, useStandIns } from './trusted-fs.ts';

// Before anything wraps them.
const lstat = fs.lstatSync;
const stat = fs.statSync;
const realpath = fs.realpathSync;
const readlink = fs.readlinkSync;
const statfs = fs.statfsSync;

// Changed within this long before the look began: not taken. HFS+ and
// some Linux filesystems keep times to the second.
export let RACY_MS = 2000;

// For tests, which change a folder and look straight after.
export function setRacyMsForTests(ms: number): void {
  RACY_MS = ms;
}
// More paths than this and the check at Enter, on the runner's main
// thread, would cost more than a moment (a stat pair is a few
// microseconds): the look is taken afresh instead.
export const MAX_PRINTED = 600;
// How long a print is kept for, at most: a new thread's page left open
// (SPARE_MS) and a little more.
export const PRINT_MAX_AGE_MS = 11 * 60_000;

// Filesystems whose ctime moves with every change, by statfs type: on
// Linux by their fixed magic numbers (ext2/3/4, btrfs, xfs, zfs, tmpfs);
// on a Mac, APFS, whose number is the order it registered in (not fixed
// across releases), so it's taken from the system volume, always APFS.
const LINUX_FS = new Set([0xef53, 0x9123683e, 0x58465342, 0x2fc12fc1, 0x01021994]);
function localFs(): Set<number> | undefined {
  if (process.platform === 'linux') return LINUX_FS;
  if (process.platform !== 'darwin') return undefined;
  try {
    return new Set([Number(statfs('/').type)]);
  } catch {
    return undefined;
  }
}

// What a look read, as checked again at Enter: each path's lstat and stat,
// and each realpath it asked for with what it got.
export type LookPrint = {
  paths: [string, string][];
  reals: [string, string][];
  // Each folder and link above those paths (chainSig).
  chain: [string, string][];
  // Paths (p) and folders or links on the way (c), in the order they're
  // checked: as noted, each after what it's reached through.
  order: ['c' | 'p', string][];
  // The environment git and the look go by.
  env: string;
  at: number;
};

// One path's state: `-` for not there, `!CODE` for an error, else what
// identifies its bytes or entries.
function one(get: () => fs.BigIntStats | undefined): string {
  try {
    const s = get();
    if (!s) return '-';
    return `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (e) {
    return `!${(e as NodeJS.ErrnoException).code ?? 'ERR'}`;
  }
}

const lstatSig = (p: string) => one(() => lstat(p, { bigint: true, throwIfNoEntry: false }));
const statSig = (p: string) => one(() => stat(p, { bigint: true, throwIfNoEntry: false }));

export function pathSig(p: string): string {
  return `${lstatSig(p)}|${statSig(p)}`;
}

// A folder or link on the way to a path: which one it is, so one swapped
// for another (a link put in a folder's place, a link pointed elsewhere
// and back, which renames or remakes it) shows before anything is read
// through it. A folder's own times move with every file made in it (home,
// /tmp), so they aren't part of this; a link's do, and nothing else
// changes them.
export function chainSig(p: string): string {
  try {
    const s = lstat(p, { bigint: true, throwIfNoEntry: false });
    if (!s) return '-';
    if (s.isDirectory()) return `${s.dev}:${s.ino}:d`;
    return one(() => s);
  } catch (e) {
    return `!${(e as NodeJS.ErrnoException).code ?? 'ERR'}`;
  }
}

function realOf(p: string): string {
  try {
    return realpath(p);
  } catch (e) {
    return `!${(e as NodeJS.ErrnoException).code ?? 'ERR'}`;
  }
}

export function lookEnv(): string {
  const e = process.env;
  return JSON.stringify([process.platform, e.HOME ?? null, e.PATH ?? null, e.XDG_CONFIG_HOME ?? null, e.GIT_CEILING_DIRECTORIES ?? null]);
}

export class Recorder {
  readonly paths = new Map<string, string>();
  readonly reals = new Map<string, string>();
  readonly chain = new Map<string, string>();
  // Both, in the order they were noted: each after everything it's
  // reached through (the folders above it, and where their links lead).
  readonly order: ['c' | 'p', string][] = [];
  readonly git: { dir: string; args: string[]; ok: boolean }[] = [];
  // Why the look can't be taken ahead, once something says so.
  why?: string;
  readonly start = Date.now();

  // A read by file descriptor is of a file opened by name, noted then.
  note(p: unknown): void {
    if (typeof p === 'number') return;
    if (typeof p !== 'string') {
      this.refuse('the look read a path given as a URL or bytes');
      return;
    }
    const abs = path.resolve(p);
    if (this.paths.has(abs)) return;
    this.above(abs);
    // A link read through (stat, a read) leads on: what it leads to too.
    const target = this.target(abs);
    if (target) {
      this.above(target);
      this.link(target);
    }
    this.paths.set(abs, pathSig(abs));
    this.order.push(['p', abs]);
  }

  // `abs` itself as one on the way (a realpath), with what's above it.
  on(abs: string): void {
    this.above(abs);
    this.link(abs);
  }

  // The folders and links above `abs`, from the top down, as they are
  // before anything is read through them.
  above(abs: string): void {
    const up: string[] = [];
    for (let d = path.dirname(abs); !this.chain.has(d); d = path.dirname(d)) {
      up.push(d);
      if (path.dirname(d) === d) break;
    }
    for (const d of up.reverse()) this.link(d);
  }

  // `p` on the way to a path: and where it leads, when it's a link, as
  // the kernel goes there too (a link to a link: each is on the way).
  private link(p: string, hops = 0): void {
    if (this.chain.has(p)) return;
    this.chain.set(p, chainSig(p));
    this.order.push(['c', p]);
    if (hops > 40) {
      this.refuse(`${p} goes through more links than a look taken ahead follows`);
      return;
    }
    const target = this.target(p);
    if (!target) return;
    this.above(target);
    this.link(target, hops + 1);
  }

  // Where the link `p` leads, as the kernel goes: a relative one from the
  // real folder it's in, not the one named (a `..` there goes up from
  // where the folder really is). One that goes into a folder and back out
  // (`a/../b`, where `a` could be a link) isn't followed here. Undefined
  // for one that isn't a link.
  private target(p: string): string | undefined {
    let to: string;
    try {
      to = readlink(p);
    } catch {
      return undefined;
    }
    if (/(^|\/)(?!\.\.(\/|$))[^/]+\/(.*\/)?\.\.(\/|$)/.test(to)) {
      this.refuse(`${p} leads through ${to}, which a look taken ahead doesn't follow`);
      return undefined;
    }
    if (path.isAbsolute(to)) return path.resolve(to);
    try {
      return path.resolve(realpath(path.dirname(p)), to);
    } catch {
      this.refuse(`couldn't tell where ${p} leads`);
      return undefined;
    }
  }

  refuse(why: string): void {
    this.why ??= why;
  }
}

// The look under way with a recorder, if any.
export let recording: Recorder | undefined;

type AnyFn = (...args: never[]) => unknown;
const NOTED = ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'readdirSync', 'openSync', 'accessSync', 'readlinkSync'] as const;
// Reads a look doesn't make: one that does is one this can't vouch for.
const REFUSED = ['opendirSync', 'globSync', 'readvSync', 'statfsSync', 'watch', 'watchFile'] as const;

// Runs `fn` (a look) with every read it makes recorded.
export function record<T>(fn: () => T): { value: T; rec: Recorder } {
  if (recording) throw new Error('A recorded look is already under way.');
  const rec = new Recorder();
  const fsx = fs as unknown as Record<string, AnyFn & { native?: AnyFn }>;
  const saved = new Map<string, AnyFn & { native?: AnyFn }>();
  for (const name of [...NOTED, ...REFUSED, 'realpathSync'] as const) saved.set(name, fsx[name]);
  // The calls go on to trusted-fs.ts's own functions, which the trust code
  // reads with too (through these stand-ins while this runs), not to
  // whatever node:fs holds now.
  const own = natives as unknown as Record<string, AnyFn & { native?: AnyFn }>;
  const standIns: Record<string, AnyFn & { native?: AnyFn }> = {};
  for (const name of NOTED) {
    const orig = own[name]!;
    fsx[name] = standIns[name] = function noted(this: unknown, ...args: unknown[]) {
      rec.note(args[0]);
      return (orig as (...a: unknown[]) => unknown).apply(fs, args);
    } as AnyFn;
  }
  for (const name of REFUSED) {
    const orig = own[name]!;
    fsx[name] = standIns[name] = function refused(this: unknown, ...args: unknown[]) {
      rec.refuse(`the look used fs.${name}`);
      return (orig as (...a: unknown[]) => unknown).apply(fs, args);
    } as AnyFn;
  }
  const origReal = own.realpathSync!;
  // A realpath is checked by asking again, which follows the same links:
  // not by its folders' times, which change with every file made in them
  // (/tmp, home).
  const real = function realNoted(this: unknown, ...args: unknown[]) {
    if (typeof args[0] !== 'string') rec.refuse('the look read a path given as a URL or bytes');
    const abs = path.resolve(String(args[0]));
    rec.on(abs);
    let out: unknown;
    try {
      out = (origReal as (...a: unknown[]) => unknown).apply(fs, args);
    } catch (e) {
      if (!rec.reals.has(abs)) rec.reals.set(abs, `!${(e as NodeJS.ErrnoException).code ?? 'ERR'}`);
      throw e;
    }
    if (!rec.reals.has(abs)) rec.reals.set(abs, String(out));
    return out;
  } as AnyFn & { native?: AnyFn };
  // The native one the same way (Windows' realPath), never unrecorded.
  const origNative = origReal.native!;
  real.native = function nativeNoted(this: unknown, ...args: unknown[]) {
    rec.refuse('the look used fs.realpathSync.native');
    return (origNative as (...a: unknown[]) => unknown).apply(fs, args);
  } as AnyFn;
  fsx.realpathSync = standIns.realpathSync = real;
  syncBuiltinESMExports();
  recording = rec;
  const was = useStandIns(standIns);
  try {
    return { value: fn(), rec };
  } finally {
    useStandIns(was);
    recording = undefined;
    for (const [name, f] of saved) fsx[name] = f;
    syncBuiltinESMExports();
  }
}

// What a recorded look read, for checking again later; or why it can't be.
// `racy`: only for having changed lately, which a later look may not be.
export function lookPrint(rec: Recorder): { print: LookPrint } | { why: string; racy?: true } {
  if (rec.why) return { why: rec.why };
  const local = localFs();
  if (!local) return { why: `looks aren't taken ahead on ${process.platform}` };
  const count = rec.paths.size + rec.chain.size;
  if (count > MAX_PRINTED) return { why: `the look read ${count} paths, more than it's worth checking again` };
  const newest = BigInt(rec.start - RACY_MS) * 1_000_000n;
  const now = BigInt(Date.now()) * 1_000_000n;
  // A path for each device, to ask its filesystem of: never a link's
  // lstat, as statfs follows the link to whatever it leads to (its own
  // device is its folder's, which is on the way and asked of itself).
  const devs = new Map<string, string>();
  for (const [p, sig] of [...rec.paths, ...rec.chain]) {
    for (const [i, half] of sig.split('|').entries()) {
      if (half === '-' || half.startsWith('!')) continue;
      const [dev, , mode, , , , , mtime, ctime] = half.split(':');
      const link = i === 0 && ctime !== undefined && (Number(mode) & 0o170000) === 0o120000;
      if (!link && !devs.has(dev)) devs.set(dev, p);
      // A folder on the way: no times kept.
      if (ctime === undefined) continue;
      if (BigInt(ctime) > newest || BigInt(mtime) > now) return { why: `${p} changed too lately to tell a later change from it`, racy: true };
    }
  }
  for (const p of devs.values()) {
    let type: number;
    try {
      type = Number(statfs(p).type);
    } catch {
      return { why: `can't tell what filesystem ${p} is on` };
    }
    if (!local.has(type)) return { why: `${p} is on a filesystem (type ${type}) whose times can't be relied on` };
  }
  return { print: { paths: [...rec.paths], reals: [...rec.reals], chain: [...rec.chain], order: rec.order, env: lookEnv(), at: rec.start } };
}

// Whether everything the look read is as it was then; or what isn't.
// In the order noted, so each is checked after everything it's reached
// through (the folders above it and where links lead, not just the
// folders above it by name), each path's lstat before its stat, stopping
// at the first that differs: a folder swapped for a link into somewhere
// that hangs (a stalled mount) shows before anything resolves through it.
export function printHolds(print: LookPrint, now = Date.now()): string | undefined {
  if (now - print.at > PRINT_MAX_AGE_MS || now < print.at) return 'the look is too old';
  if (print.env !== lookEnv()) return 'the environment changed';
  const chain = new Map(print.chain);
  const paths = new Map(print.paths);
  if (print.order.length !== chain.size + paths.size) return 'the look is malformed';
  for (const [kind, p] of print.order) {
    const sig = kind === 'c' ? chain.get(p) : paths.get(p);
    if (sig === undefined) return 'the look is malformed';
    if (kind === 'c') {
      if (chainSig(p) !== sig) return `${p} changed`;
      continue;
    }
    const [l, st] = sig.split('|');
    if (lstatSig(p) !== l || statSig(p) !== st) return `${p} changed`;
  }
  for (const [p, real] of print.reals) if (realOf(p) !== real) return `${p} now leads elsewhere`;
  return undefined;
}

// The hash a runner from before repo trust kept for each patch version
// you trusted (patch-trust.json, "threadbear-patch-3"), worked out the way
// it was, only to carry those approvals over once (patch-trust.ts,
// migrate): a folder whose patches hash to one it had trusted is trusted
// as a repo, and the scripts outside `.threadbear/` that version ran are
// approved as they were. It trusts nothing that wasn't trusted before.
//
// As that runner made it, short of the commands a patch builds from
// constants (`'./scripts/' + 'x.sh'`), which it also followed: a patch
// with one hashes differently here, and its folder asks once.
// Delete once every runner has moved over (they all have by early 2027).
import os from 'node:os';
import path from 'node:path';
import { digestOf } from './trusted-fs.ts';
import { hashFileCached, isStandardRuntimeBinary, looksRunnable, MAX_READ_BYTES, reachOf, reachOfCommand, Reads } from './script-trust.ts';
import { bareImport } from './tracked-packages.ts';
import { IS_WINDOWS } from './platform.ts';
import { isFile, namedPaths, PICTURES, realpath, repoTop, resolveHelper, SCANNED, scanModule, scriptScan } from './module-scan.ts';

const HASH_TAG = 'threadbear-patch-3';
const MAX_HELPERS = 100;
const CONTROL = /[\u0000-\u001f\u007f]/;
const stringify = JSON.stringify;
const sha256 = (data: Buffer | string) => digestOf('sha256', data);

type Dep = { path: string; sha256?: string };
export type LegacyHash = { hash: string; deps: Dep[]; incomplete?: string; blocked?: Record<string, string>; bins?: string[] };

function isInside(dir: string, parent: string): boolean {
  const rel = path.relative(parent, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function legacyPatchHash(file: string): LegacyHash {
  // Every file is read once, through `reads`: the bytes scanned are the
  // bytes hashed, and the patch's own code is imported from them
  // (patches.ts), never read from the folder again.
  const reads = new Reads();
  const root = reads.real(path.resolve(file)) ?? path.resolve(file);
  // A fifo named like a patch would hold the read (and the runner) for ever.
  const text = isFile(root) ? reads.read(root) : undefined;
  if (!text) throw new Error(`can't read ${file}`);
  const own = sha256(text);
  const resolve = (dir: string, spec: string) => resolveHelper(dir, spec, reads);
  // The folder holding `.threadbear/`: where its commands run (a thread's
  // folder, or the worktree's root for setup), so `./setup.sh` is there.
  // The folder holding the patch file as it's named, not its real one: for
  // a patch file that's a link into another folder, its commands still run
  // from beside the link (bindAutomatic, actions, live `sh`), so that's
  // where the scripts they run, and theirs in turn, are followed from.
  // From the real one, a script's own `./helper.sh` was followed in the
  // other folder while the one beside the link ran, unhashed (Codex's
  // review, 9 Nov). Its imports are still followed from the real file, as
  // Node loads them.
  const folder = realpath(path.dirname(path.dirname(path.dirname(path.resolve(file)))));
  const seen = new Set([root]);
  const deps: Dep[] = [];
  // The patch's import graph: what Node loads, served from these bytes.
  const code = new Map<string, Buffer>([[root, text]]);
  const edges = new Map<string, Map<string, string>>();
  const unnamed = new Set<string>();
  let incomplete: string | undefined;
  const add = (dep: Dep): boolean => {
    if (deps.length >= MAX_HELPERS) {
      incomplete ??= `patch trust follows at most ${MAX_HELPERS} local files, and this patch reaches more.`;
      return false;
    }
    deps.push(dep);
    return true;
  };
  const named = new Set<string>();
  // Every string in the patch and its helpers: any could be a command it
  // runs (an action's `run`, `sh("node scripts/x.mjs")` in a live function).
  const commands = new Set<string>();
  const queue: { from: string; text: string; shipped?: boolean }[] = [{ from: root, text: text.toString('utf8') }];
  const top = repoTop(realpath(folder));
  scan: while (queue.length) {
    const { from, text: src, shipped } = queue.shift()!;
    const { specifiers, packages, strings, problem } = scanModule(src, from);
    // A package the repo ships is followed for what it loads, not read
    // for commands: those are the patch's own.
    if (!shipped) for (const s of strings) if (commands.size < 2000 && /\S/.test(s) && s.length < 2000) commands.add(s);
    // A bare import of a package inside the repo: every file the repo
    // commits under node_modules is hashed and followed like a helper
    // (tracked-packages.ts), so a pull that changes a committed
    // node_modules/zod asks again; an installed package isn't. One git
    // can't vouch for refuses the patch.
    for (const spec of packages) {
      const bare = bareImport(path.dirname(from), spec, top, reads);
      if (!bare) continue;
      if ('problem' in bare) {
        incomplete ??= `${from === root ? path.basename(root) : path.relative(path.dirname(root), from)} imports ${spec}, and ${bare.problem}`;
        continue;
      }
      for (const f of bare.files) {
        if (seen.has(f)) continue;
        seen.add(f);
        if (!add({ path: f })) break scan;
        const bytes = isFile(f) ? reads.read(f) : undefined;
        if (!bytes) continue;
        code.set(f, bytes);
        if (SCANNED.includes(path.extname(f))) queue.push({ from: f, text: bytes.toString('utf8'), shipped: true });
      }
    }
    if (problem && !incomplete) {
      const name = from === root ? path.basename(root) : path.relative(path.dirname(root), from);
      incomplete =
        problem.kind === 'parse'
          ? `patch trust can't read ${name} (${problem.code}, line ${problem.line}), so it can't check what it loads.`
          : `patch trust can't check what ${name} line ${problem.line} loads (\`${problem.code}\`). Import local files by a plain path, like './lib/x.ts', and it can.`;
    }
    for (const spec of specifiers) {
      const target = resolve(path.dirname(from), spec);
      if (!edges.has(from)) edges.set(from, new Map());
      edges.get(from)!.set(spec, target);
      if (seen.has(target)) continue;
      seen.add(target);
      if (!add({ path: target })) break scan;
      const bytes = isFile(target) ? reads.read(target) : undefined;
      if (!bytes) continue; // hashed as missing below
      code.set(target, bytes);
      if (SCANNED.includes(path.extname(target))) queue.push({ from: target, text: bytes.toString('utf8'), ...(shipped ? { shipped } : {}) });
    }
    if (shipped) continue;
    // Named files are hashed, and what a named script runs in turn is
    // followed below (script-trust.ts). From both places a path is read
    // from, each that's there: the first alone left the folder's own
    // `./setup.sh` out whenever the patch folder had one of the same name.
    // A command that `cd`s first isn't worked out here; automaticCommand
    // refuses one that runs by itself.
    // Only code (looksRunnable): a data file the patch names, like the
    // `./state.json` it writes, would change the hash every run.
    for (const spec of namedPaths(src)) {
      const tries = [path.resolve(path.dirname(from), spec), path.resolve(folder, spec)];
      for (const t of tries) {
        if (!looksRunnable(t)) continue;
        const target = isFile(t) ? reads.real(t) : undefined;
        if (!target) {
          reads.real(t);
          unnamed.add(t);
          continue;
        }
        named.add(target);
        if (seen.has(target)) continue;
        seen.add(target);
        if (!add({ path: target })) break scan;
      }
    }
  }
  // What each named script runs, reads and sources, followed through
  // shells, package scripts and imports: a trusted `./setup.sh` that runs
  // `./helper.sh` ran a changed helper unasked (Daybreak verify-fix,
  // 5 Nov). Its own bound, so a big script doesn't stop the patch loading.
  const opts = { folder: realpath(folder), top, scanJs: scriptScan, resolveImport: resolve, namedPaths, reads };
  let blocked: Record<string, string> | undefined;
  const resolvedBins = new Set<string>();
  const home = os.homedir();
  const noteBins = (bins?: string[]) => {
    for (const b of bins ?? []) {
      if (!isStandardRuntimeBinary(b, home)) resolvedBins.add(b);
    }
  };
  for (const script of named) {
    if (!isInside(script, top) || PICTURES.includes(path.extname(script).toLowerCase())) continue;
    const reach = reachOf(script, opts);
    for (const f of reach.files) {
      if (seen.has(f)) continue;
      seen.add(f);
      deps.push({ path: f });
    }
    noteBins(reach.resolvedBins);
    for (const m of reach.missing) unnamed.add(m);
    if (reach.problem) (blocked ??= {})[script] = reach.problem;
  }
  // Each string followed as a command from the folder, for the files it
  // names in any form (`node scripts/deploy.mjs` left deploy.mjs out when
  // only `./` paths counted: Daybreak verify-fix, 5 Nov). An action runs
  // only when pressed, so what can't be followed doesn't stop it; a
  // command worked out in code is checked as it loads (actionFiles).
  if (isInside(realpath(folder), top)) {
    for (const command of commands) {
      const reach = reachOfCommand(command, 'the command', opts);
      for (const f of reach.files) {
        if (seen.has(f) || PICTURES.includes(path.extname(f).toLowerCase())) continue;
        seen.add(f);
        deps.push({ path: f });
      }
      noteBins(reach.resolvedBins);
      for (const m of reach.missing) if (unnamed.size < 2000) unnamed.add(m);
      // A Windows network or device path could be a file of the repo's
      // under another name, and can't be hashed: the patch can't be trusted
      // (an action's command that can't be followed is let go, but this one
      // may hide the very file that runs).
      if (reach.refused) incomplete ??= `patch trust won't follow ${reach.refused}: it could be a file in the repo under another name, so trusting the patch couldn't cover it.`;
    }
  }
  // Windows: what a command run in the folder by a bare name could turn
  // out to be (script-trust.ts, besideRun), for the commands a patch works
  // out in code too, which aren't followed here: hashed, and the list of
  // them watched, so a program dropped there asks again.
  if (IS_WINDOWS && isInside(realpath(folder), top)) {
    for (const f of reachOfCommand(':', 'the folder', opts).files) {
      if (seen.has(f)) continue;
      seen.add(f);
      deps.push({ path: f });
    }
  }
  const missing = [...unnamed];
  for (const m of missing) if (!reads.links.has(m)) reads.real(m);
  const dir = path.dirname(root);
  const pairs = deps
    .map((d): [string, string] => {
      const bytes = isFile(d.path) ? reads.read(d.path) : undefined;
      const h = bytes ? sha256(bytes) : 'missing';
      if (bytes) d.sha256 = h;
      return [path.relative(dir, d.path), h];
    })
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  // User-owned PATH executables resolved by patch commands/hooks (Codex #5):
  // hashed into the patch digest and watched via `reads.watch` so editing
  // `~/bin/cat` invalidates the cached hash and asks again.
  const bins = [...resolvedBins].sort();
  const binPairs: [string, string][] = [];
  for (const b of bins) {
    reads.watch(b);
    binPairs.push([b, isFile(b) ? (hashFileCached(b) ?? 'missing') : 'missing']);
  }
  // A path with a newline or another control character in it is refused,
  // not hashed: nothing real needs one, and it's how version 2's encoding
  // was fooled (below).
  const odd = pairs.find(([p]) => CONTROL.test(p));
  if (odd) incomplete ??= `patch trust won't follow ${JSON.stringify(odd[0])}: a path with a newline or another control character in it.`;
  // A file too big to read can't be hashed, so nothing that reaches it can
  // be trusted.
  const huge = [...reads.tooBig][0];
  if (huge) incomplete ??= `patch trust can't read ${path.relative(path.dirname(root), huge)}: it's over ${MAX_READ_BYTES / 1024 / 1024} MB.`;
  const extra = { ...(incomplete ? { incomplete } : {}), ...(blocked ? { blocked } : {}), ...(bins.length ? { bins } : {}) };
  const payload = binPairs.length ? [HASH_TAG, own, pairs, binPairs] : [HASH_TAG, own, pairs];
  const hash = sha256(stringify(payload));
  // Kept to tell whether a cached hash still holds; the bytes only for
  // the code that's imported.
  reads.bytes.clear();
  reads.texts.clear();
  reads.parsed.clear();
  return { hash, deps, ...extra };
}

// Unit tests may inspect fixture accounts, never the machine's accounts.
// HOME alone is insufficient: a copied environment can still name live
// CODEX_HOME/XDG folders, and a caught filesystem error can hide a leak.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';

// A container's uid may have no passwd entry, or name a home that doesn't
// exist. Preserve both the OS home and the caller's HOME when available.
const homes = new Set([process.env.HOME, process.env.USERPROFILE].filter((p): p is string => Boolean(p)));
// A test worker starts after its parent's preload already replaced HOME.
// Keep the first caller's homes guarded through every later preload.
try {
  const inherited: unknown = JSON.parse(process.env.THREADBEAR_TEST_GUARDED_HOMES ?? '[]');
  if (Array.isArray(inherited)) for (const home of inherited) if (typeof home === 'string' && home) homes.add(home);
} catch { /* A standalone run can still guard its own HOME. */ }
try { homes.add(os.userInfo().homedir); } catch { /* HOME is enough in a uid-only container. */ }
const resolve = fs.realpathSync.native;
for (const home of [...homes]) {
  try { homes.add(resolve(home)); } catch { /* Still guard its lexical path. */ }
}
process.env.THREADBEAR_TEST_GUARDED_HOMES = JSON.stringify([...homes]);
const codeRoot = resolve(path.join(import.meta.dirname, '../../..'));
// Folders tests and their scripts make are the usual 755, whatever the
// machine's umask: the cloud box's 002 made them group-writable, and the
// checks for a shared folder (private-dir.mjs, dev-app.ts) refused them.
if (process.platform !== 'win32') process.umask(0o022);
const testHome = resolve(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-unit-home-')));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
delete process.env.GEMINI_HOME;
// On check hosts TMPDIR is under the real home. Trust scans walk a
// fixture's ancestors up to HOME, so its temp files must be below HOME too.
// Private whatever the umask: a 002 umask (the cloud box) made it 775, and
// private-dir.mjs then refused every folder under it as shared.
const temp = path.join(testHome, 'tmp');
fs.mkdirSync(temp, { mode: 0o700 });
for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = temp;
for (const [name, suffix] of Object.entries({ XDG_CONFIG_HOME: '.config', XDG_DATA_HOME: '.local/share', XDG_CACHE_HOME: '.cache', XDG_STATE_HOME: '.local/state', CODEX_HOME: '.codex' })) {
  process.env[name] = path.join(testHome, suffix);
}
// A test that needs an override supplies its own; never inherit the live
// runner's data, account folders, config files or thread credentials.
for (const name of Object.keys(process.env)) {
  if (/^THREAD(?:BEAR|BARE)_(?:HOME|DATA_DIR|RUNNER_HOME|CLAUDE_MAIN_DIR|CLAUDE_MAIN_JSON|ACCOUNTS_DIR|CODEX_MAIN_DIR|TOKEN_STATS_LIMITS|CURSOR_PATH|OPENCODE_PATH|ANTIGRAVITY_PATH|GROK_PATH|THREAD_KEY|THREAD_ID|URL|LOG)$/.test(name) || /^OPENCODE_CONFIG(?:_DIR|_CONTENT)?$/.test(name)) delete process.env[name];
}

const roots = [...homes].flatMap((home) => ['.claude', '.claude.json', '.codex', '.cursor', '.gemini', '.grok', '.opencode', '.config/opencode', '.local/share/opencode', 'Library/Application Support/Token Stats', 'Library/Application Support/Threadbear'].map((p) => path.join(home, p)));
const violations = new Map<string, string>();
const canonical = new Map<string, string>();
let clearQueued = false;
function forbidden(file: string): boolean {
  return roots.some((root) => file === root || file.startsWith(root + path.sep));
}
function reject(file: string): never {
  const error = new Error(`Unit test reached a real account folder: ${file}`);
  if (!violations.has(file)) violations.set(file, error.stack ?? error.message);
  throw error;
}
function canonicalPath(named: string): string {
  // The kernel refuses paths this long. Do not walk thousands of missing
  // ancestors in malformed-path tests just to discover the same failure.
  if (Buffer.byteLength(named) > 4096) return named;
  // Reuse ancestors during one synchronous scan. Clear on filesystem
  // changes and before another turn can observe a subprocess's changes.
  if (!clearQueued) {
    clearQueued = true;
    queueMicrotask(() => { canonical.clear(); clearQueued = false; });
  }
  let ancestor = named;
  const missing: string[] = [];
  while (true) {
    try {
      const real = canonical.get(ancestor) ?? resolve(ancestor);
      canonical.set(ancestor, real);
      for (const p of missing) canonical.set(p, path.join(real, path.relative(ancestor, p)));
      return path.join(real, path.relative(ancestor, named));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') return named;
    }
    missing.push(ancestor);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return named;
    ancestor = parent;
  }
}
// A PATH folder holding a symlink into a real account folder (for example,
// Codex's standalone ~/.local/bin/codex -> ~/.codex/packages/...) can trip the
// guard during case-insensitive PATH lookups. Read only link targets, never
// what they point to.
function linksIntoAccounts(dir: string): boolean {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  return entries.some((entry) => {
    if (!entry.isSymbolicLink()) return false;
    try { return forbidden(path.resolve(dir, fs.readlinkSync(path.join(dir, entry.name)))); } catch { return false; }
  });
}
// Antigravity prepends a temp shim directory (`ANTIGRAVITY_PLUGIN_SHIM_DIR`,
// `<tmpdir>/agy-plugin-cli-<digits>`) to PATH, which trips script-trust's
// temporary-PATH rejection without matching real account folders. Drop only
// that specific shim so tests that intentionally prepend fixture temp bin/
// folders still keep them.
const agyShimDirs = new Set<string>();
if (process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR) {
  const shim = path.resolve(process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR);
  agyShimDirs.add(shim);
  agyShimDirs.add(canonicalPath(shim));
}
function isAgyPluginShim(resolved: string, canonical: string): boolean {
  if (agyShimDirs.has(resolved) || agyShimDirs.has(canonical)) return true;
  return /^agy-plugin-cli-[A-Za-z0-9_-]+$/.test(path.basename(canonical));
}
// check-remote.sh puts its Cargo cache on PATH for desktop builds. On
// Tinker Desk, reading that folder can block on macOS asking for access to
// removable storage. Drop that entry before resolving or reading it.
const hostCargoBins = process.env.THREADBEAR_CHECK_SHARED_TARGET === '1'
  ? new Set([...homes].map((home) => path.resolve(home, '.cache/threadbear-check/gpui/cargo/bin'))) : undefined;
// A thread inherits the installed release's bin directory. Probing every
// PATH entry must not probe that release or accidentally invoke its tb.
process.env.PATH = (process.env.PATH ?? '').split(path.delimiter).filter((p) => {
  if (!p) return true;
  const resolved = path.resolve(p);
  if (hostCargoBins?.has(resolved)) return false;
  const dir = canonicalPath(resolved);
  return !forbidden(resolved) && !forbidden(dir) && !isAgyPluginShim(resolved, dir) && !linksIntoAccounts(dir);
}).join(path.delimiter);

// readlink and lstat read a link itself, not where it points, so only its
// folder is resolved. A process lookup readlinks /proc/<pid>/fd/*, and the
// self-updater's output goes to a log in the real data folder. A trailing
// separator or a last part of . or .. makes them follow it after all.
function check(file: unknown, follow = true): void {
  if (typeof file !== 'string' && !Buffer.isBuffer(file) && !(file instanceof URL)) return;
  const raw = file instanceof URL ? fileURLToPath(file) : file.toString();
  if (!follow && /(?:^|[\\/])\.{0,2}$|[\\/]$/.test(raw)) follow = true;
  const named = path.resolve(raw);
  // Resolve existing ancestors too, so a fixture symlink cannot lead back
  // into a real login, even when the requested leaf doesn't exist yet.
  // The runner also checks its own update clone, inside its real data
  // dir. Its source and dependencies are fixtures, not live runner data.
  if (forbidden(named) && named !== codeRoot && !named.startsWith(codeRoot + path.sep)) reject(named);
  const canonical = follow ? canonicalPath(named) : path.join(canonicalPath(path.dirname(named)), path.basename(named));
  if (forbidden(canonical) && canonical !== codeRoot && !canonical.startsWith(codeRoot + path.sep)) reject(named);
}

// Patch both forms: several production callers swallow ENOENT, so the
// exit check below also fails the file after any attempted forbidden read.
for (const target of [fs, fs.promises]) {
  for (const name of ['access', 'exists', 'lstat', 'open', 'openAsBlob', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'stat', 'statfs', 'watch', 'watchFile', 'createReadStream', 'writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'chmod', 'chown', 'utimes', 'truncate', 'createWriteStream', 'copyFile', 'cp', 'rename', 'link', 'symlink']) {
    for (const key of [name, name + 'Sync']) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (typeof descriptor?.value !== 'function') continue;
      const original = descriptor.value;
      const mutates = /^(?:open|write|append|mk|rm|unlink|chmod|chown|utimes|truncate|createWrite|copy|cp|rename|link|symlink)/.test(name);
      const guarded = function (this: unknown, file: unknown, ...args: unknown[]) {
        if (mutates) canonical.clear();
        try {
          // A relative symlink target is relative to the new link, not
          // cwd, and creating it reads no target. Guard the destination;
          // later reads through the link still check its resolved target.
          if (name !== 'symlink') check(file, name !== 'readlink' && name !== 'lstat');
          if (['copyFile', 'cp', 'rename', 'link', 'symlink'].includes(name)) check(args[0]);
        } catch (error) {
          if (target === fs.promises) return Promise.reject(error);
          throw error;
        }
        if (mutates && typeof args.at(-1) === 'function') {
          const callback = args.at(-1) as (...values: unknown[]) => unknown;
          args[args.length - 1] = (...values: unknown[]) => { canonical.clear(); return callback(...values); };
        }
        // Windows: a folder can't go while a process still has it as its
        // working directory, and a patch's loader child (patches.ts) starts
        // in the folder it reads and takes a moment to exit after it has
        // answered. Every recursive removal retries for a few seconds there,
        // as Node's own option does (panel-buttons' "a folder gone by the
        // press" failed on EPERM from 20 Nov). Elsewhere a fake agent killed
        // a moment before can still be writing its log into the folder, and
        // the removal fails ENOTEMPTY (acp-grok on Ubuntu, 15 Dec), which
        // Node's retries cover too.
        if (name === 'rm') {
          const opts = args[0] as fs.RmOptions | undefined;
          if (opts && typeof opts === 'object' && opts.recursive && opts.maxRetries === undefined) args[0] = { ...opts, maxRetries: 10, retryDelay: 100 };
        }
        const result = Reflect.apply(original, this, [file, ...args]);
        if (mutates) {
          canonical.clear();
          if (target === fs.promises) return (result as Promise<unknown>).finally(() => canonical.clear());
        }
        return result;
      };
      // fs.realpathSync.native is used to canonicalise paths too.
      if (typeof original.native === 'function') Object.assign(guarded, { native: (file: unknown, ...args: unknown[]) => { check(file); return original.native(file, ...args); } });
      Object.defineProperty(target, key, { ...descriptor, value: guarded });
    }
  }
}
// Synchronous git/ln calls can replace a link without yielding to the
// microtask that clears the cache, so invalidate around them as well.
for (const key of ['spawnSync', 'execSync', 'execFileSync'] as const) {
  const original = childProcess[key];
  Object.defineProperty(childProcess, key, { configurable: true, writable: true, value: (...args: unknown[]) => {
    canonical.clear();
    try { return Reflect.apply(original, childProcess, args); } finally { canonical.clear(); }
  } });
}
syncBuiltinESMExports();
process.on('exit', () => {
  if (violations.size) {
    console.error('Unit tests accessed real account folders:\n' + [...violations.values()].join('\n'));
    process.exitCode = 1;
  }
  // A child finishing its shutdown can still have a file open here.
  // Cleanup must not hide a violation or fail an otherwise passing test.
  try { fs.rmSync(testHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* Temporary files can be swept later. */ }
});

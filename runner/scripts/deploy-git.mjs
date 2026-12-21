// Git reads for setup/deployment use the same hostile-repository boundary
// as the runner. Node 24 strips these modules' types; no packages are needed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { untrustedGitRunSync, createIsolatedGitEnv, gitProgram, verifyGitObjectsSync, verifyPreviewObjectsSync, movesMainByHand, NOT_ON_MAIN } from '../src/safe-git.ts';

export function isolatedGit(home, args, input, extraEnv = {}) {
  const env = { ...createIsolatedGitEnv(home), ...extraEnv };
  return spawnSync(gitProgram(), args, { env, input, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', timeout: 60_000 });
}

export const verifyRepositoryObjects = verifyGitObjectsSync;

export function gitResult(cwd, args, opts = {}) {
  return untrustedGitRunSync(cwd, args, { timeoutMs: 30_000, ...opts });
}

export function git(cwd, args, opts = {}) {
  const r = gitResult(cwd, args, { ...opts, bytes: opts.encoding === 'buffer' });
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return opts.encoding === 'buffer' ? r.bytes : r.stdout.trim();
}

// In an agent's shell, a checkout on main isn't one to merge or replay into
// by hand (safe-git.ts, movesMainByHand): scripts/merge-prepared.mjs asks
// before it starts. A fork whose main moves by hand has said so in its
// config, as for the hooks.
export function refuseOnMain(cwd) {
  if (!movesMainByHand()) return;
  const flag = (key) => gitResult(cwd, ['config', '--type=bool', '--get', key]).stdout.trim() === 'true';
  const head = gitResult(cwd, ['symbolic-ref', '-q', 'HEAD']).stdout.trim();
  // Capitals count where the disk doesn't tell them apart, as for the hooks.
  if (head !== 'refs/heads/main' && !(/^refs\/heads\/main$/i.test(head) && flag('core.ignorecase'))) return;
  if (flag('threadbear.pushMainByHand')) return;
  throw new Error(NOT_ON_MAIN);
}

// Run as a command in an agent's shell, any git at all goes through here
// with no hooks, a move of main among it. So there it runs with this
// checkout's own scripts/git-hooks as its hooks and nothing else's: the
// three that refuse a hand push or move of main, from the same tree as this
// file, never the target's .git/hooks. Anywhere else (a person's terminal,
// setup, the runner) it runs none, as before.
//
// Only on the repo this file is in: pointed at another project, it is
// plain hook-free git as before, and that project's main is its own
// business. And from a copy made before the command, in a folder of its
// own: a merge writes the incoming files before git asks the hook, so one
// that deletes or replaces scripts/git-hooks/reference-transaction would
// have chosen the hook it was asked by (both Codex's review, 10 Dec 2026).
// `done` takes the copy away.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OWN_HOOKS = path.resolve(HERE, '..', '..', 'scripts', 'git-hooks');
const HOOK_NAMES = ['pre-push', 'reference-transaction', 'pre-rebase'];

// The shared .git of the checkout a folder is in, read from the files
// themselves (a worktree's .git is a file naming its own, which names the
// shared one), or nothing: no git runs to find out whose hooks git gets.
function commonGitDir(start) {
  try {
    for (let dir = fs.realpathSync(start); ; dir = path.dirname(dir)) {
      const dot = path.join(dir, '.git');
      const st = fs.statSync(dot, { throwIfNoEntry: false });
      if (st?.isDirectory()) return fs.realpathSync(dot);
      if (st?.isFile()) {
        const named = /^gitdir: (.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1]?.trim();
        if (!named) return undefined;
        const own = path.resolve(dir, named);
        const shared = fs.existsSync(path.join(own, 'commondir')) ? path.resolve(own, fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim()) : own;
        return fs.realpathSync(shared);
      }
      if (path.dirname(dir) === dir) return undefined;
    }
  } catch { return undefined; }
}

export function byHandArgs(cwd, args) {
  const plain = { args, done: () => {} };
  if (!movesMainByHand() || !fs.existsSync(path.join(OWN_HOOKS, 'reference-transaction'))) return plain;
  const own = commonGitDir(HERE);
  if (!own || own !== commonGitDir(cwd)) return plain;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threadbear-hooks-'));
  for (const name of HOOK_NAMES) {
    if (!fs.existsSync(path.join(OWN_HOOKS, name))) continue;
    fs.copyFileSync(path.join(OWN_HOOKS, name), path.join(dir, name));
    fs.chmodSync(path.join(dir, name), 0o755);
  }
  return { args: ['-c', `core.hooksPath=${dir}`, ...args], done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function refuseSubstitutes(cwd) {
  const replaced = git(cwd, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/']);
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (replaced || fs.existsSync(path.join(common, 'info', 'grafts'))) throw new Error('This checkout has git replacement refs or grafts; remove them before setup/deployment.');
}

function entries(root) {
  const result = [];
  const walk = (rel) => {
    const file = path.join(root, rel);
    const st = fs.lstatSync(file);
    if (st.isDirectory()) for (const name of fs.readdirSync(file).sort()) walk(path.join(rel, name));
    else if (st.isFile()) result.push([rel.split(path.sep).join('/'), (st.mode & 0o111) ? '100755' : '100644', fs.readFileSync(file)]);
    else if (st.isSymbolicLink()) result.push([rel.split(path.sep).join('/'), '120000', Buffer.from(fs.readlinkSync(file))]);
    else throw new Error(`The release contains a special file: ${rel}`);
  };
  return { result, walk };
}

export function snapshotDigest(dest, releasePaths) {
  const { result, walk } = entries(dest);
  for (const p of releasePaths) {
    try {
      let parent = dest;
      for (const part of p.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        if (!fs.lstatSync(parent).isDirectory()) throw new Error(`A snapshot parent is not a real directory: ${p}`);
      }
      fs.lstatSync(path.join(dest, p));
    } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    walk(p);
  }
  return digest(result);
}

function digest(rows) {
  const hash = crypto.createHash('sha256');
  for (const [name, mode, bytes] of rows.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])))) hash.update(`${process.platform === 'win32' && mode !== '120000' ? '100644' : mode}\0${name}\0${bytes.length}\0`).update(bytes);
  return hash.digest('hex');
}

// An object pathname is not evidence of its contents: loose objects and
// packs can have been supplied with the checkout. Verify every traversed
// object against its own ID before interpreting it. Objects are read in
// batches: one git per object (thousands, each also reading the config)
// timed out a busy Mac's deploy on 1 Dec 2026.
const ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BATCH_OBJECTS = 512, BATCH_BYTES = 16 * 1024 * 1024;

function readObjects(root, type, ids) {
  if (ids.some((id) => !ID.test(id))) throw new Error('Invalid object ID in the release.');
  const out = new Map();
  if (!ids.length) return out;
  const unique = [...new Set(ids)];
  const sizes = new Map();
  for (let at = 0; at < unique.length; at += 4096) {
    const chunk = unique.slice(at, at + 4096);
    const lines = git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: chunk.join('\n') + '\n' }).split('\n');
    if (lines.length !== chunk.length) throw new Error('Malformed release object sizes.');
    chunk.forEach((id, i) => {
      const m = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(lines[i]);
      if (!m || m[1] !== id) throw new Error(`The release's ${type} object ${id} is missing.`);
      if (m[2] !== type) throw new Error(`The release's object ${id} is a ${m[2]}, not a ${type}.`);
      sizes.set(id, Number(m[3]));
    });
  }
  let batch = [], bytes = 0;
  const flush = () => {
    if (!batch.length) return;
    const raw = git(root, ['cat-file', '--batch'], { input: batch.join('\n') + '\n', encoding: 'buffer', maxOutputBytes: bytes + batch.length * 200 + 1024 });
    let pos = 0;
    for (const id of batch) {
      const nl = raw.indexOf(10, pos);
      const m = nl < pos ? null : /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(raw.subarray(pos, nl).toString('ascii'));
      if (!m || m[1] !== id || m[2] !== type) throw new Error('Malformed release object batch.');
      const size = Number(m[3]), end = nl + 1 + size;
      if (!Number.isSafeInteger(size) || end >= raw.length || raw[end] !== 10) throw new Error('Truncated release object batch.');
      const data = Buffer.from(raw.subarray(nl + 1, end)); pos = end + 1;
      const got = crypto.createHash(id.length === 40 ? 'sha1' : 'sha256').update(`${type} ${data.length}\0`).update(data).digest('hex');
      if (got !== id) throw new Error(`The release's ${type} object ${id} does not hash to its ID.`);
      out.set(id, data);
    }
    if (pos !== raw.length) throw new Error('Extra bytes in release object batch.');
    batch = []; bytes = 0;
  };
  for (const id of unique) {
    const size = sizes.get(id);
    if (batch.length && (batch.length >= BATCH_OBJECTS || bytes + size > BATCH_BYTES)) flush();
    batch.push(id); bytes += size;
  }
  flush();
  return out;
}

function sourceEntries(root, prefix, commit, releasePaths) {
  refuseSubstitutes(root);
  const data = readObjects(root, 'commit', [commit]).get(commit);
  const tree = /^tree ([0-9a-f]+)\n/.exec(data.toString('utf8'))?.[1];
  if (!tree) throw new Error('The release commit has no tree.');
  const wanted = releasePaths.map((p) => prefix + p);
  const files = [];
  let level = [[tree, '']];
  while (level.length) {
    const trees = readObjects(root, 'tree', level.map(([id]) => id));
    const next = [];
    for (const [id, at] of level) {
      const raw = trees.get(id);
      let pos = 0;
      while (pos < raw.length) {
        const space = raw.indexOf(32, pos), nul = raw.indexOf(0, space + 1);
        const end = nul + 1 + id.length / 2;
        if (space < pos || nul < space || end > raw.length) throw new Error('Malformed release tree.');
        const mode = raw.subarray(pos, space).toString();
        const name = new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(space + 1, nul));
        if (!name || name === '.' || name === '..' || /[\/\\]/.test(name)) throw new Error('Unsafe release path.');
        const child = raw.subarray(nul + 1, end).toString('hex'); pos = end;
        const full = at + name;
        const directory = mode === '40000' || mode === '040000';
        if (!wanted.some((w) => full === w || full.startsWith(w + '/') || (directory && w.startsWith(full + '/')))) continue;
        if (directory) next.push([child, full + '/']);
        else {
          if (!['100644', '100755', '120000'].includes(mode)) throw new Error(`Unsupported release entry: ${full}`);
          const rel = full.slice(prefix.length);
          if (!full.startsWith(prefix) || !rel) throw new Error('Unsafe release prefix.');
          files.push([rel, mode, child]);
        }
      }
    }
    level = next;
  }
  const blobs = readObjects(root, 'blob', files.map(([, , id]) => id));
  return files.map(([rel, mode, id]) => [rel, mode, blobs.get(id)]);
}

// Validate the entire path namespace before writing. Case aliases, device
// names and symlink ancestors cannot become writes outside the snapshot.
function validatePaths(rows) {
  const seen = new Map();
  for (const [rel] of rows) {
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i], prefix = parts.slice(0, i + 1).join('/');
      if (/[\x00-\x1f:]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)) throw new Error(`Unsafe release path: ${rel}`);
      const key = prefix.normalize('NFD').toLowerCase(), dir = i < parts.length - 1;
      const old = seen.get(key);
      if (old && (old.name !== prefix || !old.dir || !dir)) throw new Error(`Colliding release paths: ${old.name} and ${prefix}`);
      seen.set(key, { name: prefix, dir });
    }
  }
}

function parents(dest, rel) {
  let dir = dest;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    try { fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`A snapshot parent is not a real directory: ${rel}`);
  }
}

// Materialize original blobs; archive's export attributes do not apply.
export function snapshotCommit(root, prefix, commit, dest, releasePaths) {
  const rows = sourceEntries(root, prefix, commit, releasePaths);
  validatePaths(rows);
  for (const [rel, mode, data] of rows) {
    parents(dest, rel);
    const to = path.join(dest, rel);
    if (mode === '120000') fs.symlinkSync(data.toString('utf8'), to);
    else {
      const fd = fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      try { fs.writeFileSync(fd, data); if (process.platform !== 'win32') fs.fchmodSync(fd, mode === '100755' ? 0o755 : 0o644); } finally { fs.closeSync(fd); }
    }
  }
  const wanted = digest(rows);
  if (snapshotDigest(dest, releasePaths) !== wanted) throw new Error('The installed snapshot differs from the verified commit blobs.');
  return wanted;
}

export function savePreview(dir, bare, base, commit, empty) {
  const run = (args) => {
    const r = isolatedGit(path.dirname(bare), ['-c', 'core.commitGraph=false', '-c', 'core.attributesFile=/dev/null', '-c', 'merge.default=text', '-C', bare, `--attr-source=${empty}`, ...args]);
    if (r.status !== 0 && r.status !== 1) throw new Error(String(r.stderr));
    return r;
  };
  const out = run(['merge-tree', '--write-tree', '--name-only', '-z', base, commit]);
  const parts = out.stdout.toString('utf8').split('\0'); const tree = parts.shift().trim();
  const clashes = []; for (const f of parts) { if (!f) break; clashes.push(f); }
  fs.writeFileSync(path.join(dir, 'tree'), tree + '\n');
  fs.writeFileSync(path.join(dir, 'clashes.json'), JSON.stringify(clashes));
  const files = [];
  for (const f of clashes) {
    if (path.isAbsolute(f) || f.includes('\\') || f.split('/').some((p) => !p || p === '.' || p === '..')) throw new Error(`Unsafe clashing path: ${f}`);
    const entry = run(['--literal-pathspecs', 'ls-tree', '-z', tree, '--', f]).stdout.toString('utf8');
    const m = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry);
    if (m) files.push([f, m[2]]);
  }
  validatePaths(files);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  for (const [f, id] of files) {
    const blob = isolatedGit(path.dirname(bare), ['-C', bare, 'cat-file', 'blob', id]);
    if (blob.status !== 0) throw new Error(`Cannot read merged preview blob for ${f}.`);
    parents(path.join(dir, 'files'), f);
    fs.writeFileSync(path.join(dir, 'files', f), blob.stdout, { flag: 'wx', mode: 0o600 });
  }
}

export function copyVerifiedLauncher(runner, dest) {
  const root = git(runner, ['rev-parse', '--show-toplevel']);
  const prefix = git(runner, ['rev-parse', '--show-prefix']);
  const commit = git(runner, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const rows = sourceEntries(root, prefix, commit, ['launch.mjs']);
  if (rows.length !== 1 || rows[0][1] === '120000') throw new Error('The release launcher must be one committed regular file.');
  const temp = `${dest}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temp, rows[0][2], { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, dest); } finally { fs.rmSync(temp, { force: true }); }
}

export const RELEASE_PATHS = ['src', 'bin', 'package.json', 'package-lock.json', '.npmrc'];

export function releaseMatches(runner, release, commit) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(release, 'release.json'), 'utf8'));
    if (meta.commit !== commit || meta.dirty || !meta.snapshotSha256) return false;
    const root = git(runner, ['rev-parse', '--show-toplevel']);
    const prefix = git(runner, ['rev-parse', '--show-prefix']);
    const expected = digest(sourceEntries(root, prefix, commit, RELEASE_PATHS));
    return expected === meta.snapshotSha256 && snapshotDigest(release, RELEASE_PATHS) === expected;
  } catch { return false; }
}

// The two lists check.sh and check-remote.sh need, in one Node start (each
// start is about 70 ms, and check-remote.sh ran four: check-remote-split's
// tests took a quarter longer): what the checkout changes from main (its
// merge base's diff and the untracked files, one name a line, sorted), and,
// unless filesOut is '-', every file git doesn't ignore, NUL-separated.
// Exits 1 only when the file list can't be read.
export function checkLists(root, changedOut, filesOut) {
  const names = new Set();
  // The branch, by its full name: a tag called main comes first for a bare
  // `main`, and one on HEAD made every committed change read as unchanged.
  const base = gitResult(root, ['merge-base', 'HEAD', 'refs/heads/main']);
  if (base.ok) {
    const d = gitResult(root, ['diff', '--name-only', base.stdout.trim()]);
    if (d.ok) for (const n of d.stdout.split('\n')) if (n) names.add(n);
  }
  const o = gitResult(root, ['ls-files', '--others', '--exclude-standard']);
  if (o.ok) for (const n of o.stdout.split('\n')) if (n) names.add(n);
  fs.writeFileSync(changedOut, [...names].sort().map((n) => `${n}\n`).join(''));
  if (filesOut === '-') return true;
  const f = gitResult(root, ['ls-files', '-co', '--exclude-standard', '-z'], { bytes: true });
  if (!f.ok) return false;
  fs.writeFileSync(filesOut, f.bytes ?? f.stdout);
  return true;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === '--verify-preview') {
    try { verifyPreviewObjectsSync(process.argv[3], process.argv[4], process.argv[5]); }
    catch (error) { console.error(error.message); process.exit(1); }
    process.exit(0);
  }
  if (process.argv[2] === '--verify-objects') { try { verifyRepositoryObjects(process.argv[3], process.argv.slice(4).length ? process.argv.slice(4) : ['HEAD'], process.argv.slice(4).length > 1); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); } }
  if (process.argv[2] === '--isolated') { const r = isolatedGit(process.argv[3], process.argv.slice(4)); process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? ''); process.exit(r.status ?? 1); }
  if (process.argv[2] === '--save-preview') { try { savePreview(...process.argv.slice(3)); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); } }
  if (process.argv[2] === '--copy-launcher') { try { copyVerifiedLauncher(process.argv[3], process.argv[4]); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); } }
  if (process.argv[2] === '--check-lists') process.exit(checkLists(process.argv[3], process.argv[4], process.argv[5]) ? 0 : 1);
  if (process.argv[2] === '--matches-release') process.exit(releaseMatches(process.argv[3], process.argv[4], process.argv[5]) ? 0 : 1);
  const hand = byHandArgs(process.argv[2], process.argv.slice(3));
  let r;
  try { r = gitResult(process.argv[2], hand.args, { bytes: true }); } finally { hand.done(); }
  process.stdout.write(r.bytes ?? r.stdout); process.stderr.write(r.stderr); process.exitCode = r.code < 0 ? 1 : r.code;
}

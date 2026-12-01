import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

// Where an install keeps the official archives it was extracted from, one
// per pin target (`launcher`, `darwin-arm64`, ...).
export const ARCHIVES = 'archives';
// Which node_modules folder each target's archive extracts into.
export function codexPackageDir(target: string): string {
  return path.join('@openai', target === 'launcher' ? 'codex' : `codex-${target}`);
}

function inventory(folder: string, prefix = ''): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(path.join(folder, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error('A managed Codex package contains a symlink');
    if (entry.isDirectory()) result.push(...inventory(folder, relative));
    else if (entry.isFile()) result.push(relative);
    else throw new Error('A managed Codex package contains a special file');
  }
  return result.sort();
}

function digest(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let length: number;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// The regular files in a gzipped npm tarball, by path below its first
// component (what `tar --strip-components=1` extracts), with their SHA-256.
// Anything but files and folders (links, devices) or a path that climbs out
// rejects the archive, as extracting it would.
export function archiveFileDigests(gz: Buffer): Map<string, string> {
  const data = zlib.gunzipSync(gz, { maxOutputLength: 1024 * 1024 * 1024 });
  const out = new Map<string, string>();
  const field = (h: Buffer, a: number, b: number) => { const s = h.subarray(a, b).toString('utf8'); const z = s.indexOf('\0'); return z < 0 ? s : s.slice(0, z); };
  let off = 0;
  let longPath: string | undefined;
  let paxSize: number | undefined;
  while (off + 512 <= data.length) {
    const h = data.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const sizeText = field(h, 124, 136).trim();
    if (!/^[0-7]*$/.test(sizeText)) throw new Error('Unsupported tar entry size');
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]!);
    let name = field(h, 0, 100);
    // POSIX ustar ("ustar\0") keeps a name prefix at 345; GNU's "ustar  "
    // header keeps times there instead.
    const prefix = h.subarray(257, 263).toString('latin1') === 'ustar\0' ? field(h, 345, 500) : '';
    if (prefix) name = `${prefix}/${name}`;
    const length = paxSize ?? size;
    paxSize = undefined;
    const body = data.subarray(off + 512, off + 512 + length);
    if (body.length !== length) throw new Error('Truncated tar archive');
    off += 512 + Math.ceil(length / 512) * 512;
    if (type === 'x') {
      for (const m of body.toString('utf8').matchAll(/^\d+ (path|size)=(.*)$/gm)) {
        if (m[1] === 'path') longPath = m[2];
        else if (/^\d+$/.test(m[2]!)) paxSize = Number(m[2]);
        else throw new Error('Unsupported tar entry size');
      }
      continue;
    }
    if (type === 'L') { longPath = field(body, 0, body.length); continue; }
    if (type === 'g') continue;
    const full = longPath ?? name;
    longPath = undefined;
    if (type === '5') continue;
    if (type !== '0' && type !== '7') throw new Error(`A Codex archive contains a ${type} entry`);
    const parts = full.split('/').filter((p) => p && p !== '.');
    if (parts.length < 2 || parts.some((p) => p === '..' || p.includes('\\'))) throw new Error('A Codex archive entry escapes its package');
    out.set(parts.slice(1).join('/'), crypto.createHash('sha256').update(body).digest('hex'));
  }
  return out;
}

// A cached install is trusted only when every file under node_modules is
// exactly what the archives it keeps say, and each archive matches the
// release digest pinned in this runner's own code. Nothing here is a secret
// a same-user process could read and use to vouch for altered bytes (r5).
// Hashes are re-taken only when a file's inode/size/mtime/ctime changes.
export class CodexIntegrity {
  private measured = new Map<string, { identity: string; hash: string }>();
  private archives = new Map<string, { identity: string; hash: string; files: Map<string, string> }>();

  private identity(stat: fs.BigIntStats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }

  private archive(file: string): { hash: string; files: Map<string, string> } {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 256n * 1024n * 1024n) throw new Error('Bad archive');
    const identity = this.identity(stat);
    let known = this.archives.get(file);
    if (known?.identity !== identity) {
      const bytes = fs.readFileSync(file);
      known = { identity, hash: crypto.createHash('sha256').update(bytes).digest('hex'), files: archiveFileDigests(bytes) };
      this.archives.set(file, known);
    }
    return known;
  }

  // pins: the target -> archive digest map for this version and platform.
  check(folder: string, pins: Record<string, string> | undefined): boolean {
    try {
      if (!pins || !Object.keys(pins).length) return false;
      if (!fs.lstatSync(folder).isDirectory() || fs.lstatSync(folder).isSymbolicLink()) return false;
      const root = path.join(folder, 'node_modules');
      if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) return false;
      const expected = new Map<string, string>();
      for (const [target, pin] of Object.entries(pins)) {
        const a = this.archive(path.join(folder, ARCHIVES, `${target}.tgz`));
        if (a.hash !== pin) return false;
        const dir = codexPackageDir(target).split(path.sep).join('/');
        for (const [rel, hash] of a.files) expected.set(`${dir}/${rel}`, hash);
      }
      const names = inventory(root);
      if (JSON.stringify(names) !== JSON.stringify([...expected.keys()].sort())) return false;
      for (const rel of names) {
        const name = path.join(root, rel);
        const stat = fs.lstatSync(name, { bigint: true });
        // One link only: a hard link made elsewhere (say /tmp) by a process
        // that could write here once would stay writable through that name.
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return false;
        const identity = this.identity(stat);
        let known = this.measured.get(name);
        if (known?.identity !== identity) {
          known = { identity, hash: digest(name) };
          this.measured.set(name, known);
        }
        if (known.hash !== expected.get(rel)) return false;
      }
      return true;
    } catch { return false; }
  }
}

// Tests only (CodexCopies' injected installer): a plain record of what was
// installed, so tests of updating and switching versions can tell an intact
// copy from a changed one. It vouches for nothing a same-user process
// couldn't rewrite, which is why production installs never use it.
const TEST_STAMP = 'test-install.json';
// npm's own installs (the tests') have .bin links, so links count here by target.
function testEntries(root: string, prefix = ''): [string, string][] {
  const out: [string, string][] = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, rel);
    if (entry.isSymbolicLink()) out.push([rel, `link:${fs.readlinkSync(full)}`]);
    else if (entry.isDirectory()) out.push(...testEntries(root, rel));
    else out.push([rel, digest(full)]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
export function recordTestInstall(folder: string): void {
  fs.writeFileSync(path.join(folder, TEST_STAMP), JSON.stringify(testEntries(path.join(folder, 'node_modules'))));
}
export function testInstallIntact(folder: string): boolean {
  try {
    const recorded = fs.readFileSync(path.join(folder, TEST_STAMP), 'utf8');
    return recorded === JSON.stringify(testEntries(path.join(folder, 'node_modules')));
  } catch { return false; }
}

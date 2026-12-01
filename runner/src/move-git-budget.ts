// Bound a nested Git pack before index-pack can inflate it, then bound each
// resulting tree before checkout can allocate its files and directories.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { MAX_DIRECTORIES, MAX_ENTRIES, MAX_FILE_BYTES, MAX_UNPACKED_BYTES, safeEntryPath } from './move-pack.ts';

const inflate = promisify(zlib.inflate);
const MAX_PACK_OBJECTS = 32_768;

export async function checkMoveGitBundle(file: string, hashBytes: 20 | 32): Promise<void> {
  if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error('The moved Git bundle is too big.');
  const bytes = await fs.promises.readFile(file);
  const first = bytes.indexOf('\n\n');
  if (first < 0 || first > 64 * 1024) throw new Error('The moved Git bundle has a bad header.');
  const lines = bytes.subarray(0, first).toString('utf8').split('\n');
  const versionLine = lines.shift();
  const capabilities = lines.filter((line) => line.startsWith('@'));
  if (!['# v2 git bundle', '# v3 git bundle'].includes(versionLine ?? '') ||
      (versionLine === '# v2 git bundle' && capabilities.length > 0) ||
      capabilities.length > 1 || capabilities.some((line) => !/^@object-format=(sha1|sha256)$/.test(line))) throw new Error('The moved Git bundle has an unsupported header.');
  const format = capabilities[0]?.slice('@object-format='.length) ?? 'sha1';
  if ((format === 'sha1' ? 20 : 32) !== hashBytes) throw new Error('The moved Git bundle does not match the destination object format.');
  let at = first + 2;
  if (bytes.length - at < 12 + hashBytes) throw new Error('The moved Git bundle has an incomplete pack.');
  if (bytes.subarray(at, at + 4).toString() !== 'PACK') throw new Error('The moved Git bundle has no pack.');
  const version = bytes.readUInt32BE(at + 4);
  const count = bytes.readUInt32BE(at + 8);
  if (![2, 3].includes(version) || count > MAX_PACK_OBJECTS) throw new Error('The moved Git pack has too many objects.');
  at += 12;
  let expanded = 0;
  const varint = (buffer: Buffer, start: number): { value: number; next: number } => {
    let value = 0; let shift = 0; let next = start;
    for (;;) {
      const b = buffer[next++];
      if (b === undefined || shift > 49) throw new Error('The moved Git delta has a bad size.');
      value += (b & 127) * 2 ** shift;
      if (value > MAX_FILE_BYTES) throw new Error('The moved Git object expands too far.');
      if (!(b & 128)) return { value, next };
      shift += 7;
    }
  };
  for (let index = 0; index < count; index++) {
    let b = bytes[at++];
    if (b === undefined) throw new Error('The moved Git pack is incomplete.');
    const type = (b >> 4) & 7;
    let size = b & 15;
    let shift = 4;
    while (b & 128) {
      b = bytes[at++];
      if (b === undefined || shift > 28) throw new Error('The moved Git object has a bad size.');
      size += (b & 127) * 2 ** shift;
      if (size > MAX_FILE_BYTES) throw new Error('The moved Git object expands too far.');
      shift += 7;
    }
    if (![1, 2, 3, 4, 6, 7].includes(type)) throw new Error('The moved Git pack has a bad object.');
    if (type === 6) {
      let n = 0;
      do { b = bytes[at++]; if (b === undefined || ++n > 10) throw new Error('The moved Git delta has a bad base.'); } while (b & 128);
    } else if (type === 7) at += hashBytes;
    if (at >= bytes.length - hashBytes) throw new Error('The moved Git object is incomplete.');
    // info.bytesWritten is compressed bytes consumed, including only this zlib stream.
    const result = await inflate(bytes.subarray(at), { info: true, maxOutputLength: Math.max(1, size) }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (result.buffer.length !== size || result.engine.bytesWritten < 1) throw new Error('The moved Git object has a bad size.');
    at += result.engine.bytesWritten;
    let cost = size;
    if (type === 6 || type === 7) {
      const source = varint(result.buffer, 0);
      cost = varint(result.buffer, source.next).value;
    }
    expanded += Math.max(cost, size);
    if (expanded > MAX_UNPACKED_BYTES) throw new Error('The moved Git pack expands too far.');
  }
  if (at !== bytes.length - hashBytes) throw new Error('The moved Git pack has trailing bytes.');
}

export function checkMoveGitTree(tree: string | Buffer, trustedBaseline: string | Buffer = ''): { bytes: number; files: number; directories: number } {
  // Do not let distinct raw Linux names collapse to the same replacement
  // character and borrow another path's trusted exemption.
  const decode = (value: string | Buffer) => typeof value === 'string' ? value : new TextDecoder('utf-8', { fatal: true }).decode(value);
  const incoming = decode(tree);
  const baseline = decode(trustedBaseline);
  // This baseline comes only from the destination's current HEAD, before
  // importing anything from the source. Large existing repos stay movable;
  // the incoming changes, including renamed copies, pay the move budget.
  const known = new Map<string, string>();
  const knownDirectories = new Set<string>();
  for (const row of baseline.split('\0')) {
    const tab = row.indexOf('\t');
    if (tab >= 0) {
      const name = row.slice(tab + 1);
      const metadata = row.slice(0, tab);
      known.set(name, metadata);
      const fields = metadata.trim().split(/\s+/);
      if (fields[1] === 'tree' || (fields[0] === '160000' && fields[1] === 'commit')) knownDirectories.add(name);
    }
  }
  let bytes = 0; let files = 0;
  const directories = new Set<string>();
  for (const row of incoming.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const name = row.slice(tab + 1);
    const metadata = row.slice(0, tab);
    if (known.get(name) === metadata) continue;
    const fields = metadata.trim().split(/\s+/);
    const directory = fields[1] === 'tree' || (fields[0] === '160000' && fields[1] === 'commit');
    const size = directory ? 0 : Number(fields[3]);
    if (tab < 0 || !safeEntryPath(name) || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error('The moved Git tree has a bad path or file size.');
    if (!directory && (++files > MAX_ENTRIES || (bytes += size) > MAX_UNPACKED_BYTES)) throw new Error('The moved Git tree is too big.');
    if (directory && !knownDirectories.has(name)) directories.add(name);
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (!knownDirectories.has(parent)) directories.add(parent);
    }
    if (directories.size > MAX_DIRECTORIES) throw new Error('The moved Git tree has too many folders.');
  }
  return { bytes, files, directories: directories.size };
}

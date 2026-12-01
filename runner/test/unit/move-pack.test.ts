// A moving thread's bundle (src/move-pack.ts) and its sealing
// (secrets.ts sealBytes): what goes in comes out, and nothing in a bundle
// can write outside the folder it's unpacked into.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { archive, chunks, readTree, safeEntryPath, sealInfo, unarchive, writeTree } from '../../src/move-pack.ts';
import { SecretStore, sealBytes } from '../../src/secrets.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tb-move-pack-'));

test('a folder packs and unpacks as it was, without its symlinks or the names left out', () => {
  const from = tmp();
  fs.mkdirSync(path.join(from, 'blobs/ab'), { recursive: true });
  fs.writeFileSync(path.join(from, 'thread.json'), '{"id":"t"}');
  fs.writeFileSync(path.join(from, 'events.ndjson'), '{"seq":1}\n');
  fs.writeFileSync(path.join(from, 'blobs/ab/cd.bin'), Buffer.from([0, 1, 2, 255]));
  fs.mkdirSync(path.join(from, 'panels'));
  fs.writeFileSync(path.join(from, 'panels/x.html'), 'rebuilt anyway');
  fs.symlinkSync('/etc/passwd', path.join(from, 'blobs/link'));
  const entries = readTree(from, 'thread', ['panels']);
  assert.deepEqual(entries.map((e) => e.path), ['thread/blobs/ab/cd.bin', 'thread/events.ndjson', 'thread/thread.json']);
  const back = unarchive(archive([...entries, { path: 'move.json', data: Buffer.from('{}') }]));
  assert.deepEqual(back.map((e) => [e.path, e.data.toString('base64')]), [...entries.map((e) => [e.path, e.data.toString('base64')]), ['move.json', 'e30=']]);
  const to = tmp();
  assert.equal(writeTree(back, 'thread', to), 3);
  assert.deepEqual(fs.readFileSync(path.join(to, 'blobs/ab/cd.bin')), Buffer.from([0, 1, 2, 255]));
  assert.equal(fs.readFileSync(path.join(to, 'thread.json'), 'utf8'), '{"id":"t"}');
  assert.equal(fs.existsSync(path.join(to, 'move.json')), false, 'only what was under the prefix');
});

test('paths in a bundle are plain relative ones', () => {
  for (const ok of ['a', 'a/b.txt', 'thread/blobs/x y.png']) assert.ok(safeEntryPath(ok), ok);
  for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'a\\b', 'a\0b', 'x'.repeat(2000)]) assert.equal(safeEntryPath(bad), false, bad);
  assert.throws(() => archive([{ path: '../escape', data: Buffer.alloc(1) }]));
});

test('a damaged or hand-made bundle is refused', () => {
  const good = archive([{ path: 'a', data: Buffer.from('hi') }]);
  assert.throws(() => unarchive(Buffer.from('not gzip')), /damaged/);
  assert.throws(() => unarchive(zlib.gzipSync(Buffer.from('TBMOVE2\n....'))), /damaged/);
  // A header naming a path that climbs out, or one file twice.
  const forged = (header: unknown, body = Buffer.alloc(0)) => {
    const json = Buffer.from(JSON.stringify(header));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(json.length);
    return zlib.gzipSync(Buffer.concat([Buffer.from('TBMOVE1\n'), len, json, body]));
  };
  assert.throws(() => unarchive(forged([{ path: '../../.ssh/authorized_keys', size: 1 }], Buffer.from('x'))), /bad path/);
  assert.throws(() => unarchive(forged([{ path: 'a', size: 1 }, { path: 'a', size: 1 }], Buffer.from('xy'))), /bad path/);
  assert.throws(() => unarchive(forged([{ path: 'a', size: 5 }], Buffer.from('x'))), /bad size/);
  assert.throws(() => unarchive(forged([{ path: 'a', size: 1 }], Buffer.from('xy'))), /trailing/);
  assert.equal(unarchive(good)[0]!.data.toString(), 'hi');
});

test('unpacking never writes through a symlink', () => {
  const to = tmp();
  const outside = tmp();
  fs.symlinkSync(outside, path.join(to, 'blobs'));
  assert.throws(() => writeTree([{ path: 'thread/blobs/evil', data: Buffer.from('x') }], 'thread', to), /isn't a folder/);
  fs.symlinkSync(path.join(outside, 'target'), path.join(to, 'f'));
  assert.throws(() => writeTree([{ path: 'thread/f', data: Buffer.from('x') }], 'thread', to), /isn't a file/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a bundle sealed to a runner opens only there, and only as its move', () => {
  const t = new SecretStore(path.join(tmp(), 'secrets'));
  const other = new SecretStore(path.join(tmp(), 'secrets'));
  const data = Buffer.from('the whole thread '.repeat(1000));
  const sealed = sealBytes(t.publicKey(), data, sealInfo('m1'));
  assert.deepEqual(t.openBytes(sealed, sealInfo('m1')), data);
  assert.throws(() => t.openBytes(sealed, sealInfo('m2')), /couldn't be opened/);
  assert.throws(() => other.openBytes(sealed, sealInfo('m1')), /couldn't be opened/);
  const tampered = Buffer.from(sealed);
  tampered[60] ^= 1;
  assert.throws(() => t.openBytes(tampered, sealInfo('m1')), /couldn't be opened/);
});

test('chunks join back into the bundle', () => {
  const buf = Buffer.alloc(25, 7);
  const parts = chunks(buf, 10);
  assert.deepEqual(parts.map((p) => p.length), [10, 10, 5]);
  assert.deepEqual(Buffer.concat(parts), buf);
  assert.equal(chunks(Buffer.alloc(0)).length, 1);
});

test('streamed receive authenticates before parsing and leaves no complete in-memory copies', async () => {
  const { receiveMove, sha256 } = await import('../../src/move-pack.ts');
  const store = new SecretStore(path.join(tmp(), 'secrets'));
  const packed = archive([{ path: 'thread/a', data: Buffer.alloc(4 * 1024 * 1024, 7) }]);
  const sealed = sealBytes(store.publicKey(), packed, sealInfo('streamed'));
  const receive = (data: Buffer, digest = sha256(data)) => receiveMove({
    urls: ['one'], digest,
    download: async function* () { for (let at = 0; at < data.length; at += 127) yield data.subarray(at, at + 127); },
    openFile: (input, output) => store.openFile(input, output, sealInfo('streamed')),
  });
  const got = await receive(sealed);
  assert.equal(got[0]!.data.length, 4 * 1024 * 1024);
  assert.equal(got[0]!.data[0], 7);
  const changed = Buffer.from(sealed); changed[60] ^= 1;
  await assert.rejects(receive(changed), /couldn't be opened/);
  await assert.rejects(receive(sealed, '0'.repeat(64)), /didn't arrive whole/);
  assert.equal((await receive(sealed))[0]!.path, 'thread/a', 'a failure releases the receiver slot');
});

test('receiver charges sealed, expanded, file, directory and inode budgets before writes', async () => {
  const { checkEntries, MAX_ENTRIES, MAX_FILE_BYTES, MAX_SEALED_BYTES, receiveMove, unarchiveFile } = await import('../../src/move-pack.ts');
  const dir = tmp();
  try {
    const hugeHeader = [{ path: 'thread/huge', size: MAX_FILE_BYTES + 1 }];
    const json = Buffer.from(JSON.stringify(hugeHeader)); const len = Buffer.alloc(4); len.writeUInt32BE(json.length);
    const bomb = path.join(dir, 'bomb');
    fs.writeFileSync(bomb, zlib.gzipSync(Buffer.concat([Buffer.from('TBMOVE1\n'), len, json])));
    await assert.rejects(unarchiveFile(bomb), /bad file size/);
    assert.throws(() => checkEntries(Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ path: `f${i}`, data: Buffer.alloc(0) }))), /too many files/);
    assert.throws(() => checkEntries(Array.from({ length: 4096 }, (_, i) => ({ path: `a${i}/b/c/d`, data: Buffer.alloc(0) }))), /too many folders/);
    const part = Buffer.alloc(1024 * 1024);
    let opened = false;
    await assert.rejects(receiveMove({ urls: Array(12).fill('x'), download: async function* () { for (let i = 0; i < 9; i++) yield part; }, openFile: async () => { opened = true; } }), /too big/);
    assert.equal(opened, false, `actual bytes above ${MAX_SEALED_BYTES} never reach decryption`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('metadata cannot amplify a bounded file into millions of heap objects', async () => {
  const { parseMoveJSON } = await import('../../src/move-pack.ts');
  assert.deepEqual(parseMoveJSON(Buffer.from('{"id":"t","title":"ok"}')), { id: 't', title: 'ok' });
  assert.throws(() => parseMoveJSON(Buffer.from('['.repeat(65) + ']'.repeat(65))), /too complex/);
  assert.throws(() => parseMoveJSON(Buffer.from('[' + '{},'.repeat(10_001) + '{}]')), /too complex/);
  assert.throws(() => parseMoveJSON(Buffer.alloc(1024 * 1024 + 1)), /too big/);
});

test('nested Git objects and checkout paths have expansion and inode budgets too', async () => {
  const { checkMoveGitBundle, checkMoveGitTree } = await import('../../src/move-git-budget.ts');
  const { MAX_ENTRIES } = await import('../../src/move-pack.ts');
  const sha = 'a'.repeat(40);
  assert.deepEqual(checkMoveGitTree(`100644 blob ${sha} 12\ta/b\0`), { bytes: 12, files: 1, directories: 1 });
  assert.throws(() => checkMoveGitTree(`100644 blob ${sha} 2147483648\tbig\0`), /file size/);
  assert.throws(() => checkMoveGitTree(Array(MAX_ENTRIES + 1).fill(`100644 blob ${sha} 0\tf\0`).join('')), /too big/);
  // A tiny pack claiming a 2 GiB blob is refused before zlib/index-pack runs.
  const dir = tmp();
  try {
    const file = path.join(dir, 'move.bundle');
    const header = Buffer.alloc(12); header.write('PACK'); header.writeUInt32BE(2, 4); header.writeUInt32BE(1, 8);
    fs.writeFileSync(file, Buffer.concat([Buffer.from(`# v2 git bundle\n${sha} refs/threadbear/move/head\n\n`), header, Buffer.from([0xb0, 0x80, 0x80, 0x80, 0x40]), Buffer.alloc(20)]));
    await assert.rejects(checkMoveGitBundle(file, 20), /expands too far/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Git directory budgets include empty trees and uninitialized submodules', async () => {
  const { checkMoveGitTree } = await import('../../src/move-git-budget.ts');
  const sha = 'a'.repeat(40);
  assert.deepEqual(checkMoveGitTree(`040000 tree ${sha} -\ta\0`), { bytes: 0, files: 0, directories: 1 });
  assert.deepEqual(checkMoveGitTree(`160000 commit ${sha} -\tmodule\0`), { bytes: 0, files: 0, directories: 1 });
  assert.throws(() => checkMoveGitTree(Array.from({ length: 8193 }, (_, i) => `040000 tree ${sha} -\td${i}\0`).join('')), /too many folders/);
});

test('Git budgets charge incoming changes while preserving independently trusted large repositories', async () => {
  const { checkMoveGitTree } = await import('../../src/move-git-budget.ts');
  const old = 'a'.repeat(40); const next = 'b'.repeat(40);
  const large = `100644 blob ${old} 200000000\texisting.bin\0`;
  const many = Array.from({ length: 5000 }, (_, i) => `100644 blob ${old} 100\tf${i}\0`).join('');
  const baseline = large + many;
  assert.deepEqual(checkMoveGitTree(baseline, baseline), { bytes: 0, files: 0, directories: 0 });
  assert.deepEqual(checkMoveGitTree(baseline + `100644 blob ${next} 12\tnew\0`, baseline), { bytes: 12, files: 1, directories: 0 });
  assert.throws(() => checkMoveGitTree(`100644 blob ${old} 200000000\trenamed.bin\0`, baseline), /bad path or file size/);
  assert.throws(() => checkMoveGitTree(`100644 blob ${next} 200000000\texisting.bin\0`, baseline), /bad path or file size/);
});


test('raw Git names cannot collapse into another path and borrow its baseline exemption', async () => {
  const { checkMoveGitTree } = await import('../../src/move-git-budget.ts');
  const metadata = `100644 blob ${'a'.repeat(40)} 1048576\t`;
  const baseline = Buffer.from(`${metadata}\uFFFD\uFFFD\uFFFD.bin\0`);
  const incoming = Buffer.concat([Buffer.from(metadata), Buffer.from([0x80, 0x81, 0x82]), Buffer.from('.bin\0')]);
  assert.throws(() => checkMoveGitTree(incoming, baseline), /encoded data|encoding|UTF-8/i);
  assert.throws(() => checkMoveGitTree(baseline, incoming), /encoded data|encoding|UTF-8/i);
  assert.deepEqual(checkMoveGitTree(baseline, baseline), { bytes: 0, files: 0, directories: 0 });
});


test('replacing known files with directories pays the incoming directory budget', async () => {
  const { checkMoveGitTree } = await import('../../src/move-git-budget.ts');
  const oid = 'a'.repeat(40);
  const baseline = Array.from({ length: 8193 }, (_, i) => `100644 blob ${oid} 0\td${i}\0`).join('');
  const incoming = Array.from({ length: 8193 }, (_, i) => `040000 tree ${oid} -\td${i}\0`).join('');
  assert.throws(() => checkMoveGitTree(incoming, baseline), /too many folders/);
  assert.deepEqual(checkMoveGitTree(`040000 tree ${oid} -\td0\0`, baseline), { bytes: 0, files: 0, directories: 1 });
});


test('Git bundle capabilities bind the preflight parser to the destination hash format', async () => {
  const { checkMoveGitBundle } = await import('../../src/move-git-budget.ts');
  const dir = tmp();
  try {
    const file = path.join(dir, 'format.bundle');
    const pack = Buffer.alloc(12); pack.write('PACK'); pack.writeUInt32BE(2, 4);
    const write = (header: string, width: number) => fs.writeFileSync(file, Buffer.concat([Buffer.from(header + '\n\n'), pack, Buffer.alloc(width)]));
    write('# v2 git bundle', 20); await checkMoveGitBundle(file, 20);
    await assert.rejects(checkMoveGitBundle(file, 32), /destination object format/);
    write('# v3 git bundle\n@object-format=sha256', 32); await checkMoveGitBundle(file, 32);
    await assert.rejects(checkMoveGitBundle(file, 20), /destination object format/);
    for (const header of ['# v9 git bundle', '# v2 git bundle\n@object-format=sha1', '# v3 git bundle\n@object-format=sha1\n@object-format=sha256', '# v3 git bundle\n@filter=blob:none']) {
      write(header, 20); await assert.rejects(checkMoveGitBundle(file, 20), /unsupported header/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

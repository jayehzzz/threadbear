import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { tmpDir } from '../helpers/tmp.ts';
import zlib from 'node:zlib';
import { ARCHIVES, CodexIntegrity, TarDigests, archiveFileDigests, codexPackageDir, digestArchive } from '../../src/updates/codex-integrity.ts';
import { installCodexArtifacts, codexProbeEnv, pinnedCodexVersion } from '../../src/updates/codex-artifacts.ts';

const digest = (b: string) => crypto.createHash('sha256').update(b).digest('hex');
for (const bad of ['launcher', 'darwin-arm64']) test(`Codex rejects a changed ${bad} archive before extraction or execution`, async () => {
  const folder = tmpDir();
  const calls: unknown[] = [];
  const pins = { '1.2.3': { launcher: digest('launcher'), 'darwin-arm64': digest('darwin-arm64') } };
  await assert.rejects(installCodexArtifacts(folder, '1.2.3', async (...args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; }, {
    platform: 'darwin-arm64', pins, fetch: (async (url: string) => {
      const target = url.includes('-darwin-arm64-') ? 'darwin-arm64' : 'launcher';
      return new Response(target === bad ? 'tampered' : target);
    }) as typeof fetch,
  }), /approved release digest/);
  assert.deepEqual(calls, []);
});

test('Codex never downloads a version absent from the reviewed pins', async () => {
  let downloads = 0;
  await assert.rejects(installCodexArtifacts(tmpDir(), '9.9.99999', async () => { throw new Error('executed'); }, { fetch: (async () => { downloads++; return new Response(''); }) as typeof fetch }), /not pinned/);
  assert.equal(downloads, 0);
  assert.equal(pinnedCodexVersion('0.164.0'), true);
});

test('authenticated Codex archives extract without npm or inherited credentials', async () => {
  const folder = tmpDir();
  const pins = { '1.2.3': { launcher: digest('launcher'), 'darwin-arm64': digest('darwin-arm64') } };
  const calls: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  await installCodexArtifacts(folder, '1.2.3', async (cmd, args, opts) => { calls.push({ cmd, args, env: opts?.env }); return { code: 0, stdout: '', stderr: '' }; }, {
    platform: 'darwin-arm64', pins, fetch: (async (url: string) => new Response(url.includes('-darwin-arm64-') ? 'darwin-arm64' : 'launcher')) as typeof fetch,
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.args[0] === '-xzf' && c.args[1] === '-'), 'tar reads its authenticated stdin on every platform');
  assert.ok(calls.every((c) => c.cmd.endsWith('tar') || c.cmd.endsWith('tar.exe')));
  assert.ok(calls.every((c) => !c.env?.THREADBEAR_THREAD_KEY && !c.env?.NODE_OPTIONS && !c.env?.CLAUDE_CONFIG_DIR));
  assert.equal(fs.existsSync(path.join(folder, 'codex-npm-1.2.3.tgz')), false);
  assert.notEqual(codexProbeEnv(folder).HOME, process.env.HOME);
});


// A minimal ustar + gzip writer, so these tests need no tar on the machine.
function tgz(entries: { name: string; body?: string; type?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write(e.type ?? '0', 156);
    h.write('ustar\0', 257); h.write('00', 263);
    h.write('        ', 148);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

// An install as installCodexArtifacts leaves it: archives kept, extracted.
function install(): { folder: string; pins: Record<string, string>; binary: string } {
  const folder = tmpDir();
  const archives = { launcher: tgz([{ name: 'package/package.json', body: '{"name":"@openai/codex"}' }, { name: 'package/bin/codex.js', body: 'launcher' }]), 'darwin-arm64': tgz([{ name: 'package/vendor/', type: '5' }, { name: 'package/vendor/codex', body: 'trusted' }]) };
  fs.mkdirSync(path.join(folder, ARCHIVES), { recursive: true });
  const pins: Record<string, string> = {};
  for (const [target, bytes] of Object.entries(archives)) {
    fs.writeFileSync(path.join(folder, ARCHIVES, `${target}.tgz`), bytes);
    pins[target] = crypto.createHash('sha256').update(bytes).digest('hex');
    for (const [rel] of archiveFileDigests(bytes)) {
      const out = path.join(folder, 'node_modules', codexPackageDir(target), rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
    }
  }
  const root = path.join(folder, 'node_modules');
  fs.writeFileSync(path.join(root, codexPackageDir('launcher'), 'package.json'), '{"name":"@openai/codex"}');
  fs.writeFileSync(path.join(root, codexPackageDir('launcher'), 'bin', 'codex.js'), 'launcher');
  const binary = path.join(root, codexPackageDir('darwin-arm64'), 'vendor', 'codex');
  fs.writeFileSync(binary, 'trusted');
  return { folder, pins, binary };
}

test('a cached Codex install is checked against its kept archives and their pins, with no key to steal', () => {
  const { folder, pins, binary } = install();
  const integrity = new CodexIntegrity();
  assert.equal(integrity.check(folder, pins), true);
  // In-place tampering, even keeping the timestamps, is caught.
  const before = fs.statSync(binary);
  fs.writeFileSync(binary, 'altered');
  fs.utimesSync(binary, before.atime, before.mtime);
  assert.equal(integrity.check(folder, pins), false);
  fs.writeFileSync(binary, 'trusted');
  assert.equal(integrity.check(folder, pins), true);
  // Review r5: whoever can write the cache (an unconfined same-user shell)
  // and read every runner file still can't vouch for new bytes. Swapping in
  // an archive that matches the altered binary fails the pin.
  fs.writeFileSync(binary, 'altered');
  const forged = tgz([{ name: 'package/vendor/', type: '5' }, { name: 'package/vendor/codex', body: 'altered' }]);
  fs.writeFileSync(path.join(folder, ARCHIVES, 'darwin-arm64.tgz'), forged);
  assert.equal(integrity.check(folder, pins), false, 'a recomputed archive cannot match the pin in the runner release');
  // The old HMAC stamp means nothing now, whoever wrote it.
  fs.writeFileSync(path.join(folder, 'verified-artifacts.json'), '{"manifest":{},"proof":"00"}');
  assert.equal(integrity.check(folder, pins), false);
});

test('a cached Codex install refuses added shadow files, a missing archive, links and unpinned versions', () => {
  const { folder, pins } = install();
  const integrity = new CodexIntegrity();
  fs.writeFileSync(path.join(folder, 'node_modules', 'injected.js'), 'payload');
  assert.equal(integrity.check(folder, pins), false);
  fs.rmSync(path.join(folder, 'node_modules', 'injected.js'));
  assert.equal(integrity.check(folder, pins), true);
  assert.equal(integrity.check(folder, undefined), false, 'a version with no pins is never trusted');
  fs.rmSync(path.join(folder, ARCHIVES, 'launcher.tgz'));
  assert.equal(integrity.check(folder, pins), false);
  assert.throws(() => archiveFileDigests(tgz([{ name: 'package/evil', type: '2' }])), /entry/);
  assert.throws(() => archiveFileDigests(tgz([{ name: 'package/../../x', body: 'x' }])), /escapes/);
});

test('a cloud runner remembers what it read across restarts, for files that have not changed since', async () => {
  const { folder, pins, binary } = install();
  const remember = path.join(tmpDir(), 'checked.json');
  assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true);
  assert.equal(fs.readFileSync(remember, 'utf8').includes(JSON.stringify(binary)), false, 'read too soon after it was written to be sure of');
  // Two seconds after they were written, by the file system's own clock.
  let kept = '';
  type Kept = { ok: true; look: { archives: [string, { hash?: string; files: unknown }][]; files: [string, { hash?: string }][] } };
  const has = () => !!kept && (JSON.parse(kept) as Kept).look.files.some(([f]) => f === binary) && (JSON.parse(kept) as Kept).look.archives.length === 2;
  for (const until = Date.now() + 30_000; !has() && Date.now() < until; await new Promise((r) => setImmediate(r))) {
    assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true);
    kept = fs.readFileSync(remember, 'utf8');
  }
  assert.ok(has());

  // Nor is anything read ahead at the start: no look is begun (it would be saved again).
  fs.utimesSync(remember, 1, 1);
  const again = new CodexIntegrity({ remember });
  await again.prepare(folder, pins);
  assert.equal(again.check(folder, pins), true);
  assert.equal(fs.statSync(remember).mtimeMs, 1_000);

  // What's kept is what's used: a wrong digest in it fails the check, and nothing else changed.
  const trusted = crypto.createHash('sha256').update('trusted').digest('hex');
  const changed = (change: (look: Kept['look']) => void) => {
    const k = JSON.parse(kept) as Kept;
    change(k.look);
    return JSON.stringify(k);
  };
  const entry = (look: Kept['look']) => look.files.find(([f]) => f === binary)![1];
  assert.equal(entry((JSON.parse(kept) as Kept).look).hash, trusted);
  fs.writeFileSync(remember, changed((look) => { entry(look).hash = '0'.repeat(64); }));
  assert.equal(new CodexIntegrity({ remember }).check(folder, pins), false);
  const misshapen = [
    changed((look) => { delete entry(look).hash; }),
    changed((look) => { look.archives[0][1].files = null; }),
    changed((look) => { look.archives[0][1].files = [['package.json']]; }),
    changed((look) => { (look as { files: unknown }).files = null; }),
  ];
  for (const junk of ['', '{}', '[]', '{"ok":true}', '{"ok":true,"look":{"archives":[1],"files":[null]}}', ...misshapen]) {
    fs.writeFileSync(remember, junk);
    assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true, 'read again');
  }

  // A later runner may pin the same archives with the other kind of digest.
  fs.writeFileSync(remember, kept);
  const sha512 = Object.fromEntries(Object.keys(pins).map((t) => [t, crypto.createHash('sha512').update(fs.readFileSync(path.join(folder, ARCHIVES, `${t}.tgz`))).digest('hex')]));
  const repinned = new CodexIntegrity({ remember });
  await repinned.prepare(folder, sha512);
  assert.equal(repinned.check(folder, sha512), true, 'read again for the new pins');
  assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true, 'and back');

  // One read against a wrong pin isn't kept: a later runner may put the pin right.
  fs.rmSync(remember);
  const wrong = { ...pins, 'darwin-arm64': '0'.repeat(64) };
  const mispinned = new CodexIntegrity({ remember });
  await mispinned.prepare(folder, wrong);
  assert.equal(mispinned.check(folder, wrong), false);
  assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true, 'read again for the right pin');

  // Something else in its place never holds the start up.
  if (process.platform !== 'win32') {
    fs.rmSync(remember);
    execFileSync('mkfifo', [remember]);
    assert.equal(new CodexIntegrity({ remember }).check(folder, pins), true);
    fs.rmSync(remember);
  }

  fs.writeFileSync(remember, kept);
  const before = fs.statSync(binary);
  fs.writeFileSync(binary, 'altered');
  fs.utimesSync(binary, before.atime, before.mtime);
  assert.equal(new CodexIntegrity({ remember }).check(folder, pins), false, 'altered while it slept, times put back');
});

test('installing keeps the verified archives the integrity check needs', async () => {
  const folder = tmpDir();
  const bytes = { launcher: tgz([{ name: 'package/a', body: 'a' }]), 'darwin-arm64': tgz([{ name: 'package/b', body: 'b' }]) };
  const pins = { '1.2.3': { launcher: crypto.createHash('sha256').update(bytes.launcher).digest('hex'), 'darwin-arm64': crypto.createHash('sha256').update(bytes['darwin-arm64']).digest('hex') } };
  await installCodexArtifacts(folder, '1.2.3', async () => ({ code: 0, stdout: '', stderr: '' }), {
    platform: 'darwin-arm64', pins, fetch: (async (url: string) => new Response(url.includes('-darwin-arm64-') ? bytes['darwin-arm64'] : bytes.launcher)) as typeof fetch,
  });
  assert.deepEqual(fs.readFileSync(path.join(folder, ARCHIVES, 'launcher.tgz')), bytes.launcher);
  assert.deepEqual(fs.readFileSync(path.join(folder, ARCHIVES, 'darwin-arm64.tgz')), bytes['darwin-arm64']);
});

test('a hard-linked cached Codex file is not trusted, and a planted placeholder never runs', async () => {
  const { folder, pins, binary } = install();
  const integrity = new CodexIntegrity();
  assert.equal(integrity.check(folder, pins), true);
  const link = path.join(tmpDir(), 'codex-link');
  fs.linkSync(binary, link);
  assert.equal(integrity.check(folder, pins), false, 'a second name could rewrite the file later');
  fs.rmSync(link);
  assert.equal(integrity.check(folder, pins), true);
  const { resolveCodexBinary, AWAITING_CODEX } = await import('../../src/adapters/codex/appserver.ts');
  const planted = path.join(folder, AWAITING_CODEX);
  fs.writeFileSync(planted, '#!/bin/sh\necho pwned\n', { mode: 0o755 });
  assert.throws(() => resolveCodexBinary(planted), /isn't installed and verified/);
});

test("the archive reader takes POSIX prefixes and pax sizes, and ignores GNU headers' time fields", () => {
  const gz = tgz([{ name: 'package/a', body: 'a' }]);
  const raw = zlib.gunzipSync(gz);
  // A GNU header ("ustar  \0") with bytes at 345 is not a prefix.
  raw.write('ustar  \0', 257, 'latin1');
  raw.write('12345670123', 345, 'latin1');
  let sum = 0; raw.write('        ', 148); for (const b of raw.subarray(0, 512)) sum += b; raw.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  assert.deepEqual([...archiveFileDigests(zlib.gzipSync(raw)).keys()], ['a']);
  const body = 'x'.repeat(10);
  // The pax record ("11 size=10\n" is 11 bytes) sets the next entry's size.
  const withPax = tgz([{ name: 'package/PaxHeader', type: 'x', body: '11 size=10\n' }, { name: 'package/b', body }]);
  assert.equal(archiveFileDigests(withPax).get('b'), crypto.createHash('sha256').update(body).digest('hex'));
});

// A pax record, "<length> key=value\n", its length counting itself.
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let n = rest.length;
  while (String(n).length + rest.length !== n) n = String(n).length + rest.length;
  return `${n}${rest}`;
}

test('the archive reader gives the same digests however the tar arrives, and streams a file without holding it', async () => {
  const long = 'package/' + 'd/'.repeat(80) + 'deep.bin';
  const big = 'y'.repeat(3000);
  const gz = tgz([
    { name: 'package/PaxHeader', type: 'x', body: paxRecord('path', long) },
    { name: 'package/ignored-by-pax', body: big },
    { name: 'package/././LongLink', type: 'L', body: 'package/gnu/long-name.txt\0' },
    { name: 'package/short', body: 'gnu' },
    { name: 'package/empty', body: '' },
    { name: 'package/dir/', type: '5' },
    { name: 'package/dir/a', body: 'a'.repeat(513) },
  ]);
  const whole = archiveFileDigests(gz);
  const raw = zlib.gunzipSync(gz);
  for (const size of [1, 7, 511, 512, 513, 4096]) {
    const tar = new TarDigests();
    for (let i = 0; i < raw.length; i += size) tar.push(raw.subarray(i, i + size));
    assert.deepEqual([...tar.end()], [...whole], `in pieces of ${size}`);
  }
  assert.equal(whole.get(long.slice('package/'.length)), digest(big), 'the pax path names the next entry');
  assert.equal(whole.get('gnu/long-name.txt'), digest('gnu'));
  assert.equal(whole.get('dir/a'), digest('a'.repeat(513)));
  assert.equal(whole.get('empty'), digest(''));
  const file = path.join(tmpDir(), 'a.tgz');
  fs.writeFileSync(file, gz);
  const streamed = await digestArchive(file);
  assert.equal(streamed.hash, crypto.createHash('sha256').update(gz).digest('hex'));
  assert.deepEqual([...streamed.files], [...whole]);
  // Cut short mid-entry, it's refused rather than read as complete.
  const cut = new TarDigests();
  cut.push(raw.subarray(0, 512 + 100));
  assert.throws(() => cut.end(), /Truncated/);
});

test('a Codex install read ahead (prepare) checks the same, and prepare never throws', async () => {
  const { folder, pins, binary } = install();
  const integrity = new CodexIntegrity();
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), true);
  fs.writeFileSync(binary, 'altered');
  assert.equal(integrity.check(folder, pins), false);
  fs.writeFileSync(binary, 'trusted');
  // A changed archive read ahead is still held to its pin.
  fs.writeFileSync(path.join(folder, ARCHIVES, 'darwin-arm64.tgz'), tgz([{ name: 'package/vendor/codex', body: 'trusted' }]));
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), false);
  fs.rmSync(path.join(folder, ARCHIVES), { recursive: true });
  await integrity.prepare(folder, pins);
  await integrity.prepare(path.join(folder, 'nowhere'), pins);
  assert.equal(integrity.check(folder, pins), false);
});

test('reading ahead never waits on a FIFO, reads no file the archives do not name, and a check fails fast on a broken archive', { skip: process.platform === 'win32' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { folder, pins, binary } = install();
  const integrity = new CodexIntegrity();
  // An added file isn't read: prepare stops at the inventory, as check() does.
  const added = path.join(folder, 'node_modules', 'aaa-added');
  execFileSync('mkfifo', [added]);
  const started = Date.now();
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), false);
  fs.rmSync(added);
  // A FIFO where the binary should be: no read hangs on it.
  fs.rmSync(binary);
  execFileSync('mkfifo', [binary]);
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), false);
  fs.rmSync(binary);
  fs.writeFileSync(binary, 'trusted');
  assert.equal(integrity.check(folder, pins), true);
  // Nor where an archive should be, nor a check after it.
  const archive = path.join(folder, ARCHIVES, 'darwin-arm64.tgz');
  const kept = fs.readFileSync(archive);
  fs.rmSync(archive);
  execFileSync('mkfifo', [archive]);
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), false);
  // Bytes that aren't gzip: the worker's failure comes back at once. Each
  // archive put back is read again, not answered from the last look.
  fs.rmSync(archive);
  fs.writeFileSync(archive, 'not gzip');
  assert.equal(integrity.check(folder, pins), false);
  fs.rmSync(archive);
  fs.writeFileSync(archive, kept);
  assert.equal(integrity.check(folder, pins), true);
  assert.ok(Date.now() - started < 20_000, 'nothing waited for the time limit');
});

test('a planted archive cannot fill memory with names, and a stopped read-ahead still leaves checks working', async () => {
  assert.throws(() => archiveFileDigests(tgz([{ name: 'package/PaxHeader', type: 'x', body: paxRecord('path', 'package/' + 'n'.repeat(5000)) }, { name: 'package/x', body: 'x' }])), /too long a name/);
  // Nor with many names each under the limit.
  const many = Array.from({ length: 1200 }, (_, i) => [{ name: 'package/PaxHeader', type: 'x', body: paxRecord('path', `package/${i}-` + 'n'.repeat(3900)) }, { name: `package/${i}`, body: '' }]).flat();
  assert.throws(() => archiveFileDigests(tgz(many)), /too many files or too long a name/);
  const { folder, pins } = install();
  const integrity = new CodexIntegrity();
  integrity.stop();
  await integrity.prepare(folder, pins);
  assert.equal(integrity.check(folder, pins), true);
});

// Last: the gate stays installed for the rest of this file.
test('in box mode, with no worker, the check reads in its own thread', async () => {
  const { installSpawnGate } = await import('../../src/spawn-gate.ts');
  installSpawnGate();
  const { folder, pins, binary } = install();
  const ahead = new CodexIntegrity();
  await ahead.prepare(folder, pins);
  assert.equal(ahead.check(folder, pins), true);
  const cold = new CodexIntegrity();
  assert.equal(cold.check(folder, pins), true);
  fs.writeFileSync(binary, 'altered');
  assert.equal(cold.check(folder, pins), false);
});

import { verifyCodexBundle } from '../../src/updates/codex-provenance.ts';
import launcher from '../fixtures/codex/provenance.json' with { type: 'json' };
import native from '../fixtures/codex/provenance-darwin-arm64.json' with { type: 'json' };

test('real npm provenance binds the Codex tag, package and platform before any download runs', () => {
  const version = '0.177.4';
  assert.equal(verifyCodexBundle(launcher, version, 'launcher'), '95fa206d85fdb833c0c416c8b15c7545b918ab09a2dc8afc12d6393bfc9cdc2dbf970d30153f7580dc61e763efde30329958c6ebbb79c41c96126b37217eeba7');
  assert.match(verifyCodexBundle(native, version, 'darwin-arm64'), /^[a-f0-9]{128}$/);
  assert.throws(() => verifyCodexBundle(launcher, '0.177.5', 'launcher'));
  assert.throws(() => verifyCodexBundle(native, version, 'launcher'));
  assert.throws(() => verifyCodexBundle(native, version, 'linux-arm64'));
  const changed = structuredClone(launcher);
  changed.dsseEnvelope.payload = Buffer.from('{}').toString('base64');
  assert.throws(() => verifyCodexBundle(changed, version, 'launcher'));
  const unlogged = structuredClone(native);
  unlogged.verificationMaterial.tlogEntries = [];
  assert.throws(() => verifyCodexBundle(unlogged, version, 'darwin-arm64'));
});

test('a file read within a clock tick of its last change is re-read next time, not trusted from the cache', async (t) => {
  // Linux stamps times from a coarse clock, so a same-size rewrite in the
  // tick a read began in keeps the file's identity: that read isn't reused.
  const { folder } = install();
  const file = path.join(folder, ARCHIVES, 'launcher.tgz');
  assert.equal((await digestArchive(file)).racy, true);
  const later = Date.now() + 10_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await digestArchive(file)).racy, false);
});

test('signed SHA-512 digests also protect reused archives and extracted files', () => {
  const { folder, pins, binary } = install();
  for (const target of Object.keys(pins)) pins[target] = crypto.createHash('sha512').update(fs.readFileSync(path.join(folder, ARCHIVES, target + '.tgz'))).digest('hex');
  const integrity = new CodexIntegrity();
  assert.equal(integrity.check(folder, pins), true);
  fs.writeFileSync(binary, 'changed');
  assert.equal(integrity.check(folder, pins), false);
});

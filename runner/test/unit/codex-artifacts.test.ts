import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tmpDir } from '../helpers/tmp.ts';
import zlib from 'node:zlib';
import { ARCHIVES, CodexIntegrity, archiveFileDigests, codexPackageDir } from '../../src/updates/codex-integrity.ts';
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

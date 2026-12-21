// ask_secret and secrets.answer (docs/protocol/threads.md, "Secrets").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { ownFolder, SecretStore, SECRET_TTL_MS, openSealed, seal } from '../../src/secrets.ts';
import { paths } from '../../src/config.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { WROTE_INSTEAD } from '../../src/runner.ts';
// NTFS has no modes: a file in the user's profile is already private to them (chmodSafe in src/platform.ts).
import { IS_WINDOWS, SHELL } from '../helpers/platform.ts';

const VALUE = 'hunter2 ✓';

// The phone (CryptoKit) side is tested against this same vector in
// ios/ThreadbearKit, so the two can't drift apart.
const VECTOR = {
  recipientPrivate: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
  recipientPublic: 'pOCSkrZRwni5dyxWn1+puxPZBrRqtoyd+dwrRAn4ogk=',
  epk: 'zo060cy2M+x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk=',
  nonce: 'AwMDAwMDAwMDAwMD',
  approvalId: 'approval-123',
  box: '818iYL0/xbv1amlCprX8NVHr59l6QxFyCAWu',
};
const privFromRaw = (b64: string) =>
  crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(b64, 'base64')]), format: 'der', type: 'pkcs8' });

test('the fixed vector opens, and only for its own approval', () => {
  const key = privFromRaw(VECTOR.recipientPrivate);
  const sealed = { epk: VECTOR.epk, nonce: VECTOR.nonce, box: VECTOR.box };
  assert.equal(openSealed(key, sealed, VECTOR.approvalId), VALUE);
  assert.throws(() => openSealed(key, sealed, 'another-approval'), (e: Error) => !e.message.includes(VALUE) && /couldn't be opened/.test(e.message));
  const tampered = { ...sealed, box: Buffer.from(Buffer.from(sealed.box, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64') };
  assert.throws(() => openSealed(key, tampered, VECTOR.approvalId), /couldn't be opened/);
  assert.throws(() => openSealed(key, { epk: 'x', nonce: 'y', box: 'z' }, VECTOR.approvalId), /couldn't be opened/);
});

test('the store makes one key pair, keeps it, and opens what is sealed to it', () => {
  const dir = tmpDir();
  const a = new SecretStore(dir);
  const pub = a.publicKey();
  assert.equal(Buffer.from(pub, 'base64').length, 32);
  if (!IS_WINDOWS) assert.equal(fs.statSync(path.join(dir, 'secret-box.key')).mode & 0o777, 0o600);
  const b = new SecretStore(dir);
  assert.equal(b.publicKey(), pub, 'a second start uses the same key');
  assert.equal(b.open(seal(pub, VALUE, 'ap1'), 'ap1'), VALUE);
});

test('an answer goes to an owner-only file in its own folder, outside secrets/, with an askpass helper that prints it', () => {
  const root = tmpDir();
  const dir = path.join(root, 'secrets');
  const store = new SecretStore(dir, Date.now, path.join(root, 'asked'));
  const { file, askpass } = store.write(VALUE);
  assert.equal(path.dirname(file), store.dir);
  assert.equal(store.dir, path.join(root, 'asked'));
  assert.ok(path.relative(dir, file).startsWith('..'), 'not inside secrets/');
  if (!IS_WINDOWS) assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
  if (!IS_WINDOWS) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE);
  // The helper is an sh script: Windows has no way to start one as a program, so Git Bash runs it there.
  assert.equal(IS_WINDOWS ? execFileSync(SHELL[0], [askpass], { encoding: 'utf8' }) : execFileSync(askpass, { encoding: 'utf8' }), VALUE);
  const second = store.write('other');
  assert.notEqual(second.file, file, 'each answer gets a file of its own');
});

// The answers folder is beside the data folder, not in it (config.ts
// paths.answers): it's used only if it's this account's own folder, never
// through a link, and where it can't be, answers go in secrets/asked.
test("answers go in secrets/asked when the folder beside is a link or can't be made, and a link is never swept through", () => {
  const root = tmpDir();
  const secrets = path.join(root, 'secrets');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const old = path.join(elsewhere, 'e'.repeat(32));
  fs.writeFileSync(old, 'not an answer of ours');
  const past = new Date(Date.now() - SECRET_TTL_MS - 60_000);
  fs.utimesSync(old, past, past);
  const mode = fs.statSync(elsewhere).mode;
  const beside = path.join(root, '.asked-Threadbear');
  fs.symlinkSync(elsewhere, beside, 'dir');
  const store = new SecretStore(secrets, Date.now, beside);
  assert.equal(store.dir, path.join(secrets, 'asked'));
  const { file } = store.write(VALUE);
  assert.equal(path.dirname(file), path.join(secrets, 'asked'));
  assert.deepEqual(fs.readdirSync(elsewhere), ['e'.repeat(32)], 'nothing written through the link');
  assert.equal(fs.statSync(elsewhere).mode, mode, 'not chmodded');
  store.sweep();
  assert.ok(fs.existsSync(old), 'nothing swept through the link');
  const nowhere = new SecretStore(secrets, Date.now, path.join(root, 'missing', 'parent', '.asked-x'));
  assert.equal(path.dirname(nowhere.write('x').file), path.join(secrets, 'asked'), "a folder that can't be made");
});

test('a folder of answers is used only while it is owner-only and not a link', () => {
  const root = tmpDir();
  const dir = path.join(root, '.asked-x');
  assert.ok(ownFolder(dir, true));
  if (!IS_WINDOWS) {
    fs.chmodSync(dir, 0o770);
    assert.ok(!ownFolder(dir, false), 'group can write it: not read or swept');
    assert.ok(ownFolder(dir, true), 'made owner-only again before a write');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  const link = path.join(root, '.asked-y');
  fs.symlinkSync(dir, link, 'dir');
  assert.ok(!ownFolder(link, true) && !ownFolder(link, false));
});

test('the answers folder is beside the real data folder, named without its leading dots', () => {
  const root = fs.realpathSync(tmpDir());
  assert.equal(paths.answers(path.join(root, 'Threadbear')), path.join(root, '.asked-Threadbear'));
  assert.equal(paths.answers(path.join(root, 'Threadbear') + path.sep), path.join(root, '.asked-Threadbear'));
  assert.equal(paths.answers(path.join(root, '.threadbear')), path.join(root, '.asked-threadbear'));
  const real = path.join(root, 'volume', 'Threadbear');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(root, 'linked'), 'dir');
  assert.equal(paths.answers(path.join(root, 'linked')), path.join(root, 'volume', '.asked-Threadbear'));
  assert.equal(path.basename(paths.answers(path.parse(root).root)), '.asked-threadbear', 'a data folder at the root');
});

test('the sweep removes files older than a day and nothing else, in secrets/asked too, where answers went before', () => {
  const root = tmpDir();
  const dir = path.join(root, 'secrets');
  let now = Date.now();
  const store = new SecretStore(dir, () => now, path.join(root, 'asked'));
  const legacy = path.join(dir, 'asked', 'f'.repeat(32));
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, 'from before');
  const old = store.write('old');
  const stranger = path.join(store.dir, 'notes.txt');
  fs.writeFileSync(stranger, 'not ours');
  const past = new Date(now - SECRET_TTL_MS - 60_000);
  for (const p of [old.file, old.askpass, stranger, legacy]) fs.utimesSync(p, past, past);
  const fresh = store.write('fresh');
  assert.equal(store.sweep(), 3);
  assert.ok(!fs.existsSync(old.file) && !fs.existsSync(old.askpass) && !fs.existsSync(legacy));
  assert.ok(fs.existsSync(fresh.file) && fs.existsSync(stranger));
  now += SECRET_TTL_MS + 60_000;
  assert.equal(store.sweep(), 2);
});

function askTool(h: ReturnType<typeof makeHarness>, selfId: string) {
  const list = buildThreadbearTools(h.runner, selfId, Date.now);
  const t = list.find((x) => x.name === 'ask_secret');
  assert.ok(t, 'ask_secret is offered');
  return async (args: Record<string, unknown>) => {
    const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
    return r.content.map((c) => c.text).join('\n');
  };
}

function startThread(h: ReturnType<typeof makeHarness>) {
  const { thread } = h.runner.create({ text: 'Install the rule', accountId: 'claude-3' });
  h.adapter.last.init();
  return thread;
}

test('ask_secret: a card goes up, the answer goes to a file, and the value is nowhere else', async () => {
  const h = makeHarness();
  const thread = startThread(h);
  const reply = askTool(h, thread.id)({ label: 'Mac administrator password', reason: 'Install the Keep Awake rule.', placeholder: 'Your login password' });
  await tick();
  const req = h.events(thread.id).find((e) => e.type === 'secret.requested');
  assert.deepEqual({ label: req.label, reason: req.reason, placeholder: req.placeholder }, { label: 'Mac administrator password', reason: 'Install the Keep Awake rule.', placeholder: 'Your login password' });
  assert.equal(h.runner.get(thread.id).status, 'waiting');
  assert.ok(h.runner.get(thread.id).needsYou);
  // approvals.respond can't answer it: the value would go into its message.
  assert.throws(() => h.runner.respondApproval({ threadId: thread.id, approvalId: req.approvalId, decision: 'answered', message: VALUE }), /secrets.answer/);
  assert.throws(() => h.runner.respondApproval({ threadId: thread.id, approvalId: req.approvalId, decision: 'allow' }), /update the Threadbear app/);
  assert.throws(() => h.runner.answerSecret({ threadId: thread.id, approvalId: req.approvalId, secret: '   ' }), /Type the secret/);
  h.runner.answerSecret({ threadId: thread.id, approvalId: req.approvalId, secret: `  ${VALUE}\n` });
  const text = await reply;
  const file = /in '([^']+)' \(only you/.exec(text)?.[1];
  assert.ok(file, text);
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE, 'trimmed');
  assert.match(text, /SUDO_ASKPASS='[^']+\.askpass' sudo -A/);
  assert.ok(!text.includes(VALUE));
  const resolved = h.events(thread.id).find((e) => e.type === 'approval.resolved' && e.approvalId === req.approvalId);
  assert.equal(resolved.decision, 'answered');
  assert.equal(resolved.message, undefined);
  assert.equal(h.runner.get(thread.id).status, 'running');
  // Not in any event, the thread's files on disk or what clients were sent.
  assert.ok(!JSON.stringify(h.notes).includes('hunter2'));
  const threadDir = path.join(h.home, 'threads', thread.id);
  for (const name of fs.readdirSync(threadDir)) {
    const p = path.join(threadDir, name);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, 'utf8').includes('hunter2'), name);
  }
});

test('ask_secret: declined, a message from Alex instead, and no answer in time', async () => {
  const h = makeHarness();
  const thread = startThread(h);
  const ask = askTool(h, thread.id);
  const pendingId = () => h.events(thread.id).filter((e) => e.type === 'secret.requested').at(-1).approvalId;

  const declined = ask({ label: 'Token', reason: 'For the deploy.' });
  await tick();
  h.runner.answerSecret({ threadId: thread.id, approvalId: pendingId(), decline: true });
  assert.match(await declined, /declined/);

  // An older phone's Deny on a card it drew as Allow/Deny.
  const oldPhone = ask({ label: 'Token', reason: 'For the deploy.' });
  await tick();
  h.runner.respondApproval({ threadId: thread.id, approvalId: pendingId(), decision: 'deny' });
  assert.match(await oldPhone, /declined/);

  const wrote = ask({ label: 'Token', reason: 'For the deploy.' });
  await tick();
  h.runner.send(thread.id, 'Use the one in 1Password instead');
  assert.match(await wrote, new RegExp(WROTE_INSTEAD.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const slow = ask({ label: 'Token', reason: 'For the deploy.', timeoutMinutes: 2 });
  await tick();
  h.clock.advance(2 * 60_000);
  assert.match(await slow, /No answer: No answer in time/);
  const decisions = h.events(thread.id).filter((e) => e.type === 'approval.resolved').map((e) => e.decision);
  assert.deepEqual(decisions, ['deny', 'deny', 'deny', 'expired']);
  // The answered card can't be answered again.
  assert.throws(() => h.runner.answerSecret({ threadId: thread.id, approvalId: pendingId(), secret: VALUE }), /no longer waiting/);
});

test('ask_secret: interrupting the turn ends the request', async () => {
  const h = makeHarness();
  const thread = startThread(h);
  const reply = askTool(h, thread.id)({ label: 'Token', reason: 'For the deploy.' });
  await tick();
  h.runner.interrupt(thread.id);
  assert.match(await reply, /No answer/);
});

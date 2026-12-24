// Starting a thread on the cloud runner through the backend (convex/relay.ts,
// convex/cloudControl.ts; docs/protocol/cloud-start.md): only what each call
// reads is kept, and which of them wake it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../helpers/convex-memory.ts';

const { commandArgs } = load('relay') as { commandArgs: (kind: string, a: unknown) => Record<string, unknown> };
const { requestsCompute } = load('cloudControl') as { requestsCompute: (kind: string, a: unknown) => boolean };
const repo = { origin: 'https://github.com/me/app', subfolder: '', baseBranch: 'main' };
const logins = [{ provider: 'claude', email: 'a@example.com' }];

test('a repo goes without credentials, and nothing else goes with it', () => {
  const call = (params: unknown) => commandArgs('call', { method: 'cloud.prepare', params });
  assert.deepEqual(call({ repo: { ...repo, token: 'x' }, logins: [{ ...logins[0], token: 'x' }], more: 1 }), { method: 'cloud.prepare', params: { repo, logins } });
  assert.deepEqual(call({ logins }), { method: 'cloud.prepare', params: { logins } });
  for (const origin of ['https://me:ghp_x@github.com/me/app', 'git@github.com:me/app.git', 'file:///etc', 'http://x/y']) assert.throws(() => call({ repo: { ...repo, origin }, logins }), /https repo/);
  assert.throws(() => call({ repo }), /logins/);
  assert.throws(() => call({ repo, logins: [{ provider: 'claude', email: 'nope' }] }), /email/);
  assert.deepEqual(commandArgs('call', { method: 'github.signIn', params: { action: 'check', x: 1 } }), { method: 'github.signIn', params: { action: 'check' } });
  assert.throws(() => commandArgs('call', { method: 'github.signIn', params: {} }), /start, check or cancel/);
});

test("a new thread's id is a UUID, what held its message back is kept, and its note is short", () => {
  const cloud = { id: '3b241101-e2bb-4255-8caf-4136c566a962', messageId: 'm-1' };
  const kept = (c: unknown) => (commandArgs('create', { text: 'hi', cloud: c }) as { cloud: unknown }).cloud;
  assert.deepEqual(kept({ ...cloud, note: 'n'.repeat(900), notOwner: true, outside: 'gmail', ceiling: 'ask', origin: 'runner', more: 1 }), { ...cloud, note: 'n'.repeat(500), notOwner: true, outside: 'gmail', ceiling: 'ask', origin: 'runner' });
  assert.throws(() => kept({ ...cloud, id: '../x' }), /UUID/);
  assert.throws(() => kept({ id: cloud.id }), /needs an id/);
  assert.throws(() => kept({ ...cloud, ceiling: 'most' }), /ceiling/);
  const thread = (params: unknown) => commandArgs('call', { method: 'cloud.thread', params });
  assert.deepEqual(thread({ id: cloud.id, refuse: true, x: 1 }), { method: 'cloud.thread', params: { id: cloud.id, refuse: true } });
  assert.throws(() => thread({ id: 'x' }), /needs an id/);
});

test('getting ready wakes it; looking, or an agent, does not', () => {
  for (const method of ['cloud.prepare', 'cloud.thread', 'logins.sealKey', 'logins.share']) assert.equal(requestsCompute('call', { method, params: {} }), true);
  assert.equal(requestsCompute('call', { method: 'github.signIn', params: { action: 'start' } }), true);
  assert.equal(requestsCompute('call', { method: 'github.signIn', params: { action: 'check' } }), false);
  assert.equal(requestsCompute('call', { method: 'files.list', params: {} }), false);
  assert.equal(requestsCompute('create', { text: 'x' }), true);
  assert.equal(requestsCompute('send', { by: 'agent' }), false);
});

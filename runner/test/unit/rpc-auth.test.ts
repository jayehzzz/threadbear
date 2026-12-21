// The sign-in proof by itself (docs/protocol/connection.md, "Auth"): what each
// side signs, what counts as a nonce, a thread id and a key, and what a
// client does with a challenge that isn't one. No runner is started: rpc.ts's
// and the clients' own tests cover the socket; these are the rules they rest
// on, where a slip (a proof that isn't a string taken as right, a challenge
// with no nonce answered) would let anyone in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  AUTH_VERSION,
  RunnerNotProvedError,
  answerChallenge,
  authProof,
  isNonce,
  isThreadId,
  isThreadKey,
  loopbackPort,
  newNonce,
  proofMatches,
  threadKey,
} from '../../src/rpc-auth.ts';

const TOKEN = 'the-runner-token';
const RUNNER_NONCE = 'a1'.repeat(32);
const CLIENT_NONCE = 'b2'.repeat(32);
const HERE = { server: 'primary' as const, port: 8797 };

// The documented formulas, worked out without the module.
const hmac = (key: string, text: string) => crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(text).digest('hex');
const challenge = (params: Record<string, unknown> = { version: 1, nonce: RUNNER_NONCE, port: 8797 }) => ({ jsonrpc: '2.0', method: 'auth.challenge', params });

test('the challenge a runner sends is version 1', () => {
  assert.equal(AUTH_VERSION, 1);
});

test('a proof is the HMAC of the role, both nonces, and the server and port it is for', () => {
  assert.equal(authProof(TOKEN, 'client', RUNNER_NONCE, CLIENT_NONCE, HERE), hmac(TOKEN, `threadbear-rpc-auth-v1 client\n${RUNNER_NONCE}\n${CLIENT_NONCE}\nprimary 8797`));
  assert.equal(authProof(TOKEN, 'runner', RUNNER_NONCE, CLIENT_NONCE, { server: 'drain', port: 51234 }), hmac(TOKEN, `threadbear-rpc-auth-v1 runner\n${RUNNER_NONCE}\n${CLIENT_NONCE}\ndrain 51234`));
});

test("a proof is no good for the other role, other nonces, another port, another kind of server or another token", () => {
  const proof = authProof(TOKEN, 'client', RUNNER_NONCE, CLIENT_NONCE, HERE);
  const others = [
    authProof(TOKEN, 'runner', RUNNER_NONCE, CLIENT_NONCE, HERE),
    authProof(TOKEN, 'client', CLIENT_NONCE, RUNNER_NONCE, HERE),
    authProof(TOKEN, 'client', newNonce(), CLIENT_NONCE, HERE),
    authProof(TOKEN, 'client', RUNNER_NONCE, newNonce(), HERE),
    authProof(TOKEN, 'client', RUNNER_NONCE, CLIENT_NONCE, { server: 'primary', port: 8798 }),
    authProof(TOKEN, 'client', RUNNER_NONCE, CLIENT_NONCE, { server: 'drain', port: 8797 }),
    authProof('another-token', 'client', RUNNER_NONCE, CLIENT_NONCE, HERE),
  ];
  for (const other of others) {
    assert.notEqual(other, proof);
    assert.equal(proofMatches(proof, other), false);
  }
  assert.equal(new Set(others).size, others.length);
});

test('only the very proof matches: nothing missing, cut short, longer, or not a string', () => {
  const proof = authProof(TOKEN, 'client', RUNNER_NONCE, CLIENT_NONCE, HERE);
  assert.equal(proofMatches(proof, proof), true);
  assert.equal(proofMatches(proof, String(proof)), true);
  // What a sign-in with no proof, or JSON that isn't a string, hands over.
  for (const not of [undefined, null, true, false, 0, 1, Number.NaN, {}, { proof }, [], [proof], Buffer.from(proof), [...Buffer.from(proof)]]) {
    assert.equal(proofMatches(proof, not), false, `${typeof not} ${JSON.stringify(not)?.slice(0, 40)}`);
  }
  assert.equal(proofMatches(proof, ''), false);
  assert.equal(proofMatches(proof, proof.slice(0, -1)), false);
  assert.equal(proofMatches(proof, `${proof}0`), false);
  assert.equal(proofMatches(proof, proof.toUpperCase()), false);
  assert.equal(proofMatches(proof, `${proof[0] === '0' ? '1' : '0'}${proof.slice(1)}`), false);
  assert.equal(proofMatches(proof, `${proof.slice(0, -1)}${proof.at(-1) === '0' ? '1' : '0'}`), false);
});

test('a nonce is 32 random bytes in lowercase hex, new each time', () => {
  const a = newNonce();
  const b = newNonce();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(isNonce(a), true);
  assert.equal(isNonce(RUNNER_NONCE), true);
  for (const not of [undefined, null, 64, {}, [RUNNER_NONCE], '', 'nonce', RUNNER_NONCE.slice(1), `${RUNNER_NONCE}a`, RUNNER_NONCE.toUpperCase(), `g${RUNNER_NONCE.slice(1)}`, `${RUNNER_NONCE}\n`, ` ${RUNNER_NONCE.slice(1)}`]) {
    assert.equal(isNonce(not), false, JSON.stringify(not));
  }
});

test("a thread's key is the HMAC of its id under the token, so it names only that thread on that runner", () => {
  const key = threadKey(TOKEN, 'thread-1');
  assert.equal(key, hmac(TOKEN, 'threadbear-thread-key-v1\nthread-1'));
  assert.equal(threadKey(TOKEN, 'thread-1'), key);
  assert.notEqual(threadKey(TOKEN, 'thread-2'), key);
  assert.notEqual(threadKey('another-token', 'thread-1'), key);
  assert.notEqual(key, TOKEN);
  assert.equal(isThreadKey(key), true);
});

test('only 64 lowercase hex characters read as a thread key', () => {
  const key = threadKey(TOKEN, 'thread-1');
  for (const not of [undefined, null, 1, {}, [key], '', TOKEN, 'not-a-key', key.slice(1), `${key}0`, key.toUpperCase(), `${key}\n`]) {
    assert.equal(isThreadKey(not), false, JSON.stringify(not));
  }
});

test('a thread id a client may name is one short line of word characters, colons, dots and dashes', () => {
  for (const ok of ['a', '6251858f-aad7-4897-af5b-fbce5c678ebf', 'thread_1', 'box:abc.def-1', 'x'.repeat(128)]) assert.equal(isThreadId(ok), true, ok);
  for (const not of [undefined, null, 7, {}, ['abc'], '', 'x'.repeat(129), 'a b', 'a\nb', 'abc\n', 'a/b', '../x', 'a"b', 'id;rm']) {
    assert.equal(isThreadId(not), false, JSON.stringify(not));
  }
});

test('the port a client binds its proof to is the one it dialed on this Mac, and nothing it dialed elsewhere', () => {
  assert.equal(loopbackPort('ws://127.0.0.1:8797/rpc'), 8797);
  assert.equal(loopbackPort('ws://localhost:9001/rpc'), 9001);
  assert.equal(loopbackPort('ws://[::1]:8797/rpc'), 8797);
  // Left out, the scheme's own.
  assert.equal(loopbackPort('ws://127.0.0.1/rpc'), 80);
  assert.equal(loopbackPort('ws://localhost/rpc'), 80);
  assert.equal(loopbackPort('wss://localhost/rpc'), 443);
  assert.equal(loopbackPort('wss://127.0.0.1:8443/rpc'), 8443);
  // Another machine, or a proxy in front of the runner: the challenge's port is used instead.
  for (const far of ['wss://mac.example.ts.net/rpc', 'wss://mac.example.ts.net:8443/rpc', 'ws://192.168.1.20:8797/rpc', 'ws://127.0.0.1.example.com:8797/rpc', 'ws://localhost.example.com:8797/rpc', 'ws://[::2]:8797/rpc']) {
    assert.equal(loopbackPort(far), undefined, far);
  }
});

test('a client answers a challenge with a fresh nonce and its proof for the port the runner gave', () => {
  const { request, runnerProved } = answerChallenge(TOKEN, challenge());
  assert.equal(request.jsonrpc, '2.0');
  assert.equal(request.id, 1);
  assert.equal(request.method, 'auth.prove');
  assert.deepEqual(Object.keys(request.params).sort(), ['nonce', 'proof']);
  assert.equal(isNonce(request.params.nonce), true);
  assert.notEqual(request.params.nonce, RUNNER_NONCE);
  assert.equal(request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, request.params.nonce, HERE));
  // A nonce of its own each time, so an old proof is no good on a new connection.
  const again = answerChallenge(TOKEN, challenge());
  assert.notEqual(again.request.params.nonce, request.params.nonce);
  assert.notEqual(again.request.params.proof, request.params.proof);
  // The token itself never goes.
  assert.equal(JSON.stringify(request).includes(TOKEN), false);
  assert.equal(runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, request.params.nonce, HERE) }), true);
});

test('the request carries the id it is given, and names the thread only when a thread is signing in', () => {
  assert.equal(answerChallenge(TOKEN, challenge(), { id: 'auth-7' }).request.id, 'auth-7');
  assert.equal(answerChallenge(TOKEN, challenge(), { id: 42 }).request.id, 42);
  const key = threadKey(TOKEN, 'thread-1');
  const mine = answerChallenge(key, challenge(), { threadId: 'thread-1' }).request;
  assert.equal(mine.params.threadId, 'thread-1');
  assert.equal(mine.params.proof, authProof(key, 'client', RUNNER_NONCE, mine.params.nonce, HERE));
  assert.equal('threadId' in answerChallenge(TOKEN, challenge()).request.params, false);
  assert.equal('threadId' in answerChallenge(TOKEN, challenge(), { threadId: '' }).request.params, false);
});

test('the proof is for the port the client dialed and the server it meant, whatever the challenge says', () => {
  // A challenge passed on from a runner on another port: answered for the
  // port dialed, which that runner works out differently and turns away.
  const relayed = answerChallenge(TOKEN, challenge({ version: 1, nonce: RUNNER_NONCE, port: 51234 }), { port: 8797 });
  const nonce = relayed.request.params.nonce;
  assert.equal(relayed.request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, nonce, HERE));
  assert.notEqual(relayed.request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, nonce, { server: 'primary', port: 51234 }));
  assert.equal(relayed.runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, nonce, { server: 'primary', port: 51234 }) }), false);
  assert.equal(relayed.runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, nonce, HERE) }), true);
  // A dialed port alone is enough: the challenge need not name one.
  const bare = answerChallenge(TOKEN, challenge({ nonce: RUNNER_NONCE }), { port: 8797 });
  assert.equal(bare.request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, bare.request.params.nonce, HERE));
  // Meant for a draining runner's own server: a main one's answer doesn't prove it.
  const drain = answerChallenge(TOKEN, challenge(), { server: 'drain' });
  const drainNonce = drain.request.params.nonce;
  assert.equal(drain.request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, drainNonce, { server: 'drain', port: 8797 }));
  assert.equal(drain.runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, drainNonce, HERE) }), false);
  assert.equal(drain.runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, drainNonce, { server: 'drain', port: 8797 }) }), true);
});

test("the runner has proved itself only with its own proof for this connection: not the client's played back, another token's, or none", () => {
  const { request, runnerProved } = answerChallenge(TOKEN, challenge());
  const nonce = request.params.nonce;
  assert.equal(runnerProved({ proof: request.params.proof }), false, "the client's own proof sent back");
  assert.equal(runnerProved({ proof: authProof('another-token', 'runner', RUNNER_NONCE, nonce, HERE) }), false);
  assert.equal(runnerProved({ proof: authProof(TOKEN, 'runner', RUNNER_NONCE, newNonce(), HERE) }), false, 'a proof from another connection');
  assert.equal(runnerProved({ proof: authProof(TOKEN, 'runner', nonce, RUNNER_NONCE, HERE) }), false);
  for (const not of [undefined, null, {}, { proof: undefined }, { proof: null }, { proof: true }, { proof: 1 }, { proof: '' }, { proof: [] }, { ok: true }, 'yes', true, 1, []]) {
    assert.equal(runnerProved(not), false, JSON.stringify(not));
  }
});

test("anything that isn't a whole challenge is refused as not the runner, never answered", () => {
  const other = newNonce();
  const not: [string, unknown][] = [
    ['nothing', undefined],
    ['null', null],
    ['a string', 'auth.challenge'],
    ['a number', 1],
    ['true', true],
    ['an empty object', {}],
    ['a list', [challenge()]],
    ['a result, as an old runner answers a bearer client', { jsonrpc: '2.0', id: 1, result: {} }],
    ['another notification with a nonce and a port', { jsonrpc: '2.0', method: 'threads.updated', params: { nonce: other, port: 8797 } }],
    ["a client's own message sent back", { jsonrpc: '2.0', id: 1, method: 'auth.prove', params: { nonce: other, port: 8797 } }],
    ['no method', { jsonrpc: '2.0', params: { nonce: other, port: 8797 } }],
    ['no params', { jsonrpc: '2.0', method: 'auth.challenge' }],
    ['null params', { jsonrpc: '2.0', method: 'auth.challenge', params: null }],
    ['params that are a string', { jsonrpc: '2.0', method: 'auth.challenge', params: 'nonce' }],
    ['no nonce', challenge({ version: 1, port: 8797 })],
    ['a null nonce', challenge({ nonce: null, port: 8797 })],
    ['a number for a nonce', challenge({ nonce: 1234, port: 8797 })],
    ['an empty nonce', challenge({ nonce: '', port: 8797 })],
    ['a short nonce', challenge({ nonce: other.slice(2), port: 8797 })],
    ['a long nonce', challenge({ nonce: `${other}00`, port: 8797 })],
    ['a nonce in capitals', challenge({ nonce: other.toUpperCase().replace(/[0-9]/g, 'A'), port: 8797 })],
    ['a nonce that is not hex', challenge({ nonce: 'z'.repeat(64), port: 8797 })],
    ['a nonce in a list', challenge({ nonce: [other], port: 8797 })],
    ['no port', challenge({ nonce: other })],
    ['port 0', challenge({ nonce: other, port: 0 })],
    ['a negative port', challenge({ nonce: other, port: -8797 })],
    ['a port past the last one', challenge({ nonce: other, port: 65536 })],
    ['a port that is not whole', challenge({ nonce: other, port: 8797.5 })],
    ['a port as a string', challenge({ nonce: other, port: '8797' })],
    ['a null port', challenge({ nonce: other, port: null })],
    ['a port that is not a number', challenge({ nonce: other, port: Number.NaN })],
  ];
  for (const [what, msg] of not) {
    assert.throws(
      () => answerChallenge(TOKEN, msg),
      (e: unknown) => e instanceof RunnerNotProvedError && e.notProved === true && e.timedOut === false && /didn't send an auth challenge/.test(e.message),
      what,
    );
  }
  // A dialed port that can't be one is no better than a challenge's.
  for (const port of [0, -1, 65536, 80.5, Number.NaN]) assert.throws(() => answerChallenge(TOKEN, challenge(), { port }), RunnerNotProvedError, String(port));
});

test('every real TCP port is taken, the first and the last too', () => {
  for (const port of [1, 80, 443, 8797, 65535]) {
    const { request } = answerChallenge(TOKEN, challenge({ nonce: RUNNER_NONCE, port }));
    assert.equal(request.params.proof, authProof(TOKEN, 'client', RUNNER_NONCE, request.params.nonce, { server: 'primary', port }), String(port));
    assert.doesNotThrow(() => answerChallenge(TOKEN, challenge(), { port }), String(port));
  }
});

test('a runner that never proved itself is told apart from one that was too slow to', () => {
  const refused = new RunnerNotProvedError('not the runner');
  assert.equal(refused.notProved, true);
  assert.equal(refused.timedOut, false);
  assert.equal(refused.message, 'not the runner');
  assert.ok(refused instanceof Error);
  const slow = new RunnerNotProvedError('too slow', { timedOut: true });
  assert.equal(slow.notProved, true);
  assert.equal(slow.timedOut, true);
  assert.equal(new RunnerNotProvedError('x', { timedOut: false }).timedOut, false);
});

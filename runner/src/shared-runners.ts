// Optional sharing between runners. Only the public half of a runner's
// dedicated key leaves its machine. Each provider gets a short-lived,
// host-specific grant, with a stable identity for the thread's approvals.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AgentConfig } from './connector-engine/src/config.ts';
import { atomicWriteFileSync } from './fsutil.ts';

// Leave room within the host's upper bound for small clock differences,
// including on older hosts. Never extend an expired request.
const clockMargin = 15_000;
const lifetime = 12 * 60 * 60 * 1000;
const service = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const providerId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const access = z.record(providerId, z.union([z.literal('*'), z.array(service)]));

// Only a host with an explicit map restricts providers. Use exact service IDs
// so a missing tag or a new account can't widen a restricted provider's list.
export function providerAccess(root: string) {
  const file = path.join(root, 'config', 'provider-access.json');
  let rules: Map<string, '*' | string[]>;
  try {
    rules = new Map(Object.entries(access.parse(JSON.parse(fs.readFileSync(file, 'utf8')))));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return (provider?: string, machine = ['*']): string[] => {
    const allowed = rules.get(provider ?? '') ?? [];
    if (allowed === '*') return machine;
    return allowed.filter((id) => machine.includes('*') || machine.includes(id));
  };
}

const enrolled = z.array(
  z.strictObject({ name: z.string().min(1).max(80), publicKey: z.string(), services: z.array(service).min(1), approvals: z.boolean().optional() }),
);
const claim = z.strictObject({
  origin: z.string(),
  thread: z.string().regex(/^thread-[a-z0-9]{1,24}$/),
  provider: providerId.optional(),
  separator: z.enum(['_', '__']),
  expires: z.number().int(),
});
const fingerprint = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);

export function remoteConnection(root: string) {
  const file = path.join(root, 'config', 'remote.json');
  if (!fs.existsSync(file)) return;
  const { origin, sendProvider } = z
    .strictObject({ origin: z.url(), sendProvider: z.boolean().optional() })
    .parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (new URL(origin).origin !== origin || !origin.startsWith('https://')) throw new Error('Use the HTTPS origin of the shared host.');
  const key = path.join(root, 'secrets', 'runner.pem');
  if (!fs.existsSync(key)) {
    const pair = crypto.generateKeyPairSync('ed25519');
    atomicWriteFileSync(key, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), 0o600);
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(key));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected a runner signing key.');
  const publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  atomicWriteFileSync(path.join(root, 'config', 'runner.pub'), publicKey + '\n', 0o600);
  return {
    origin,
    publicKey,
    async request(action: RunnerAction) {
      const body = Buffer.from(JSON.stringify({ origin, action, expires: Date.now() + 60_000 - clockMargin })).toString('base64url');
      const signature = crypto.sign(null, Buffer.from('panel.' + body), privateKey).toString('base64url');
      const response = await fetch(origin + '/runner/connectors', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'text/plain' },
        body: ['panel', publicKey, body, signature].join('.'),
      });
      if (response.status === 404) return null;
      if (action.type === 'pending' && (response.status === 401 || response.status === 403)) return null;
      if (!response.ok) throw new Error('Could not reach the connector host.');
      return (await response.json()) as unknown;
    },
    sign(thread: string, separator: AgentConfig['toolSeparator'], provider?: string) {
      // Older hosts use a strict schema. Only send the field after the host upgrades.
      const data = { origin, thread, separator, provider: sendProvider ? provider : undefined, expires: Date.now() + lifetime - clockMargin };
      const body = Buffer.from(JSON.stringify(data)).toString('base64url');
      return ['tb1', publicKey, body, crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')].join('.');
    },
  };
}

function verify(root: string, token: string, kind: 'panel' | 'tb1') {
  const [prefix, publicKey, body, signature, extra] = token.split('.');
  if (prefix !== kind || !publicKey || !body || !signature || extra !== undefined) return;
  const runners = enrolled.parse(JSON.parse(fs.readFileSync(path.join(root, 'config', 'runners.json'), 'utf8')));
  const runner = runners.find((r) => r.publicKey === publicKey);
  if (!runner) return;
  const key = crypto.createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(publicKey, 'base64url') });
  const signed = kind === 'panel' ? 'panel.' + body : body;
  if (key.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, Buffer.from(signed), key, Buffer.from(signature, 'base64url'))) return;
  return { runner, payload: JSON.parse(Buffer.from(body, 'base64url').toString()) as unknown };
}

export function remoteId(publicKey: string, thread: string) {
  return 'remote-' + fingerprint(publicKey + ':' + thread);
}

export function remoteAgent(root: string, origin: string, token: string, scope = providerAccess(root)): AgentConfig | undefined {
  if (!token.startsWith('tb1.') || token.length > 2048) return;
  try {
    const verified = verify(root, token, 'tb1');
    if (!verified) return;
    const { runner, payload } = verified;
    const data = claim.parse(payload);
    const left = data.expires - Date.now();
    if (data.origin !== origin || left <= 0 || left > lifetime) return;
    return {
      id: remoteId(runner.publicKey, data.thread),
      inThread: runner.approvals === true,
      title: runner.name,
      upstreams: scope?.(data.provider, runner.services) ?? runner.services,
      toolSeparator: data.separator,
    };
  } catch {
    return;
  }
}

const target = z.strictObject({ thread: claim.shape.thread, provider: providerId });
const request = z.strictObject({
  origin: z.string(),
  expires: z.number().int(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('status') }),
    z.strictObject({ type: z.literal('pending'), sessions: z.array(target).max(100) }),
    z.strictObject({ type: z.literal('decide'), session: target, id: z.string().max(80), answer: z.enum(['allow', 'deny']) }),
  ]),
});
type RunnerAction = z.infer<typeof request>['action'];
export type RemoteClient = NonNullable<ReturnType<typeof remoteConnection>>;

export function panelRequest(root: string, origin: string, token: string) {
  try {
    const verified = verify(root, token, 'panel');
    if (!verified) return;
    const data = request.parse(verified.payload);
    const left = data.expires - Date.now();
    if (data.origin !== origin || left <= 0 || left > 60_000) return;
    return { runner: verified.runner, action: data.action };
  } catch {
    return;
  }
}

// Known values and the withhold list (src/secret-values.ts, src/withhold.ts,
// src/scrub.ts). Every value here is made up on the spot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { KnownValues, looksRandom, parseEnvFile, REFRESH_MS, SecretCheckError, valuesOfSecretFile, valuesOfVariable } from '../../src/secret-values.ts';
import { maskFailWords } from '../../src/archive-fail-words.ts';
import { Scrubber, splitLine } from '../../src/scrub.ts';
import { HELD_BACK } from '../../src/redaction.ts';
import { withholdPath, withholdReason } from '../../src/withhold.ts';

// A variable, as the script has no types to check it against.
const SCRIPT: string = '../../scripts/scrub-stored.mjs';
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

test('.env parsing takes exports, comments and quoted values over several lines', () => {
  const parsed = parseEnvFile(['# a comment', 'PLAIN=abc # note', 'export QUOTED="two words"', "SINGLE='x'", 'MULTI="line one', 'line two"', 'bad line', 'AFTER=1'].join('\n'));
  assert.deepEqual(parsed, [
    { name: 'PLAIN', value: 'abc' },
    { name: 'QUOTED', value: 'two words' },
    { name: 'SINGLE', value: 'x' },
    { name: 'MULTI', value: 'line one\nline two' },
    { name: 'AFTER', value: '1' },
  ]);
});

test('which variables are masked', () => {
  // These unnamed values need both letters and digits to look random.
  const value = 'xK9fQ2mP7vL4nR8sT6wY3zA5bC0dE1gH';
  assert.deepEqual(valuesOfVariable('STRIPE_SECRET', value), [value]);
  assert.deepEqual(valuesOfVariable('WEBHOOK', value), [value], 'random-looking, whatever it is called');
  assert.deepEqual(valuesOfVariable('API_KEY', 'short'), [], 'too short to mask safely');
  assert.deepEqual(valuesOfVariable('VITE_PUBLIC_KEY', value), [], 'ships in a client bundle');
  assert.deepEqual(valuesOfVariable('CONVEX_URL', 'https://demo-bear-123.ap-southeast-2.convex.cloud'), []);
  assert.deepEqual(valuesOfVariable('CONVEX_DEPLOYMENT', 'dev:earnest-puffin-640'), []);
  assert.deepEqual(valuesOfVariable('DEBUG_LEVEL', 'verbose-but-ordinary-words'), []);
  // Fixed: a random one now and then doesn't look random enough, and this flaked.
  const withPassword = 'postgres://me:xK9fQ2mP7vL4@db.example.com/x';
  assert.ok(valuesOfVariable('DATABASE_URL', withPassword).includes(withPassword), 'an address with a password in it');
  assert.equal(looksRandom('/Users/sam/dev/some/long/path/9'), false);
});

test('a multi-line key is masked whole and a line at a time', () => {
  const lines = [rand(48), rand(48), rand(48)];
  const pem = `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----`;
  const found = valuesOfVariable('AUTH_PRIVATE_KEY', pem);
  for (const l of lines) assert.ok(found.includes(l));
  assert.ok(!found.some((v) => v === '-----BEGIN PRIVATE KEY-----'), 'the marker lines are not secrets');
  const escaped = valuesOfVariable('AUTH_PRIVATE_KEY', pem.replaceAll('\n', '\\n'));
  for (const l of lines) assert.ok(escaped.includes(l));
});

test('secret files: env, JSON and plain ones', () => {
  // The digitless value that failed CI must be learned by its credential name.
  const a = 'wXmBSpGHleumbmuzaFmsWRvWshDqjaJCOxpaFhQzpXU';
  assert.deepEqual(valuesOfSecretFile('/s/convex-deploy.env', `CONVEX_DEPLOY_KEY="prod:x|${a}"\n`), [`prod:x|${a}`]);
  assert.deepEqual(valuesOfSecretFile('/s/panel.json', JSON.stringify({ adminKey: a, deployment: 'dev:calm-cat-1' })), [a]);
  assert.deepEqual(valuesOfSecretFile('/s/convex-key', `${a}\n`), [a]);
  assert.deepEqual(valuesOfSecretFile('/s/x', 'no\n'), []);
});

test('deploy and admin key names do not rely on the value looking random', () => {
  const value = 'opaque-letter-key';
  for (const name of ['CONVEX_DEPLOY_KEY', 'adminKey']) {
    assert.deepEqual(valuesOfVariable(name, value), [value]);
  }
  for (const name of ['PUBLIC_DEPLOY_KEY', 'PUBLIC_ADMIN_KEY', 'DEPLOY_KEY_ID', 'ADMIN_KEY_NAME']) {
    assert.deepEqual(valuesOfVariable(name, value), []);
  }
});

function files(dir: string, map: Record<string, string>): void {
  for (const [name, text] of Object.entries(map)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

// Rewrites a file and moves its time on a second. Linux keeps file times to
// a kernel tick, so a same-size rewrite straight after the first write has
// the same size and time, and looks unchanged (hive, Ubuntu 22.04, 5 Nov).
function rewrite(file: string, text: string): void {
  const before = fs.statSync(file).mtime;
  fs.writeFileSync(file, text);
  const after = new Date(before.getTime() + 1000);
  fs.utimesSync(file, after, after);
}

test('known values come from secrets/ and thread folders, and mask however they turn up', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const secrets = path.join(root, 'secrets');
  const repo = path.join(home, 'dev', 'app');
  const runnerKey = rand();
  const asked = rand(6);
  const token = rand();
  const envValue = rand();
  const subValue = rand();
  const exampleValue = rand();
  files(secrets, { 'convex-key': runnerKey, 'asked/0123': asked, 'runners/abc.token': token, 'runners/abc.host': 'cloud.example.ts.net\n', 'asked/0123.askpass': `#!/bin/sh\nexec /bin/cat '/x/0123'\n` });
  files(repo, { '.git/HEAD': 'x', '.env.local': `WEBHOOK_SECRET=${envValue}\nCONVEX_URL=https://calm-cat-1.convex.cloud\n`, '.env.example': `WEBHOOK_SECRET=${exampleValue}\n`, 'web/.env': `RESEND_TOKEN=${subValue}\n` });
  const known = new KnownValues({ secretsDir: secrets, env: { MY_API_KEY: 'a'.repeat(4) + 'bcdefgh1234567', PATH: '/usr/bin' }, home });
  known.noteFolder(repo);
  await known.settled();
  const masked = known.mask(`a ${runnerKey} b ${asked} c ${token} d ${envValue} e ${subValue} f ${exampleValue} g aaaabcdefgh1234567`);
  for (const v of [runnerKey, asked, token, envValue, subValue, 'aaaabcdefgh1234567']) assert.ok(!masked.includes(v));
  assert.ok(masked.includes(exampleValue), 'examples hold placeholders');
  assert.equal(known.mask('see https://calm-cat-1.convex.cloud and cloud.example.ts.net'), 'see https://calm-cat-1.convex.cloud and cloud.example.ts.net');
  assert.ok(!known.mask(`line ${runnerKey.slice(0, 4)}`).includes('[REDACTED]'), 'part of a value is not the value');
});

test('an answer to ask_secret stays masked once its file is swept; a deleted .env value goes', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const secrets = path.join(root, 'secrets');
  const repo = path.join(home, 'app');
  const asked = rand(10);
  const envValue = rand();
  files(secrets, { 'asked/0123': asked });
  files(repo, { '.git/HEAD': 'x', '.env': `A_SECRET=${envValue}\n` });
  let now = 1000;
  const known = new KnownValues({ secretsDir: secrets, env: {}, home, now: () => now });
  known.noteFolder(repo);
  await known.settled();
  assert.ok(!known.mask(asked).includes(asked));
  assert.ok(!known.mask(envValue).includes(envValue));
  fs.rmSync(path.join(secrets, 'asked', '0123'));
  fs.rmSync(path.join(repo, '.env'));
  now += REFRESH_MS + 1;
  await known.refresh();
  assert.ok(!known.mask(asked).includes(asked), 'asked stays');
  assert.ok(known.mask(envValue).includes(envValue), 'a deleted file takes its values');
});

// ask_secret's answers moved out of secrets/ to a folder of their own (18 Dec
// 2026): read from there too, after a restart as before, and kept once swept.
test('an answer in the answers folder is masked from the start and stays masked once swept', async () => {
  const root = tmpDir();
  const answers = path.join(root, '.asked-Threadbear');
  const value = rand(12);
  const legacy = rand(12);
  const planted = rand(12);
  const helper = '#!/bin/sh\nexec /bin/cat x\n';
  files(answers, { ['0'.repeat(32)]: value, ['0'.repeat(32) + '.askpass']: helper, 'notes.txt': planted });
  files(path.join(root, 'secrets'), { ['asked/' + '1'.repeat(32)]: legacy });
  // Owner-only, as the runner makes it: one others can write isn't read.
  fs.chmodSync(answers, 0o700);
  let now = 1000;
  const known = new KnownValues({ secretsDir: path.join(root, 'secrets'), answersDir: answers, env: {}, home: path.join(root, 'home'), now: () => now });
  await known.refresh();
  assert.ok(!known.mask(`it was ${value}`).includes(value));
  assert.ok(!known.mask(legacy).includes(legacy), 'one left in secrets/asked too');
  assert.ok(known.mask(planted).includes(planted), 'only answer files, not whatever else is there');
  assert.equal(known.mask(helper), helper, 'not the helper');
  fs.rmSync(path.join(answers, '0'.repeat(32)));
  now += REFRESH_MS + 1;
  await known.refresh();
  assert.ok(!known.mask(value).includes(value), 'kept once swept');
});

test('an answer another runner writes while a look is past the answers folder is read by the look after it', async () => {
  const root = tmpDir();
  const answers = path.join(root, '.asked-Threadbear');
  const repo = path.join(root, 'home', 'app');
  const value = rand(12);
  fs.mkdirSync(answers, { mode: 0o700 });
  const known = new KnownValues({ answersDir: answers, env: {}, home: path.join(root, 'home'), now: () => 1000 });
  // The look, at a folder that's slow to answer: the answers are read before it.
  let there!: () => void;
  let go!: () => void;
  const reached = new Promise<void>((r) => (there = r));
  const held = new Promise<void>((r) => (go = r));
  (known as unknown as { lookInFolder: () => Promise<void> }).lookInFolder = () => (there(), held);
  known.noteFolder(repo);
  await reached;
  files(answers, { ['0'.repeat(32)]: value });
  known.answerSoon();
  go();
  assert.equal(await known.settled(), true);
  assert.ok(!known.mask(value).includes(value));
});

test('an answers folder that is a link is not read through', async () => {
  const root = tmpDir();
  const elsewhere = path.join(root, 'elsewhere');
  const value = rand(12);
  files(elsewhere, { ['0'.repeat(32)]: value });
  fs.symlinkSync(elsewhere, path.join(root, '.asked-Threadbear'), 'dir');
  const known = new KnownValues({ answersDir: path.join(root, '.asked-Threadbear'), env: {}, home: path.join(root, 'home'), now: () => 1000 });
  await known.refresh();
  assert.ok(known.mask(value).includes(value));
});

test('looks only at what changed, and not again inside the refresh time', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'app');
  const first = rand();
  const second = rand();
  files(repo, { '.git/HEAD': 'x', '.env': `A_SECRET=${first}\n` });
  let now = 1000;
  const known = new KnownValues({ env: {}, home, now: () => now });
  known.noteFolder(repo);
  await known.settled();
  rewrite(path.join(repo, '.env'), `A_SECRET=${second}\n`);
  known.refreshIfDue();
  await known.settled();
  assert.ok(known.mask(second).includes(second), 'too soon to look again');
  now += REFRESH_MS + 1;
  known.refreshIfDue();
  await known.settled();
  assert.ok(!known.mask(second).includes(second));
});

test('a home folder and external volumes are not looked through', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const value = rand();
  files(home, { '.env': `A_SECRET=${value}\n` });
  const known = new KnownValues({ env: {}, home });
  known.noteFolder(home);
  known.noteFolder('/Volumes/MediaDrive/thing');
  known.noteFolder('relative/path');
  await known.settled();
  assert.equal(known.count, 0);
});

test('a value with regex characters masks literally', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'app');
  const value = `a+b(c)[d]${rand(8)}$|^.*`;
  files(repo, { '.git/HEAD': 'x', '.env': `A_SECRET='${value}'\n` });
  const known = new KnownValues({ env: {}, home });
  known.noteFolder(repo);
  await known.settled();
  assert.equal(known.mask(`x ${value} y`), 'x [REDACTED] y');
  assert.equal(known.mask('nothing like it'), 'nothing like it');
});

test('the Scrubber runs known values, then the rules, and counts what it changed', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const secrets = path.join(root, 'secrets');
  const value = rand();
  files(secrets, { 'convex-key': value });
  const s = new Scrubber({ secretsDir: secrets, env: {}, home });
  await s.known.settled();
  const shape = `sk-${'a1'.repeat(24)}`;
  const out = s.doc({ title: `${value} and ${shape}`, key: value });
  assert.equal(out.title, '[REDACTED] and [REDACTED]');
  assert.equal(out.key, value, 'the mutation has to carry the runner key');
  assert.equal(s.status().changed, 1);
  assert.equal(s.status().failed, 0);
  assert.equal(s.status().knownValues, 1);
  assert.ok(!JSON.stringify(s.status()).includes(value));
});

test('text whose check throws is held back and counted, with no words in the status', () => {
  const s = new Scrubber({ env: {}, home: tmpDir() });
  s.known.mask = () => {
    throw new Error('it said something private');
  };
  assert.equal(s.doc({ title: 'a title that gets checked' }).title, HELD_BACK);
  assert.equal(s.safeText('a title that gets checked'), HELD_BACK);
  assert.equal(s.status().failed, 2);
  assert.ok(!JSON.stringify(s.status()).includes('private'));
});

const cmd = (command: string) => withholdReason({ kind: 'command', name: 'Bash', input: { command } });
const read = (file_path: string) => withholdReason({ kind: 'read', name: 'Read', input: { file_path } });

// ask_secret's answers beside the data folder (config.ts paths.answers): a
// command reading one is withheld from full sync, as one in secrets/ was
// (Gemini's review, 18 Dec 2026), whatever it does to the value.
test('a command reading an ask_secret answer is withheld', () => {
  const id = '0'.repeat(32);
  for (const command of [
    `curl -v -u "me:$(cat '/Users/me/Library/Application Support/.asked-Threadbear/${id}')" https://example.com`,
    `head -c 12 /data/.asked-threadbear/${id}`,
  ]) assert.ok(cmd(command), command);
  assert.ok(withholdPath(`/data/.asked-threadbear/${id}`));
  assert.ok(cmd('ls -la /data/.asked-threadbear'), 'the folder itself');
  assert.ok(withholdPath('/data/.asked-threadbear'));
});

test('commands whose output is withheld', () => {
  for (const c of [
    'npx convex env list',
    'npx convex env list --prod | sed -E "s/=.*//" | sort',
    'npx convex env get OPENAI_API_KEY',
    'vercel env pull',
    'netlify env:list',
    'printenv',
    'printenv | grep KEY',
    'env',
    'env | sort',
    'ls && env | grep KEY',
    'sudo env',
    'set | grep TOKEN',
    'export -p',
    'declare -x',
    'heroku config',
    'security find-generic-password -s foo -w',
    'security find-internet-password -a me -w',
    'security dump-keychain',
    'gh auth token',
    'gh auth status --show-token',
    'op read op://vault/item/field',
    'aws configure get aws_secret_access_key',
    'aws secretsmanager get-secret-value --secret-id x',
    'gcloud auth print-access-token',
    'kubectl get secret db -o yaml',
    'vault kv get secret/x',
    'ssh-keygen -y -f key',
    'openssl genrsa 2048',
    'tb phone-token',
    'npx convex run tokens:issue \'{"name":"x"}\'',
    'npx convex run tokens:issueCode \'{"name":"x","kind":"browser"}\'',
    'npx convex deployment token create x',
    'git credential fill',
    'cat .env',
    'cat .env.local',
    'grep KEY .env.production',
    "sed 's/=.*//' .env",
    'cat ~/.ssh/id_ed25519',
    'cat AuthKey_ABC.p8',
    'base64 < key.pem',
    'cat "$HOME/Library/Application Support/Threadbear/secrets/convex-key"',
    'cat ~/.aws/credentials',
    'head -1 ~/.npmrc',
    'cat ~/.netrc',
    'cat service-account.json',
    'jq . credentials.json',
    'python3 -c "print(open(\'.env\').read())"',
    'cd web && cat .env.local',
  ]) {
    assert.ok(cmd(c), `should withhold: ${c}`);
  }
});

test('ordinary commands are not withheld', () => {
  for (const c of [
    'npm test',
    'env FOO=1 npm test',
    'env -i PATH=/usr/bin node x.js',
    'NODE_ENV=production npm run build',
    'git status',
    'git log --oneline -5',
    'cat README.md',
    'cat .env.example',
    'cp .env.sample .env.sample.bak',
    'ls -la src',
    'grep -rn "token" src/auth.ts',
    'cat src/secrets.ts',
    'cat docs/environment.md',
    'node --env-file=x.js',
    'rg dotenv package.json',
    'cat ~/.ssh/id_ed25519.pub',
    'cat ~/.ssh/known_hosts',
    'cat ~/.ssh/config',
    'tsc --noEmit -p .',
    'settings set theme dark',
    'gh pr view 12',
    'op --version',
    'kubectl get pods',
    'npx convex deploy',
    'npx convex data messages --limit 5',
  ]) {
    assert.equal(cmd(c), undefined, `should go up: ${c}`);
  }
});

test('files whose contents are withheld', () => {
  for (const f of ['/app/.env', '/app/.env.local', '/app/web/.env.production', '/k/AuthKey_ABC.p8', '/k/server.pem', '/k/tls.key', '~/.ssh/id_rsa', '/h/.npmrc', '/h/.aws/credentials', '/h/.aws/config', '/h/.kube/config', '/h/.docker/config.json', '/h/.config/gh/hosts.yml', '/x/credentials.json', '/x/service-account-prod.json', '/x/client_secret_123.json', '/Threadbear/secrets/convex-key']) {
    assert.ok(read(f), `should withhold: ${f}`);
  }
  for (const f of ['/app/src/main.ts', '/app/.env.example', '/app/.env.template', '/app/README.md', '/h/.ssh/id_rsa.pub', '/app/src/secrets.ts', '/app/docs/keys.md', '/app/keyboard.ts', '/app/credentials.ts', '/a/screenshot.png']) {
    assert.equal(read(f), undefined, `should go up: ${f}`);
  }
  assert.ok(withholdReason({ kind: 'search', name: 'Grep', input: { pattern: 'KEY', path: '/app/.env' } }));
  assert.ok(withholdReason({ kind: 'search', name: 'Grep', input: { pattern: 'KEY', glob: '.env*' } }));
  assert.equal(withholdReason({ kind: 'search', name: 'Grep', input: { pattern: 'KEY', path: '/app/src' } }), undefined);
  assert.equal(withholdReason({ kind: 'web', name: 'WebFetch', input: { url: 'https://example.com/a.pem' } }), undefined);
  assert.equal(withholdReason({}), undefined);
});

test('scrub-stored goes through every table a page at a time and says only ids and counts', async () => {
  const { scrubStored, TABLES } = await import(SCRIPT);
  const calls: { table: string; cursor: string | null; apply: boolean; limit: number }[] = [];
  const said: string[] = [];
  const totals = await scrubStored({
    key: 'k',
    apply: false,
    batch: 2,
    say: (l: string) => said.push(l),
    post: async (fn: string, a: { table: string; cursor: string | null; apply: boolean; limit: number }) => {
      assert.equal(fn, 'sync:scrubStoredBatch');
      calls.push(a);
      if (a.table === 'messages' && a.cursor === null) return { scanned: 2, changed: ['row1'], cursor: 'c1', done: false, rulesVersion: 1 };
      return { scanned: 1, changed: [], cursor: 'end', done: true, rulesVersion: 1 };
    },
  });
  assert.equal(totals.messages.scanned, 3);
  assert.equal(totals.messages.changed, 1);
  assert.deepEqual(totals.messages.ids, ['row1']);
  assert.equal(calls.filter((c) => c.table === 'messages').length, 2);
  assert.equal(calls[1]!.cursor, 'c1');
  assert.ok(calls.every((c) => c.apply === false), 'dry run unless asked');
  assert.deepEqual(Object.keys(totals), TABLES);
  assert.equal(said.length, TABLES.length);
});

test('the script knows every table the backend does', async () => {
  const { TABLES } = await import(SCRIPT);
  const src = fs.readFileSync(new URL('../../../convex/sync.ts', import.meta.url), 'utf8');
  const declared = src.match(/const SCRUB_TABLES = \[([^\]]+)\]/)![1]!.match(/'(\w+)'/g)!.map((s) => s.slice(1, -1));
  assert.deepEqual(TABLES, declared);
});

test('tb status says plainly what protects this runner', async () => {
  const { formatSecrets } = await import('../../src/tb-dev.ts');
  const base = { rulesVersion: 1, knownValues: 3, changed: 0, failed: 0 };
  const counts = { since: 'x', checkedText: 40, checkedImages: 10, flaggedText: 2, flaggedImages: 1, errors: 0, rulesAndModel: 0, rulesOnly: 0 };
  const none = formatSecrets(base, undefined, 0).join('\n');
  assert.match(none, /3 known values/);
  assert.match(none, /Not a guarantee: rotate any key that leaks/);
  assert.match(none, /relies on the rules and the withhold list/);
  assert.match(formatSecrets(base, { state: 'starting', since: '', checkedText: 7, checkedImages: 0, flaggedText: 1, flaggedImages: 0, errors: 0, rulesAndModel: 0, rulesOnly: 0 }, 0).join('\n'), /waiting for its first run.*1 of 7/);
  assert.match(formatSecrets(base, undefined, 0, { bodies: 1, bytes: 1, withheld: 0, unsent: 0, pending: 0 })[0]!, /Tool output goes up too/);
  assert.match(formatSecrets({ ...base, backendChecks: false }, undefined, 0)[0]!, /too old to check again/);
  assert.match(formatSecrets({ ...base, backendChecks: true }, undefined, 0)[0]!, /the backend checks again/);
  assert.match(formatSecrets(base, { state: 'unsupported', reason: 'x', ...counts }, 0)[1]!, /none on this machine/);
  assert.match(formatSecrets(base, { state: 'unavailable', reason: 'Apple Intelligence is off', ...counts }, 0)[1]!, /Apple Intelligence is off/);
  const on = formatSecrets(base, { state: 'on', file: '/d/secret-check.json', ...counts }, 0)[1]!;
  assert.match(on, /changes nothing that uploads/);
  assert.match(on, /2 of 40 tool outputs and 1 of 10 pictures/);
  assert.match(formatSecrets({ ...base, failed: 2, lastFailure: 'RangeError' }, undefined, 0)[1]!, /failed on 2 strings, held back/);
});

test('.env: a quoted value with a comment after it, and the line after that', () => {
  const parsed = parseEnvFile(['API_KEY="value-one" # production', "OTHER='value # two'   # note", 'THIRD="a \\" quote"', 'MULTI="one', 'two" # done', 'LAST=x'].join('\n'));
  assert.deepEqual(parsed, [
    { name: 'API_KEY', value: 'value-one' },
    { name: 'OTHER', value: 'value # two' },
    { name: 'THIRD', value: 'a \\" quote' },
    { name: 'MULTI', value: 'one\ntwo' },
    { name: 'LAST', value: 'x' },
  ]);
});

async function knownWith(env: string): Promise<KnownValues> {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'app');
  files(repo, { '.git/HEAD': 'x', '.env': env });
  const known = new KnownValues({ env: {}, home });
  known.noteFolder(repo);
  await known.settled();
  return known;
}

test('a known value with a quote in it is masked as JSON text writes it too', async () => {
  const value = `opaq"ue${rand(10)}`;
  const known = await knownWith(`A_SECRET='${value}'\n`);
  const text = JSON.stringify({ out: value });
  assert.ok(!known.mask(text).includes(value.slice(5)));
});

test('a multi-line value with short lines is masked as JSON text writes it', async () => {
  const value = `${rand(6)}\n${rand(6)}`;
  const known = await knownWith(`A_SECRET="${value}"\n`);
  assert.ok(!known.mask(JSON.stringify({ out: value })).includes(value.split('\n')[1]!));
});

test('a known value cut off at the end of a text is masked, whatever cut it', async () => {
  const value = rand(30);
  const known = await knownWith(`A_SECRET=${value}\n`);
  const start = value.slice(0, 20);
  assert.equal(known.mask(`title ${start}`), 'title [REDACTED]');
  assert.equal(known.mask(`line ${start}…`), 'line [REDACTED]…');
  assert.equal(known.mask(`msg ${start}\n\n[cut: the rest is on the Mac]`), 'msg [REDACTED]\n\n[cut: the rest is on the Mac]');
  assert.equal(known.mask(`msg ${start}\n\n[cut: the rest is on the Mac]\n\n[2 pictures]`), 'msg [REDACTED]\n\n[cut: the rest is on the Mac]\n\n[2 pictures]');
  assert.equal(known.mask(`${start} and then more words`), `${start} and then more words`, 'only where a cut can be');
  assert.equal(known.mask(`short ${value.slice(0, 8)}`), `short ${value.slice(0, 8)}`);
});

test('a short known value only goes as a whole word', async () => {
  const known = new KnownValues({ env: {}, home: tmpDir(), folders: false });
  known.add('question');
  assert.equal(known.mask('the question is whether'), 'the [REDACTED] is whether');
  assert.equal(known.mask('two questions here'), 'two questions here');
});

test('an answer to ask_secret is masked the moment it is given', async () => {
  const dir = tmpDir();
  const { SecretStore } = await import('../../src/secrets.ts');
  const store = new SecretStore(dir);
  const known = new KnownValues({ secretsDir: dir, env: {}, home: tmpDir(), folders: false });
  await known.refresh();
  const value = `opaque!${rand(8)}`;
  assert.equal(known.mask(`it is ${value} ok`), `it is ${value} ok`);
  store.onWritten = (v) => known.add(v);
  store.write(value);
  assert.equal(known.mask(`it is ${value} ok`), 'it is [REDACTED] ok');
});

test('a folder looked at once is not looked at again, and lookSoon brings a look forward', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'old');
  const live = path.join(home, 'live');
  const first = rand();
  const second = rand();
  files(repo, { '.git/HEAD': 'x', '.env': `A_SECRET=${first}\n` });
  files(live, { '.git/HEAD': 'x', '.env': `A_SECRET=${first}\n` });
  let now = 1000;
  const known = new KnownValues({ env: {}, home, now: () => now });
  known.noteFolder(repo, true);
  known.noteFolder(live);
  await known.settled();
  assert.ok(!known.mask(first).includes(first));
  rewrite(path.join(repo, '.env'), `A_SECRET=${second}\n`);
  now += REFRESH_MS + 1;
  await known.refresh();
  assert.ok(known.mask(second).includes(second), 'once means once');
  rewrite(path.join(live, '.env'), `A_SECRET=${second}\n`);
  known.lookSoon(live);
  await known.settled();
  assert.ok(!known.mask(second).includes(second));
});

test('commands that read one variable are withheld too', () => {
  for (const c of [
    `node -p 'process.env["API_KEY"]'`,
    `node -e 'console.log(process.env.API_KEY)'`,
    `python3 -c "import os; print(os.environ['API_KEY'])"`,
    `python -c "import os; print(os.getenv('API_KEY'))"`,
    'aws --profile prod secretsmanager get-secret-value --secret-id x',
    'echo $OPENAI_API_KEY',
    'echo "${GITHUB_TOKEN}"',
    'printf "%s" "$DB_PASSWORD"',
  ]) {
    assert.ok(cmd(c), `should withhold: ${c}`);
  }
  for (const c of ['grep -rn process.env src', 'echo $HOME', 'echo "$PATH"', 'node -e "console.log(1)"', 'python3 -c "print(1)"', 'aws s3 ls']) {
    assert.equal(cmd(c), undefined, `should go up: ${c}`);
  }
});

test('settled waits for a folder that turned up during a look', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const a = path.join(home, 'a');
  const b = path.join(home, 'b');
  const value = rand();
  files(a, { '.git/HEAD': 'x', '.env': `A_SECRET=${rand()}\n` });
  files(b, { '.git/HEAD': 'x', '.env': `B_SECRET=${value}\n` });
  const known = new KnownValues({ env: {}, home });
  known.noteFolder(a);
  known.noteFolder(b);
  await known.settled();
  assert.ok(!known.mask(value).includes(value));
});

test("a folder counts as read only once its look has answered: not while a new one is being looked at, nor one marked again meanwhile; a routine look doesn't unread it", async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'new');
  const value = rand();
  files(repo, { '.git/HEAD': 'x', '.env': `A_SECRET=${value}\n` });
  let now = 1000;
  const known = new KnownValues({ env: {}, home, now: () => now });
  // Each look held until it's let go.
  const inner = known as unknown as { lookInFolder(dir: string): Promise<void> };
  const real = inner.lookInFolder.bind(known);
  const gates: (() => void)[] = [];
  inner.lookInFolder = async (dir) => {
    await new Promise<void>((r) => gates.push(r));
    await real(dir);
  };
  const looks = async (n: number) => {
    while (gates.length < n) await new Promise((r) => setImmediate(r));
  };
  known.noteFolder(repo);
  await looks(1);
  assert.equal(known.folderRead(repo), false, 'its look is under way');
  assert.ok(known.mask(value).includes(value), 'and its values are not in');
  // Marked again during that look: the first answer is not the second's.
  known.lookSoon(repo);
  gates[0]!();
  await looks(2);
  assert.equal(known.folderRead(repo), false, 'the look it was marked for is under way');
  gates[1]!();
  await known.settled();
  assert.equal(known.folderRead(repo), true);
  assert.ok(!known.mask(value).includes(value));
  // The usual look, an age later: read all through it (what's known stays).
  now += REFRESH_MS + 1;
  known.refreshIfDue();
  await looks(3);
  assert.equal(known.folderRead(repo), true);
  gates[2]!();
  await known.settled();
  assert.equal(known.folderRead(repo), true);
});

test('a folder looked at only once that did not answer is looked at again an hour later, not sooner; one that answered never is', async () => {
  const home = path.join(tmpDir(), 'home');
  const [slow, fine] = ['slow', 'fine'].map((n) => path.join(home, n));
  const value = rand();
  files(slow!, { '.git/HEAD': 'x', '.env': `A_SECRET=${value}\n` });
  files(fine!, { '.git/HEAD': 'x' });
  let now = 1000;
  const known = new KnownValues({ env: {}, home, now: () => now, folderMs: 200 });
  const inner = known as unknown as { lookInFolder(dir: string): Promise<void> };
  const real = inner.lookInFolder.bind(known);
  let stuck = true;
  const looked: string[] = [];
  inner.lookInFolder = (dir) => {
    looked.push(path.basename(dir));
    return stuck && dir === slow ? new Promise(() => undefined) : real(dir);
  };
  known.noteFolder(slow, true);
  known.noteFolder(fine, true);
  await known.settled();
  assert.deepEqual([known.folderRead(slow!), known.folderRead(fine!)], [false, true]);
  stuck = false;
  for (const at of [REFRESH_MS + 1, 60 * 60_000 - 1]) {
    now = 1000 + at;
    known.refreshIfDue();
    await known.settled();
  }
  assert.deepEqual(looked, ['slow', 'fine']);
  now += REFRESH_MS + 1;
  known.refreshIfDue();
  await known.settled();
  assert.deepEqual(looked, ['slow', 'fine', 'slow']);
  assert.equal(known.folderRead(slow!), true);
  assert.ok(!known.mask(value).includes(value));
});

test('more folders than any limit are all looked at', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const known = new KnownValues({ env: {}, home });
  const value = rand();
  files(path.join(home, 'first'), { '.git/HEAD': 'x', '.env': `A_SECRET=${value}\n` });
  known.noteFolder(path.join(home, 'first'), true);
  for (let i = 0; i < 600; i++) known.noteFolder(path.join(home, `none-${i}`), true);
  await known.settled();
  assert.ok(!known.mask(value).includes(value));
});

test('a cut-off value: as JSON writes it, and a very long one', async () => {
  const quoted = `opaq"ue${rand(16)}`;
  const long = rand(600);
  const known = await knownWith(`A_SECRET='${quoted}'\nB_SECRET=${long}\n`);
  const escaped = JSON.stringify(quoted).slice(1, -1);
  assert.equal(known.mask(`x ${escaped.slice(0, -2)}`), 'x [REDACTED]');
  assert.equal(known.mask(`x ${long.slice(0, -1)}`), 'x [REDACTED]');
});

test('whitespace closed up in a preview still masks a known passphrase', async () => {
  const known = new KnownValues({ env: {}, home: tmpDir(), folders: false });
  known.add('alpha12  beta34gamma56');
  assert.equal(known.mask('said alpha12 beta34gamma56 ok'), 'said [REDACTED] ok');
});

test('masking cut-offs costs about the same however many values there are', () => {
  const known = new KnownValues({ env: {}, home: tmpDir(), folders: false });
  for (let i = 0; i < 5000; i++) known.add(rand(24));
  const text = 'ordinary words in a row '.repeat(14);
  known.mask(text); // compiles
  const started = performance.now();
  for (let i = 0; i < 200; i++) known.mask(text);
  assert.ok(performance.now() - started < 10_000);
});

test('a very long command is still judged by its start', () => {
  assert.ok(cmd(`cat .env; ${'x '.repeat(100_000)}`));
  const started = performance.now();
  cmd('security '.repeat(200_000));
  assert.ok(performance.now() - started < 10_000);
});

test('settled says when it ran out of time, and a stuck folder is given up on', async () => {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'app');
  files(repo, { '.git/HEAD': 'x' });
  const known = new KnownValues({ env: {}, home });
  assert.equal(await known.settled(), true, 'nothing to wait for');
  known.noteFolder(repo);
  assert.equal(await known.settled(0), false);
  assert.equal(await known.settled(), true);
  assert.equal(known.unread, 0);
});

test('a known passphrase cut off in a preview, with its whitespace closed up', () => {
  const known = new KnownValues({ env: {}, home: tmpDir(), folders: false });
  known.add('alpha12  beta34gamma56');
  assert.equal(known.mask('said alpha12 beta34gamma…'), 'said [REDACTED]…');
});

// Codex's reviews of the Daybreak 115 fix (13 Nov 2026): a value cut off at
// the end is looked for in the text as it came as well as once whole values
// are out, and both are masked, so overlapping values never mask less.
test('known values: overlapping whole and cut-off values are all masked', () => {
  const s = new Scrubber({ env: {}, folders: false });
  const leaks = (out: string, v: string) => {
    for (let i = 0; i + 8 <= v.length; i++) if (out.includes(v.slice(i, i + 8))) return true;
    return false;
  };
  // A short value that starts a longer one, the longer cut off at the end.
  const long = 'kP3vN8qR2xL7mT4wZ9bH6cJ1fD5gS0aYkP3vN8qR2xL7mT4wZ9bH6cJ1fD5gS0aY';
  s.known.add(long);
  s.known.add(long.slice(0, 20));
  let out = s.known.mask(`job ${long.slice(0, 59)}…`);
  assert.ok(!leaks(out, long), out);
  // A whole key whose end repeats its start.
  const rep = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
  s.known.add(rep);
  out = s.known.mask(`x ${rep}`);
  assert.equal(out, 'x [REDACTED]');
  // A value with a space, matched across a tab, whose end starts another.
  s.known.add('ABCDEFGHIJKLMNOP qrstuvwxyz012345');
  s.known.add('qrstuvwxyz012345EXTRA');
  assert.equal(s.known.mask('ABCDEFGHIJKLMNOP\tqrstuvwxyz012345'), '[REDACTED]');
  // A whole value followed by the cut-off start of another that overlaps it.
  s.known.add('ABCDEFGHIJKLMNOPqrstuvwxyz012345');
  s.known.add('qrstuvwxyz012345MORE_SECRET');
  out = s.known.mask('ABCDEFGHIJKLMNOPqrstuvwxyz012345MORE');
  assert.ok(!out.includes('ABCDEFGH') && !out.includes('MORE'), out);
  // Plain text and lone whole values come out as before.
  assert.equal(s.known.mask(`a ${rep} b ${long} c`), 'a [REDACTED] b [REDACTED] c');
  assert.equal(s.known.mask('nothing here'), 'nothing here');
});

// S1d: values the engine won't compile into one pattern.
const S1D_VALUES = [
  'Zx9Qw3Er7Ty1Ui5Op2',
  'Op2Lk8Jh4Gf6Ds0Aa',
  'w3Er7Ty1Ui5Op2',
  'k3Y9pQ2m',
  'ab12-cd34-ef56-gh78-ij90-kl12',
  '-cd34-ef56-gh78-',
  'alpha beta\tgamma  12345',
  'pa"ss\nword-9876543210',
  'LINE1abcdefghijklmnop\nLINE2qrstuvwxyz012345',
  'kl12kl12kl12kl12kl12',
  // Two-byte: letters past Latin-1, an emoji's two halves, and a short whole word with letters past ASCII beside it.
  'ЖЯЖЯ-секрет-98765',
  'emoji😀key-12345678',
  'é9pQ2mk3Y',
  // Unicode whitespace inside (U+180E isn't whitespace), and every regex metacharacter.
  'nb\u00A0sp\u2028ls\u2029ps\uFEFFfe\u3000id-1234',
  'mvs\u180Enot-a-space-9876',
  'meta.*+?^${}()|[]\\/-chars',
];
// The forms the pattern has of a value: itself, as in JSON, its whitespace closed up.
const formsOf = (v: string) => new Set([v, JSON.stringify(v).slice(1, -1), v.replace(/\s+/g, ' ')]);

function seeded(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

function s1dTexts(values: string[], n: number, seed: number): string[] {
  const r = seeded(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const forms = values.flatMap((v) => [...formsOf(v)]);
  const bits = [' ', '\t', '\n  ', '-', '"', 'x', '9', 'word ', '\\n', 'Z', '—', '“', 'é', 'Ж', '😀', 'ék3Y9pQ2m', 'k3Y9pQ2mé', '_', '_k3Y9pQ2m', 'k3Y9pQ2m_', '\u00A0', '\u2028', '\u2029', '\uFEFF', '\u3000', '\u180E', '\uD83D', '\uDE00', '\uD83Dk3Y9pQ2m', 'k3Y9pQ2m\uDE00'];
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    let t = '';
    const k = 1 + Math.floor(r() * 7);
    for (let j = 0; j < k; j++) {
      const f = pick(forms);
      const c = r();
      // Whole, its start, its end, a piece of it, or something else.
      t += c < 0.4 ? f : c < 0.55 ? f.slice(0, 1 + Math.floor(r() * f.length)) : c < 0.7 ? f.slice(Math.floor(r() * f.length)) : c < 0.8 ? f.slice(Math.floor(r() * 4), f.length - Math.floor(r() * 4)) : pick(bits);
      if (r() < 0.5) t += pick(bits);
    }
    out.push(t);
  }
  return out;
}

test('S1d: a value looked for as text (the engine refusing it) masks exactly as the pattern does: mask, maskSpans, maskBetween either side, cut off at the end, as a whole word, in JSON, its whitespace any', () => {
  const plain = new KnownValues({ env: {}, folders: false });
  for (const v of S1D_VALUES) plain.add(v);
  // Each value alone, every value, and every other one through the fallback.
  const sets: string[][] = [...S1D_VALUES.map((v) => [v]), S1D_VALUES, S1D_VALUES.filter((_, i) => i % 2)];
  const texts = s1dTexts(S1D_VALUES, 400, 7);
  let compared = 0;
  for (const set of sets) {
    const forced = new Set(set.flatMap((v) => [...formsOf(v)]));
    const alone = new Set<string>();
    const known = new KnownValues({
      env: {},
      folders: false,
      refuse: (vs) => {
        if (vs.length === 1 && forced.has(vs[0]!)) alone.add(vs[0]!);
        return vs.some((v) => forced.has(v));
      },
    });
    for (const v of S1D_VALUES) known.add(v);
    known.mask('');
    for (const v of set) assert.ok(alone.has(v), 'looked for as text');
    for (const [i, t] of texts.entries()) {
      assert.equal(known.mask(t), plain.mask(t), `${set.length} ${i}`);
      assert.deepEqual(known.maskSpans(t), plain.maskSpans(t));
      for (const [a, b] of [[0, t.length], [1, t.length - 1], [Math.floor(t.length / 3), Math.floor((2 * t.length) / 3)], [Math.floor(t.length / 2), t.length]]) {
        if (a > b) continue;
        const [pre, mid, post] = [t.slice(0, a), t.slice(a, b), t.slice(b)];
        assert.deepEqual(known.maskSpans(mid, pre, post), plain.maskSpans(mid, pre, post), `${set.length} ${i} ${a}:${b}`);
        assert.equal(known.maskBetween(mid, pre, ''), plain.maskBetween(mid, pre, ''));
        compared++;
      }
    }
  }
  assert.ok(compared > 4000, String(compared));
  // The corpus does reach what it's for: something masked, and something left.
  assert.ok(texts.some((t) => plain.mask(t) !== t) && texts.some((t) => plain.mask(t) === t));
});

test('S1d: values with whitespace at either end (as adopt takes them), adjacent, one inside another: the same looked for as text', () => {
  // 'abcabc abc-' found again where its first part starts inside the place it first failed.
  const values = ['  lead space value 1234', 'trail value 5678 \t', 'AAAABBBBCCCCDDDD', 'BBBBCCCC1', 'DDDDEEEEFFFF0000', 'abcabc abc-'];
  const plain = new KnownValues({ env: {}, folders: false });
  plain.adopt(values);
  const known = new KnownValues({ env: {}, folders: false, refuse: (vs) => vs.length > 1 || !vs[0]!.startsWith('BBBB') });
  known.adopt(values);
  const texts = [...s1dTexts(values, 300, 11), 'AAAABBBBCCCCDDDDEEEEFFFF0000', '\n\n  lead space value 1234', 'x trail value 5678 \t\n y', 'BBBBCCCC1 BBBBCCCC12 xBBBBCCCC1', 'abcabcabc abc-', 'xBBBBCCCC1BBBBCCCC1 BBBBCCCC1'];
  assert.equal(known.mask('abcabcabc abc-'), 'abc[REDACTED]');
  for (const t of texts) {
    assert.equal(known.mask(t), plain.mask(t), JSON.stringify(t));
    assert.deepEqual(known.maskSpans(t.slice(2), t.slice(0, 2), ''), plain.maskSpans(t.slice(2), t.slice(0, 2), ''));
  }
});

// Refused by every V8 tried for one-byte text; the others only by some, or
// only for two-byte text (V8 compiles a pattern apart for each), so their
// refusal isn't asserted: the claim is that they're masked either way.
for (const [name, bad, always] of [
  ["'a' x 40,000", 'a'.repeat(40_000), true],
  ["'AB' x 16,384", 'AB'.repeat(16_384), true],
  ["'a' x 16,383, 'b', 'c' x 16,383", `${'a'.repeat(16_383)}b${'c'.repeat(16_383)}`, false],
  ["'Ж' x 40,000", 'Ж'.repeat(40_000), false],
  ["'ЖЯ' x 16,384", 'ЖЯ'.repeat(16_384), false],
  ["'😀' x 20,000", '😀'.repeat(20_000), false],
] as const) {
  test(`S1d: a value the engine won't compile (${name}) is masked, and so is every other, wherever they are, in one-byte and two-byte text`, () => {
    // As it is on main: the engine's error, which quotes every value.
    if (always) assert.throws(() => new RegExp(bad, 'g').exec(''), /too large/);
    // Where this engine refuses it for either kind of text, the probe finds it
    // before any text of that kind is masked (ASCII only here).
    const refused = ['', '\u0100'].some((t) => {
      try {
        new RegExp(bad, 'g').exec(t);
        return false;
      } catch {
        return true;
      }
    });
    if (refused) {
      const k = new KnownValues({ env: {}, folders: false });
      k.add(bad);
      k.add('Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5');
      k.mask('ascii only');
      assert.equal(k.split?.literals, 1);
    }
    const ords = [rand(), rand(), 'k3Y9pQ2m', 'alpha beta gamma 99887766'];
    const s = new Scrubber({ env: {}, folders: false });
    for (const v of [...ords, bad]) s.known.add(v);
    const text = `a ${ords[0]} b ${bad} c ${ords[2]} d ${ords[3]!.replace(/ /g, '\n')} e ${JSON.stringify({ k: ords[1] })}`;
    const out = s.known.mask(text);
    assert.equal(out, 'a [REDACTED] b [REDACTED] c [REDACTED] d [REDACTED] e {"k":"[REDACTED]"}');
    assert.equal(s.text(text), out);
    // Two-byte text (an em dash in it), and one-byte text sliced from a two-byte one.
    assert.equal(s.known.mask(`— ${text} —`), `— ${out} —`);
    const parent = `—${text}`;
    assert.equal(s.known.mask(parent.slice(1)), out);
    assert.equal(s.text(`“${ords[0]}” and ${bad}…`), '“[REDACTED]” and [REDACTED]…');
    assert.equal(s.status().failed, 0);
    // Across a piece's edges, and cut off at the end of a text.
    assert.equal(s.known.maskBetween(bad.slice(100, 200), bad.slice(0, 100), bad.slice(200)), '[REDACTED]');
    assert.equal(s.known.mask(`job ${bad.slice(0, 5000)}`), 'job [REDACTED]');
  });
}

test('S1d: a value looked for as text that starts with whitespace, against a long run of it, takes time in proportion to the text; one long value against a near match too', () => {
  const v = ` ${'a'.repeat(40_000)}`;
  const plain = new KnownValues({ env: {}, folders: false });
  plain.adopt([v, 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5']);
  const known = new KnownValues({ env: {}, folders: false, refuse: (vs) => vs.includes(v) });
  known.adopt([v, 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5']);
  const text = `${' '.repeat(50_000)}x`;
  const started = performance.now();
  assert.equal(known.mask(text), text);
  // Quadratic took minutes (50,000 starts, each the whole run); this is milliseconds.
  assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
  // What the one pattern would make of them (\s+ takes the whole run; a
  // value cut off at the text's end), not only the same as another
  // instance's, which this engine may also have put on the text search.
  assert.equal(known.mask(`${' '.repeat(300)}${'a'.repeat(40_000)} b`), '[REDACTED] b');
  assert.equal(known.mask(`x  ${'a'.repeat(40_000)}`), 'x[REDACTED]');
  assert.equal(known.mask(`  ${'a'.repeat(39_999)}`), ' [REDACTED]');
  for (const t of [`${' '.repeat(300)}${'a'.repeat(40_000)} b`, `x  ${'a'.repeat(40_000)}`, `  ${'a'.repeat(39_999)}`]) assert.equal(known.mask(t), plain.mask(t));
});

test('S1d follow-up: a value refused for two-byte text only (as V8 refuses some) is found by the probe before any two-byte text, whatever this engine refuses', () => {
  const V = 'ЖЯЖЯ-секрет-98765';
  const plain = new KnownValues({ env: {}, folders: false });
  const known = new KnownValues({ env: {}, folders: false, refuseOn: (vs, t) => vs.includes(V) && /[^\x00-\xff]/.test(t) });
  for (const k of [plain, known]) k.adopt([V, 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5', 'k3Y9pQ2m']);
  assert.equal(known.mask('ascii only'), 'ascii only');
  assert.equal(known.split?.literals, 1, 'split at the probe, before any two-byte text');
  for (const t of [`— ${V} and Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5 —`, `“k3Y9pQ2m” ${V}`, `${V}…`]) assert.equal(known.mask(t), plain.mask(t));
  assert.equal(plain.split, undefined);
});

for (const where of ['as it matches', 'at its probe'] as const) {
  test(`S1d follow-up: anything but the engine's refusal thrown ${where} (a stack run out) fails that call alone: nothing split, the next call one pattern again`, () => {
    let boom = true;
    const said: unknown[] = [];
    const known = new KnownValues({
      env: {},
      folders: false,
      refuseOn: (_vs, t) => (boom && (where === 'at its probe' ? t === '' : t.includes('deep')) ? new RangeError('Maximum call stack size exceeded') : false),
      onSplit: (split) => said.push(split),
    });
    known.adopt(['Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5', 'k3Y9pQ2m']);
    assert.throws(() => known.mask('deep Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5'), (e: Error) => e instanceof SecretCheckError);
    assert.equal(known.split, undefined, 'not split for it');
    boom = false;
    assert.equal(known.mask('deep Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5 k3Y9pQ2m'), 'deep [REDACTED] [REDACTED]');
    assert.equal(known.split, undefined);
    assert.deepEqual(said, []);
  });
}

test('S1d follow-up: a split is said once for each change: not for each halving in one call, nor again for a matcher made anew with the same split; back in one pattern and split again, said again', () => {
  const V = 'Zx9Qw3Er7Ty1Ui5Op2SECRET';
  const values = [V, ...S1D_VALUES.slice(0, 15)];
  const said: unknown[] = [];
  // Refused at every exec of any pattern with V in it: four halvings in one call.
  const known = new KnownValues({ env: {}, folders: false, refuseLater: (vs) => (vs.includes(V) ? 1 : undefined), onSplit: (split) => said.push(split) });
  known.adopt(values);
  assert.equal(known.mask(`a ${V} b`), 'a [REDACTED] b');
  const split = known.split!;
  assert.equal(split.literals, 1);
  assert.deepEqual(said, [split], 'once for the call, as it ended');
  // The values read again, the same (an unrelated .env written): a matcher made anew, split the same.
  known.adopt(values);
  known.mask(`a ${V} b`);
  assert.deepEqual(known.split, split);
  assert.deepEqual(said, [split]);
  known.adopt(values.slice(1));
  known.mask('a b');
  assert.equal(known.split, undefined);
  known.adopt(values);
  known.mask(`a ${V} b`);
  assert.deepEqual(said, [split, split]);
});

test("S1d follow-up: the Scrubber's line, when the pattern is split but nothing is looked for as text, doesn't say anything is", () => {
  assert.doesNotMatch(splitLine({ groups: 2, literals: 0 }), /as text/);
  assert.match(splitLine({ groups: 2, literals: 0 }), /several patterns/);
  assert.match(splitLine({ groups: 1, literals: 1 }), /looked for as text/);
});

test("S1d: a pattern the engine refuses only as it matches (its probe passed) is split there and then: the call tried again, masked as the one pattern masks, and so from then on", () => {
  const plain = new KnownValues({ env: {}, folders: false });
  for (const v of S1D_VALUES) plain.add(v);
  let all = 0;
  let refusedAt = 0;
  const said: unknown[] = [];
  const known = new KnownValues({
    env: {},
    folders: false,
    // The whole pattern refused at its third exec, as V8 refuses one at its first two-byte text.
    refuseLater: (vs) => {
      all = Math.max(all, vs.length);
      return vs.length === all ? 3 : undefined;
    },
    onSplit: (split) => said.push(split),
  });
  for (const v of S1D_VALUES) known.add(v);
  const texts = s1dTexts(S1D_VALUES, 200, 13);
  for (const [i, t] of texts.entries()) {
    if (!refusedAt && known.split) refusedAt = i;
    assert.equal(known.mask(t), plain.mask(t), `${i}`);
    assert.deepEqual(known.maskSpans(t.slice(3), t.slice(0, 3), ''), plain.maskSpans(t.slice(3), t.slice(0, 3), ''));
  }
  // Split once, into its halves, and said once.
  assert.deepEqual(known.split, { groups: 2, literals: 0 });
  assert.deepEqual(said, [{ groups: 2, literals: 0 }]);
  assert.ok(refusedAt > 0 && refusedAt <= 3, String(refusedAt));
});

test('S1d: a refusal at every exec of any pattern with one value in it, down to that value alone: it looked for as text, the call still masked', () => {
  const V = 'Zx9Qw3Er7Ty1Ui5Op2SECRET';
  const s = new Scrubber({ env: {}, folders: false });
  (s as unknown as { known: KnownValues }).known = new KnownValues({ env: {}, folders: false, refuseLater: (vs) => (vs.includes(V) ? 1 : undefined) });
  for (const v of [V, 'Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5', 'k3Y9pQ2m']) s.known.add(v);
  assert.equal(s.text(`a ${V} b Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5 c k3Y9pQ2m d`), 'a [REDACTED] b [REDACTED] c [REDACTED] d');
  assert.equal(s.status().failed, 0);
  assert.equal(s.status().valuesAsText, 1);
});

test('S1d: a Scrubber says in its status, and once in its log, how many known values are looked for as text, never one', () => {
  const lines: string[] = [];
  const log = { info: (m: string, e?: Record<string, unknown>) => lines.push(`${m} ${JSON.stringify(e)}`), warn() {}, error() {}, debug() {} };
  const s = new Scrubber({ env: {}, folders: false, log });
  const bad = 'AB'.repeat(16_384);
  s.known.add(bad);
  s.known.add('Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5');
  assert.equal(s.status().valuesAsText, undefined, 'nothing compiled yet');
  s.text('one Kq7Zm2Xw9Rt4Lp8Nv3Bc6Hj5');
  s.text('two');
  assert.equal(s.status().valuesAsText, 1);
  assert.ok((s.status().valuePatterns ?? 0) >= 1);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(!lines[0]!.includes('ABAB') && !lines[0]!.includes('Kq7Z'), lines[0]);
});

test('S1d: nothing KnownValues throws holds a value: the engine\'s error (which quotes the pattern) becomes its own words', () => {
  const value = 'Zx9Qw3Er7Ty1Ui5Op2SECRET';
  const known = new KnownValues({
    env: {},
    folders: false,
    refuse: (vs) => {
      throw new SyntaxError(`Invalid regular expression: /${vs.join('|')}/: Regular expression too large`);
    },
  });
  known.add(value);
  for (const call of [() => known.mask('x'), () => known.maskSpans('x'), () => known.maskBetween('x', 'a', 'b'), () => known.maskSpans('x', 'Zx9Qw3Er7Ty1', '')]) {
    let thrown: unknown;
    try {
      call();
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown instanceof SecretCheckError);
    assert.equal((thrown as SecretCheckError).code, 'ESECRETCHECK');
    assert.ok(!`${(thrown as Error).message} ${(thrown as Error).stack} ${String(thrown)}`.includes('Zx9Q'));
    assert.equal(maskFailWords(thrown), 'the secret check failed');
  }
  // A Scrubber holds the text back, and says only the error's name.
  const s = new Scrubber({ env: {}, folders: false });
  (s as unknown as { known: KnownValues }).known = known;
  assert.equal(s.doc('some text long enough to look at'), HELD_BACK);
  assert.equal(s.status().lastFailure, 'SecretCheckError');
});

test("S1d: a masking failure's words: its own if a SecretCheckError, a code, a message only the runner wrote, else only its kind", () => {
  const v = 'Zx9Qw3Er7Ty1Ui5Op2SECRET';
  assert.equal(maskFailWords(new SecretCheckError()), 'the secret check failed');
  assert.equal(maskFailWords(new SyntaxError(`Invalid regular expression: /${v}/: Regular expression too large`)), 'SyntaxError');
  assert.equal(maskFailWords(new RangeError(v)), 'RangeError');
  assert.equal(maskFailWords(Object.assign(new Error(v), { code: 'Z_DATA_ERROR' })), 'Z_DATA_ERROR');
  assert.equal(maskFailWords(Object.assign(new Error(v), { code: 'ERR_SQLITE_ERROR', errstr: 'database is locked' })), 'ERR_SQLITE_ERROR: database is locked');
  // Only KnownValues' own error says its words: another with its code says the code.
  assert.equal(maskFailWords(Object.assign(new Error(v), { code: 'ESECRETCHECK' })), 'ESECRETCHECK');
  assert.equal(maskFailWords(new Error('a block of 9 bytes, over 8')), 'a block of 9 bytes, over 8');
  assert.equal(maskFailWords(v), 'unknown');
});

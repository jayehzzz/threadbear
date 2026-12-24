// The real `tb archive limits` against a stand-in runner: what it asks for and prints
// (what the lines say is archive-schedule.test.ts's, "S8").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { makeHarness } from '../helpers/fakes.ts';
import { readToken } from '../../src/config.ts';
import { RpcServer } from '../../src/rpc.ts';
import { nullLogger } from '../../src/log.ts';
import type { ArchiveLimits } from '../../src/archive-limits.ts';
import type { IndexStatus } from '../../src/archive-progress.ts';

test('S8: tb archive limits prints the limit, what the index is short of and a failing text upload, with nothing a terminal would act on', { timeout: 60_000 }, async (t) => {
  const h = makeHarness();
  const none = { n: 0, names: [] };
  const limits: ArchiveLimits = { text: 10 * 1024 ** 3, isDefault: false, textTotal: 1024 ** 3, indexTotal: 1024 ** 3, min: 1024 ** 2, max: 100 * 1024 ** 3 };
  const index: IndexStatus = { leftOut: { held: { n: 1, names: ['Odd \u001b[31mone'] }, part: none, again: none, refused: none, unread: none, stuck: none, noNum: 0 }, sent: { since: Date.now(), puts: 0, bytes: 0 }, text: { state: 'error', error: 'fetch failed', sent: 0, bytes: 0, behind: 2 } };
  const asked: unknown[] = [];
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token: readToken(h.home), runner: h.runner, log: nullLogger, methods: { 'archive.limits': (p) => (asked.push(p), { limits, index }) } });
  t.after(() => server.close());
  const { port } = await server.listen();
  const tb = (...args: string[]) => new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ['src/cli.ts', 'archive', 'limits', ...args], { cwd: path.join(import.meta.dirname, '..', '..'), env: { ...process.env, THREADBEAR_HOME: h.home, THREADBEAR_PORT: String(port), THREADBEAR_THREAD_KEY: '', THREADBEAR_THREAD_ID: '' } }, (e, stdout, stderr) => (e ? reject(new Error(`${e.message}\n${stdout}${stderr}`)) : resolve(stdout))),
  );
  const out = await tb();
  const set = await tb('10G');
  assert.deepEqual(asked, [{}, { text: 10 * 1024 ** 3 }]);
  assert.match(set, /drops never wait\n.*\n {2}search index in Convex: checked against the new limit within a minute\n$/, 'nothing worked out under the old one');
  assert.match(out, /^archive storage limit: 10 GiB\nin use: 2 GiB \(20%\): 1 GiB of text, 1 GiB of search index\n/);
  assert.match(out, /\n {2}search index in Convex: Convex hasn't been asked/);
  assert.match(out, /\n {4}text upload, which it's built from: failing, will try again \(fetch failed\); 2 threads with text not uploaded yet\n/);
  assert.match(out, /left out until their folder can be read: 1 thread: "Odd .*one"/);
  assert.ok(!out.includes('\u001b'));
});

// A connector host refuses its own computer's addresses like any private
// one, unless the owner marks an upstream local in upstreams.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { tmpDir } from '../helpers/fakes.ts';
import { loadConfig } from '../../src/connector-engine/src/config.ts';
import { makeLayout } from '../../src/connector-engine/src/layout.ts';
import { createGuardedFetch } from '../../src/connector-engine/src/ssrf.ts';
import { UpstreamConnection } from '../../src/connector-engine/src/upstreams.ts';

function upstreams(entry: Record<string, unknown>) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'upstreams.json'), JSON.stringify([{ id: 'notes', title: 'Notes', prefix: 'notes', type: 'http', auth: { type: 'bearer' }, ...entry }]));
  return loadConfig(makeLayout({ root })).upstreams;
}

test('an upstream on this computer has to be marked local, and local means this computer only', () => {
  const [marked] = upstreams({ url: 'http://127.0.0.1:9440/mcp', local: true });
  assert.equal(marked?.type === 'http' && marked.local, true);
  assert.doesNotThrow(() => upstreams({ url: 'http://[::1]:9440/mcp', local: true, auth: { type: 'none' } }));
  assert.throws(() => upstreams({ url: 'http://127.0.0.1:9440/mcp' }), /must use https/);
  assert.throws(() => upstreams({ url: 'http://127.0.0.1:9440/mcp', local: false }), /not valid/);
  // A name is whatever the resolver says it is, localhost included.
  for (const elsewhere of ['http://localhost:9440/mcp', 'https://notes.example.com/mcp', 'http://192.168.1.20:9440/mcp', 'http://100.101.102.103:9440/mcp', 'http://127.0.0.1.example.com/mcp', 'http://mac.tail1234.ts.net/mcp'])
    assert.throws(() => upstreams({ url: elsewhere, local: true }), /must be on this computer/, elsewhere);
  assert.throws(() => upstreams({ url: 'http://127.0.0.1:9440/mcp', local: true, auth: { type: 'oauth' } }), /not oauth/);
});

test("only the marked upstream reaches this computer's address; the token goes with it", async (t) => {
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(req.headers.authorization ?? '');
    const { id, method } = JSON.parse(body || '{}') as { id?: number; method?: string };
    if (id === undefined) return void res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'example', version: '1' } }
      : { tools: [{ name: 'context_search', inputSchema: { type: 'object' } }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const root = tmpDir();
  const layout = makeLayout({ root });
  fs.mkdirSync(layout.upstreamTokensDir, { recursive: true });
  fs.writeFileSync(path.join(layout.upstreamTokensDir, 'notes'), 'example-token\n', { mode: 0o600 });
  // As the host makes them: the everyday guard, and one per local upstream.
  const deps = { layout, publicUrl: 'https://host.example.com', fetch: createGuardedFetch(), localFetch: (origin: string) => createGuardedFetch({ only: origin }) };
  const base = { type: 'http' as const, id: 'notes', url, prefix: 'notes', title: 'Notes', tags: [], enabled: true, auth: { type: 'bearer' as const } };

  const unmarked = new UpstreamConnection(base, deps);
  t.after(() => unmarked.stop());
  await unmarked.connect();
  assert.equal(unmarked.tools.length, 0);
  assert.match(unmarked.lastError ?? '', /Refusing/);
  assert.deepEqual(seen, [], 'nothing was sent');

  const marked = new UpstreamConnection({ ...base, local: true }, deps);
  t.after(() => marked.stop());
  await marked.connect();
  assert.deepEqual(marked.tools.map((tool) => tool.name), ['notes__context_search']);
  assert.ok(seen.length > 0 && seen.every((header) => header === 'Bearer example-token'));
});

test("a local upstream's requests stay on its own address: no other port, name or scheme, by URL or by redirect", async (t) => {
  const reached: string[] = [];
  const other = http.createServer((req, res) => { reached.push(`other ${req.headers.authorization ?? ''}`); res.end('{}'); });
  let redirectTo = '';
  const own = http.createServer((req, res) => {
    reached.push(`own ${req.url}`);
    if (req.url === '/hop') return void res.writeHead(307, { location: redirectTo }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  t.after(() => { for (const server of [own, other]) { server.closeAllConnections(); server.close(); } });
  for (const server of [own, other]) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server: http.Server) => { const a = server.address(); assert.ok(a && typeof a !== 'string'); return a.port; };
  const origin = `http://127.0.0.1:${port(own)}`;
  const local = createGuardedFetch({ only: origin });
  const headers = { authorization: 'Bearer example-token' };

  assert.deepEqual(await (await local(`${origin}/mcp`, { headers })).json(), { ok: true });
  for (const elsewhere of [`http://127.0.0.1:${port(other)}/mcp`, `http://localhost:${port(own)}/mcp`, `https://127.0.0.1:${port(own)}/mcp`, `http://127.0.0.2:${port(own)}/mcp`, 'https://example.com/mcp', `http://user:pw@127.0.0.1:${port(own)}/mcp`])
    await assert.rejects(local(elsewhere, { headers }), /Refusing/, elsewhere);
  for (const hop of [`http://127.0.0.1:${port(other)}/mcp`, `http://localhost:${port(other)}/mcp`, `https://127.0.0.1:${port(own)}/mcp`, 'https://example.com/mcp']) {
    redirectTo = hop;
    await assert.rejects(local(`${origin}/hop`, { headers }), /Refusing/, `redirect to ${hop}`);
  }
  redirectTo = '/mcp';
  assert.deepEqual(await (await local(`${origin}/hop`, { headers })).json(), { ok: true }, 'a redirect to itself is fine');
  assert.equal(reached.some((line) => line.startsWith('other')), false, 'the other listener never heard from it');
  // And the everyday guard is as it was.
  await assert.rejects(createGuardedFetch()(`${origin}/mcp`), /Refusing/);
});

test('a connection stopped while it is still saying hello sends nothing more when the answer comes', async (t) => {
  const heard: string[] = [];
  let answer: (() => void) | undefined;
  const asked = new Promise<void>((resolve) => {
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body || '{}') as { id?: number; method?: string };
      heard.push(method ?? req.method ?? '');
      if (method !== 'initialize') return void res.writeHead(202).end();
      answer = () => {
        const result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'example', version: '1' } };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      };
      resolve();
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const connection = new UpstreamConnection(
        { type: 'http', id: 'notes', url: `${origin}/mcp`, prefix: 'notes', title: 'Notes', tags: [], enabled: true, auth: { type: 'none' }, local: true },
        { layout: makeLayout({ root: tmpDir() }), publicUrl: 'https://host.example.com', fetch: createGuardedFetch(), localFetch: (o: string) => createGuardedFetch({ only: o }) },
      );
      started = { connection, done: connection.connect() };
    });
  });
  let started: { connection: InstanceType<typeof UpstreamConnection>; done: Promise<void> } | undefined;
  await asked;
  assert.ok(started && answer);
  // A reload: the old connection is stopped before its hello was answered.
  await started.connection.stop();
  answer();
  // connect() waits for its "initialized" note to be taken before it
  // settles, so one sent would have been heard by now.
  await started.done;
  assert.deepEqual(heard.filter((method) => method !== 'DELETE'), ['initialize']);
  assert.equal(started.connection.tools.length, 0);
});

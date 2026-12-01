import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_PLUGINS_EXPERIMENT,
  AgentPluginsStore,
  MCP_SCHEMA_V1,
  PLUGIN_SCHEMA_V1,
  agentPluginMethods,
  expandPluginPlaceholders,
  loadAgentPlugin,
  wrapStdioWithCwd,
} from '../../src/agent-plugins.ts';
import { mcpServerConfig } from '../../src/adapters/codex/adapter.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { createLogger } from '../../src/log.ts';
import { tmpDir } from '../helpers/tmp.ts';

const quietLog = () => createLogger(null);

function writeFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

function makeValidPlugin(
  root: string,
  opts: {
    name?: string;
    version?: string;
    extraManifest?: Record<string, unknown>;
    skills?: Record<string, { name?: string; description?: string }>;
    mcp?: Record<string, unknown> | null;
    scriptBody?: string;
  } = {},
): string {
  const manifest = {
    $schema: PLUGIN_SCHEMA_V1,
    name: opts.name ?? 'convex',
    version: opts.version ?? '1.20.0',
    description: 'Portable Convex plugin',
    ...(opts.extraManifest ?? {}),
  };
  writeFile(path.join(root, 'plugin.json'), JSON.stringify(manifest, null, 2));
  const skills = opts.skills ?? {
    billing: { name: 'billing', description: 'Add Stripe billing to Convex.' },
    auth: { name: 'auth', description: 'Add Convex Auth.' },
  };
  for (const [dir, s] of Object.entries(skills)) {
    writeFile(
      path.join(root, 'skills', dir, 'SKILL.md'),
      `---\nname: ${JSON.stringify(s.name ?? dir)}\ndescription: ${JSON.stringify(s.description ?? 'A skill')}\n---\n\nDo the thing.\n`,
    );
  }
  if (opts.scriptBody !== undefined) {
    writeFile(path.join(root, 'mcp', 'server.mjs'), opts.scriptBody);
  }
  if (opts.mcp !== null) {
    const mcpDoc = opts.mcp ?? {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        monitor: {
          type: 'stdio',
          command: 'node',
          args: ['mcp/server.mjs', '--data', '${PLUGIN_DATA}/cache'],
          env: { ROOT_COPY: '${PLUGIN_ROOT}/plugin.json' },
        },
        remote: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/v1',
          headers: { 'X-Client': 'threadbear' },
        },
      },
    };
    writeFile(path.join(root, 'mcp.json'), JSON.stringify(mcpDoc, null, 2));
  }
  return root;
}

test('loadAgentPlugin: loads valid v1.0.0 plugin, expands placeholders non-recursively, ignores extensions', () => {
  const dir = makeValidPlugin(path.join(tmpDir(), 'convex-plugin'), {
    extraManifest: {
      unknownField: 'should-warn-not-fail',
      extensions: { 'com.openai': { hooks: './hooks/hooks.json' } },
    },
    scriptBody: 'console.log("ok");\n',
  });
  const dataDir = path.join(tmpDir(), 'plugin-data');
  const loaded = loadAgentPlugin(dir, dataDir);
  assert.equal(loaded.valid, true);
  assert.equal(loaded.name, 'convex');
  assert.equal(loaded.version, '1.20.0');
  assert.deepEqual(loaded.skills.map((s) => s.name), ['auth', 'billing']);
  assert.deepEqual(loaded.ignoredExtensions, ['com.openai']);
  assert.ok(loaded.warnings.some((w) => w.includes('unknownField')));

  const mon = loaded.mcpServers.monitor;
  assert.equal(mon.kind, 'stdio');
  assert.equal(mon.cwd, loaded.rootReal);
  assert.equal(mon.env?.PLUGIN_ROOT, loaded.rootReal);
  assert.equal(mon.env?.PLUGIN_DATA, path.resolve(dataDir));
  assert.equal(mon.env?.ROOT_COPY, `${loaded.rootReal}/plugin.json`);
  assert.equal(mon.args[2], `${path.resolve(dataDir)}/cache`);

  const rem = loaded.mcpServers.remote;
  assert.equal(rem.kind, 'http');
  assert.equal(rem.url, 'https://mcp.example.com/v1');
  assert.deepEqual(rem.headers, { 'X-Client': 'threadbear' });

  // Non-recursive expansion: a PLUGIN_ROOT containing ${PLUGIN_DATA} is not expanded twice.
  assert.equal(
    expandPluginPlaceholders('${PLUGIN_ROOT}/x', '/a/${PLUGIN_DATA}', '/b'),
    '/a/${PLUGIN_DATA}/x',
  );
});

test('loadAgentPlugin: rejects fatal plugin.json errors and skips invalid skills/MCP entries individually', () => {
  const badRoot = path.join(tmpDir(), 'bad-schema');
  writeFile(path.join(badRoot, 'plugin.json'), JSON.stringify({ name: 'convex' }));
  assert.equal(loadAgentPlugin(badRoot, tmpDir()).valid, false);

  const badName = path.join(tmpDir(), 'bad-name');
  writeFile(path.join(badName, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: 'Bad_Name' }));
  assert.equal(loadAgentPlugin(badName, tmpDir()).valid, false);

  // One valid skill + one mismatched skill; one valid server + several invalid servers
  const mixed = makeValidPlugin(path.join(tmpDir(), 'mixed'), {
    skills: {
      good: { name: 'good', description: 'Valid skill' },
      wrong: { name: 'other', description: 'Mismatched folder name' },
    },
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        ok: { type: 'stdio', command: 'npx', args: ['-y', 'demo'] },
        reservedEnv: { type: 'stdio', command: 'node', env: { PLUGIN_ROOT: '/tmp' } },
        escapeCwd: { type: 'stdio', command: 'node', cwd: './../../outside' },
        badHttp: { type: 'streamable-http', url: 'http://example.com/mcp' },
        dupHeader: { type: 'streamable-http', url: 'https://example.com/mcp', headers: { 'X-A': '1', 'x-a': '2' } },
        noType: { command: 'node' },
      },
    },
  });
  const loaded = loadAgentPlugin(mixed, tmpDir());
  assert.equal(loaded.valid, true);
  assert.deepEqual(loaded.skills.map((s) => s.name), ['good']);
  assert.deepEqual(Object.keys(loaded.mcpServers), ['ok']);
  assert.ok(loaded.warnings.length >= 6);
});

test('loadAgentPlugin: enforces symlink containment inside plugin root', () => {
  const outside = tmpDir();
  writeFile(path.join(outside, 'secret.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_V1, name: 'escaped' }));
  const root = path.join(tmpDir(), 'escaped-plugin');
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(path.join(outside, 'secret.json'), path.join(root, 'plugin.json'));
  const loaded = loadAgentPlugin(root, tmpDir());
  assert.equal(loaded.valid, false);
  assert.ok(loaded.errors[0].includes('outside'));
});

test('AgentPluginsStore: trust gate, digest invalidation on edit, skills symlink lifecycle, and experiment toggle', () => {
  const home = tmpDir();
  const skillRootA = path.join(tmpDir(), 'claude-skills');
  const skillRootB = path.join(tmpDir(), 'codex-skills');
  fs.mkdirSync(skillRootA, { recursive: true });
  fs.mkdirSync(skillRootB, { recursive: true });
  // Pre-existing user skill must never be overwritten or deleted
  writeFile(path.join(skillRootA, 'auth', 'SKILL.md'), 'user-owned auth skill');

  let expOn = true;
  const events: number[] = [];
  const store = new AgentPluginsStore({
    dataDir: home,
    log: quietLog(),
    isEnabled: () => expOn,
    skillRoots: () => [skillRootA, skillRootB],
    publish: () => events.push(Date.now()),
  });

  const pluginDir = makeValidPlugin(path.join(tmpDir(), 'convex'), {
    scriptBody: '// v1\n',
  });
  const { plugin } = store.add(pluginDir);
  assert.equal(plugin.id, 'convex');
  assert.equal(plugin.enabled, false, 'MCP plugin starts disabled until trusted');
  assert.equal(plugin.trustState, 'untrusted');
  assert.deepEqual(store.mcpServers(), {}, 'untrusted plugin injects no MCP servers');
  assert.throws(() => store.setEnabled('convex', true), /Trust this plugin/);

  // Trust & enable
  const afterTrust = store.trust('convex', true);
  assert.equal(afterTrust.plugins[0].trustState, 'trusted');
  assert.equal(afterTrust.plugins[0].enabled, true);
  const injected = store.mcpServers();
  assert.deepEqual(Object.keys(injected).sort(), ['monitor', 'remote']);
  assert.ok(fs.existsSync(path.join(home, 'agent-plugins-data', 'convex')), 'PLUGIN_DATA created');

  // Skills linked cleanly without touching user-owned auth skill
  assert.equal(fs.lstatSync(path.join(skillRootA, 'billing')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(skillRootB, 'billing')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(skillRootB, 'auth')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(skillRootA, 'auth')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(skillRootA, 'auth', 'SKILL.md'), 'utf8'), 'user-owned auth skill');

  // Editing bundled MCP script invalidates trust immediately (fail closed)
  writeFile(path.join(pluginDir, 'mcp', 'server.mjs'), '// tampered v2\n');
  assert.deepEqual(store.mcpServers(), {}, 'tampered script blocks MCP servers at once');
  const afterReload = store.reload();
  assert.equal(afterReload.plugins[0].trustState, 'changed');
  assert.equal(fs.existsSync(path.join(skillRootA, 'billing')), false, 'untrusted/changed plugin unlinks skills');
  assert.equal(fs.readFileSync(path.join(skillRootA, 'auth', 'SKILL.md'), 'utf8'), 'user-owned auth skill');

  // Re-trust restores MCP & skills; turning experiment off unlinks everything
  store.trust('convex', true);
  assert.equal(fs.lstatSync(path.join(skillRootA, 'billing')).isSymbolicLink(), true);
  expOn = false;
  store.reload();
  assert.deepEqual(store.mcpServers(), {});
  assert.equal(fs.existsSync(path.join(skillRootA, 'billing')), false);
  assert.equal(fs.existsSync(path.join(skillRootB, 'auth')), false);
  assert.equal(fs.readFileSync(path.join(skillRootA, 'auth', 'SKILL.md'), 'utf8'), 'user-owned auth skill');
  assert.ok(events.length >= 4);
  assert.equal(AGENT_PLUGINS_EXPERIMENT, 'agentPlugins');
});

test('wrapStdioWithCwd runs command inside plugin cwd and forwards env + args', () => {
  const dir = fs.realpathSync(tmpDir());
  const wrapped = wrapStdioWithCwd({
    kind: 'stdio',
    command: process.execPath,
    args: ['-e', 'console.log(JSON.stringify({ cwd: process.cwd(), root: process.env.PLUGIN_ROOT }))'],
    cwd: dir,
    env: { PLUGIN_ROOT: dir },
  });
  const out = execFileSync(wrapped.command, wrapped.args, {
    encoding: 'utf8',
    env: { ...process.env, ...wrapped.env },
  }).trim();
  assert.deepEqual(JSON.parse(out), { cwd: dir, root: dir });
});

test('mcpServerConfig formats stdio cwd/env and remote url/headers for Codex', () => {
  const cfg = mcpServerConfig({
    local: { kind: 'stdio', command: 'node', args: ['a.js'], cwd: '/p', env: { PLUGIN_ROOT: '/p' } },
    remote: { kind: 'http', url: 'https://mcp.example.com', headers: { 'X-Test': '1' } },
  });
  assert.equal(cfg['mcp_servers.local.command'], 'node');
  assert.deepEqual(cfg['mcp_servers.local.args'], ['a.js']);
  assert.equal(cfg['mcp_servers.local.cwd'], '/p');
  assert.deepEqual(cfg['mcp_servers.local.env'], { PLUGIN_ROOT: '/p' });
  assert.equal(cfg['mcp_servers.remote.url'], 'https://mcp.example.com');
  assert.deepEqual(cfg['mcp_servers.remote.http_headers'], { 'X-Test': '1' });
});

test('CallerGate: allows plugins.list from threads, refuses all mutating plugins.* methods', () => {
  const gate = new CallerGate({
    runner: {
      has: () => true,
      get: () => ({ permissionMode: 'full', title: 't' }),
      accessOf: () => 'full',
    },
  });
  assert.doesNotThrow(() => gate.check('t1', 'plugins.list', {}));
  for (const method of ['plugins.add', 'plugins.remove', 'plugins.setEnabled', 'plugins.trust', 'plugins.reload']) {
    assert.throws(() => gate.check('t1', method, {}), `${method} must be refused to thread callers`);
  }
  const store = new AgentPluginsStore({ dataDir: tmpDir(), log: quietLog(), isEnabled: () => true });
  assert.deepEqual(Object.keys(agentPluginMethods(store)).sort(), [
    'plugins.add',
    'plugins.list',
    'plugins.reload',
    'plugins.remove',
    'plugins.setEnabled',
    'plugins.trust',
  ]);
});

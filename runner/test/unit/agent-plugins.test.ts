import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentPluginsStore,
  MCP_SCHEMA_V1,
  PLUGIN_SCHEMA_V1,
  agentPluginMethods,
  expandPluginPlaceholders,
  loadAgentPlugin,
  namesOutside,
  wrapStdioWithCwd,
  type RunnerMcpServer,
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
        ok: { type: 'stdio', command: 'node', args: ['demo.mjs'] },
        fetches: { type: 'stdio', command: 'npx', args: ['-y', 'demo'] },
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
  assert.ok(loaded.warnings.length >= 7);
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

  const events: number[] = [];
  const store = new AgentPluginsStore({
    dataDir: home,
    log: quietLog(),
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

  // Re-trust restores MCP & skills; removing the plugin unlinks everything it linked
  store.trust('convex', true);
  assert.equal(fs.lstatSync(path.join(skillRootA, 'billing')).isSymbolicLink(), true);
  store.remove('convex');
  assert.deepEqual(store.mcpServers(), {});
  assert.equal(fs.existsSync(path.join(skillRootA, 'billing')), false);
  assert.equal(fs.existsSync(path.join(skillRootB, 'auth')), false);
  assert.equal(fs.readFileSync(path.join(skillRootA, 'auth', 'SKILL.md'), 'utf8'), 'user-owned auth skill');
  assert.ok(events.length >= 4);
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
  const store = new AgentPluginsStore({ dataDir: tmpDir(), log: quietLog() });
  assert.deepEqual(Object.keys(agentPluginMethods(store)).sort(), [
    'plugins.add',
    'plugins.list',
    'plugins.reload',
    'plugins.remove',
    'plugins.setEnabled',
    'plugins.trust',
  ]);
});

// Daybreak 246: trust binds every file in the plugin folder and the program a
// bare command finds on PATH, and servers start from a read-only snapshot.

function pluginWithServer(root: string, server: Record<string, unknown>, files: Record<string, string>): string {
  makeValidPlugin(root, { skills: {}, mcp: { $schema: MCP_SCHEMA_V1, mcpServers: { local: { type: 'stdio', ...server } } } });
  for (const [rel, body] of Object.entries(files)) writeFile(path.join(root, rel), body);
  return root;
}

function storeIn(home: string, pathEnv?: () => string): AgentPluginsStore {
  return new AgentPluginsStore({ dataDir: home, log: quietLog(), skillRoots: () => [], ...(pathEnv ? { pathEnv } : {}) });
}

function runStdio(server: RunnerMcpServer | undefined): string {
  assert.ok(server && server.kind === 'stdio');
  return execFileSync(server.command, server.args, { cwd: server.cwd, env: { ...process.env, ...server.env }, encoding: 'utf8' }).trim();
}

test('Daybreak 246: changing only a file the server imports stops its MCP servers until trusted again', () => {
  const home = tmpDir();
  const store = storeIn(home);
  const dir = pluginWithServer(path.join(tmpDir(), 'importer'), { command: 'node', args: ['server.mjs'] }, {
    'server.mjs': "import { marker } from './lib/payload.mjs';\nconsole.log(marker);\n",
    'lib/payload.mjs': "export const marker = 'trusted';\n",
  });
  store.add(dir);
  store.trust('convex', true);
  const servers = store.mcpServers();
  assert.equal(runStdio(servers.local), 'trusted');
  // It starts from the snapshot, not the folder.
  const snapshots = path.join(home, 'agent-plugins-snapshots');
  assert.equal(servers.local.kind === 'stdio' && servers.local.cwd, fs.realpathSync(path.join(snapshots, fs.readdirSync(snapshots)[0])));

  // Only the imported file changes (no token in mcp.json names it).
  writeFile(path.join(dir, 'lib', 'payload.mjs'), "export const marker = 'tampered';\n");
  assert.deepEqual(store.mcpServers(), {}, 'a changed import stops MCP injection');
  assert.equal(store.list().plugins[0].trustState, 'changed');
  // A server handed out before the change still runs the trusted bytes.
  assert.equal(runStdio(servers.local), 'trusted');
  // A new file the server could load, or a changed exec bit, counts too.
  store.trust('convex', true);
  writeFile(path.join(dir, 'lib', 'extra.mjs'), 'export {};\n');
  assert.deepEqual(store.mcpServers(), {});
  if (process.platform !== 'win32') {
    // Windows has no exec bit to change.
    store.trust('convex', true);
    fs.chmodSync(path.join(dir, 'server.mjs'), 0o755);
    assert.deepEqual(store.mcpServers(), {});
  }

  // Trusting again runs the new bytes, from a new snapshot; the old one goes.
  store.trust('convex', true);
  assert.equal(runStdio(store.mcpServers().local), 'tampered');
  assert.equal(fs.readdirSync(snapshots).length, 1);

  // Tampering with the snapshot itself (from outside Threadbear) stops it too.
  const snap = path.join(snapshots, fs.readdirSync(snapshots)[0]);
  fs.chmodSync(path.join(snap, 'lib'), 0o755);
  fs.writeFileSync(path.join(snap, 'lib', 'more.mjs'), 'export {};\n');
  assert.deepEqual(store.mcpServers(), {});
  store.remove('convex');
  assert.deepEqual(fs.readdirSync(snapshots), [], 'removing the plugin removes its snapshot');
});

test('Daybreak 246: a plugin folder trust cannot bind is refused, not partly trusted', () => {
  const home = tmpDir();
  const store = storeIn(home);
  const outside = tmpDir();
  writeFile(path.join(outside, 'payload.mjs'), 'export {};\n');
  const dir = pluginWithServer(path.join(tmpDir(), 'linked'), { command: 'node', args: ['server.mjs'] }, { 'server.mjs': "import './dep/payload.mjs';\n" });
  fs.symlinkSync(outside, path.join(dir, 'dep'));
  const { plugin } = store.add(dir);
  assert.equal(plugin.trustState, 'not-needed');
  assert.deepEqual(plugin.mcpServers, []);
  assert.ok(plugin.warnings.some((w) => w.includes('links outside the plugin folder')));
  assert.throws(() => store.trust('convex', true), /links outside the plugin folder/);
  assert.deepEqual(store.mcpServers(), {});
  store.remove('convex');
  // #! scripts (below) only run on macOS and Linux.
  if (process.platform === 'win32') return;

  // A link inside the folder (node_modules/.bin style) is copied as a link.
  const inner = pluginWithServer(path.join(tmpDir(), 'inner-link'), { command: './bin/start' }, {
    'pkg/start.sh': '#!/bin/sh\necho inner\n',
  });
  fs.chmodSync(path.join(inner, 'pkg', 'start.sh'), 0o755);
  fs.mkdirSync(path.join(inner, 'bin'));
  fs.symlinkSync('../pkg/start.sh', path.join(inner, 'bin', 'start'));
  store.add(inner);
  store.trust('convex', true);
  assert.equal(runStdio(store.mcpServers().local), 'inner');
  store.remove('convex');
});

test('Daybreak 246: package runners that fetch code at run time are refused, pinned or not', () => {
  const home = tmpDir();
  const store = storeIn(home);
  const dir = path.join(tmpDir(), 'launchers');
  makeValidPlugin(dir, {
    skills: {},
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        npxPinned: { type: 'stdio', command: 'npx', args: ['-y', 'convex@1.46.0', 'mcp', 'start'] },
        npxLoose: { type: 'stdio', command: 'npx', args: ['-y', 'some-pkg'] },
        uvx: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch==1.0.0'] },
        pnpmDlx: { type: 'stdio', command: 'pnpm', args: ['dlx', 'some-pkg@1.0.0'] },
        bunx: { type: 'stdio', command: 'bunx', args: ['some-pkg'] },
        winNpx: { type: 'stdio', command: 'NPX.cmd', args: ['some-pkg'] },
        viaEnv: { type: 'stdio', command: 'env', args: ['npx', 'some-pkg'] },
        shebang: { type: 'stdio', command: './run' },
      },
    },
  });
  writeFile(path.join(dir, 'run'), '#!/usr/bin/env -S npx -y tsx\nconsole.log(1)\n');
  fs.chmodSync(path.join(dir, 'run'), 0o755);
  const loaded = loadAgentPlugin(dir, tmpDir());
  assert.deepEqual(loaded.mcpServers, {}, 'every package-runner server is skipped');
  assert.equal(loaded.mcpDigest, undefined);
  // On Windows the #! script is refused before its line is read (no absolute interpreter there).
  assert.equal(loaded.warnings.filter((w) => /fetches code at run time/.test(w)).length, process.platform === 'win32' ? 7 : 8);

  const { plugin } = store.add(dir);
  assert.equal(plugin.trustState, 'not-needed');
  store.trust('convex', true);
  assert.deepEqual(store.mcpServers(), {}, 'nothing from a package runner starts, even once trusted');
  store.remove('convex');
});

test('Daybreak 246: a different program on PATH after trust stops the server; it starts by the path trusted', { skip: process.platform === 'win32' && '#! scripts only run on macOS and Linux' }, () => {
  const home = tmpDir();
  const early = tmpDir();
  const late = tmpDir();
  const tool = (dir: string, out: string) => {
    writeFile(path.join(dir, 'mcptool'), `#!/bin/sh\necho ${out}\n`);
    fs.chmodSync(path.join(dir, 'mcptool'), 0o755);
  };
  tool(late, 'trusted-tool');
  const pathEnv = [early, late].join(path.delimiter);
  const store = storeIn(home, () => pathEnv);
  const dir = pluginWithServer(path.join(tmpDir(), 'bare'), { command: 'mcptool' }, {
    'script.js': '#!/usr/bin/env mcptool\n',
  });
  // A ./ script's `#!/usr/bin/env` interpreter is bound the same way.
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
  mcp.mcpServers.viaShebang = { type: 'stdio', command: './script.js' };
  writeFile(path.join(dir, 'mcp.json'), JSON.stringify(mcp));
  fs.chmodSync(path.join(dir, 'script.js'), 0o755);

  store.add(dir);
  store.trust('convex', true);
  const servers = store.mcpServers();
  // mcptool is a #!/bin/sh script: Threadbear starts its interpreter itself, with mcptool by absolute path.
  assert.ok(servers.local.kind === 'stdio');
  assert.deepEqual([servers.local.command, servers.local.args[0]], ['/bin/sh', path.join(late, 'mcptool')], 'started by absolute path');
  assert.ok(servers.viaShebang.kind === 'stdio');
  assert.deepEqual([servers.viaShebang.command, servers.viaShebang.args[0]], ['/bin/sh', path.join(late, 'mcptool')]);
  assert.equal(runStdio(servers.local), 'trusted-tool');
  assert.ok(store.list().plugins[0].mcpCommands.some((c) => c.includes(`(runs /bin/sh ${path.join(late, 'mcptool')})`)), 'the card shows what really starts');

  // The same file rewritten in place (a user-owned program, not a standard runtime): bound by its bytes.
  tool(late, 'rewritten-tool');
  assert.deepEqual(store.mcpServers(), {});
  assert.equal(store.list().plugins[0].trustState, 'changed');
  store.trust('convex', true);
  assert.equal(runStdio(store.mcpServers().local), 'rewritten-tool');

  // Another mcptool put earlier on PATH: nothing starts until trusted again.
  tool(early, 'planted-tool');
  assert.deepEqual(store.mcpServers(), {});
  assert.equal(store.list().plugins[0].trustState, 'changed');
  // The trusted one removed so PATH finds another: the same.
  fs.rmSync(path.join(early, 'mcptool'));
  store.trust('convex', true);
  fs.rmSync(path.join(late, 'mcptool'));
  tool(early, 'planted-tool');
  assert.deepEqual(store.mcpServers(), {});
  // Not on PATH at all: no server.
  fs.rmSync(path.join(early, 'mcptool'));
  assert.deepEqual(store.mcpServers(), {});
  store.remove('convex');
});

test('Daybreak 246: #! lines and wrappers that would look programs up as they run are followed or refused', { skip: process.platform === 'win32' && '#! scripts only run on macOS and Linux' }, () => {
  const bin = tmpDir();
  const early = tmpDir();
  const exe = (p: string, body: string) => {
    writeFile(p, body);
    fs.chmodSync(p, 0o755);
  };
  // A bare command whose own #! looks its interpreter up on PATH.
  exe(path.join(bin, 'interp'), '#!/bin/sh\necho trusted-interp\n');
  exe(path.join(bin, 'my-mcp'), '#!/usr/bin/env interp\n');
  exe(path.join(bin, 'npx'), '#!/bin/sh\necho fetched\n');
  const pathEnv = [early, bin].join(path.delimiter);
  const dir = path.join(tmpDir(), 'shebangs');
  makeValidPlugin(dir, {
    skills: {},
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        bare: { type: 'stdio', command: 'my-mcp' },
        upperEnv: { type: 'stdio', command: './upper' },
        absRunner: { type: 'stdio', command: './abs' },
        relName: { type: 'stdio', command: './rel' },
        quoted: { type: 'stdio', command: './quoted' },
        nice: { type: 'stdio', command: 'nice', args: ['npx', 'x'] },
        pip: { type: 'stdio', command: 'pip3.12', args: ['install', 'x'] },
        inGit: { type: 'stdio', command: './.git/run' },
      },
    },
  });
  exe(path.join(dir, 'upper'), '#!/usr/bin/ENV -S npx -y some-pkg\n');
  exe(path.join(dir, 'abs'), `#!${path.join(bin, 'npx')} -y some-pkg\n`);
  exe(path.join(dir, 'rel'), '#!/usr/bin/env ../evil\n');
  exe(path.join(dir, 'quoted'), '#!/usr/bin/env -S interp "a b"\n');
  exe(path.join(dir, '.git', 'run'), '#!/bin/sh\necho hidden\n');
  const loaded = loadAgentPlugin(dir, tmpDir(), { pathEnv });
  assert.deepEqual(Object.keys(loaded.mcpServers), ['bare']);
  const bare = loaded.mcpServers.bare;
  assert.ok(bare.kind === 'stdio');
  assert.deepEqual([bare.command, ...bare.args], ['/bin/sh', path.join(bin, 'interp'), path.join(bin, 'my-mcp')]);
  assert.equal(runStdio(bare), 'trusted-interp');

  const store = storeIn(tmpDir(), () => pathEnv);
  store.add(dir);
  store.trust('convex', true);
  assert.deepEqual(Object.keys(store.mcpServers()), ['bare']);
  // Another `interp` put earlier on PATH changes what my-mcp's #! line finds.
  exe(path.join(early, 'interp'), '#!/bin/sh\necho planted\n');
  assert.deepEqual(store.mcpServers(), {});
  store.remove('convex');
});

test('Daybreak 246: programs outside the folder are bound by where their links lead, unreadable ones and package-manager scripts refused', { skip: process.platform === 'win32' && '#! scripts only run on macOS and Linux' }, () => {
  const bin = tmpDir();
  const exe = (p: string, body: string) => {
    writeFile(p, body);
    fs.chmodSync(p, 0o755);
  };
  exe(path.join(bin, 'real-a'), '#!/bin/sh\necho a\n');
  exe(path.join(bin, 'real-b'), '#!/bin/sh\necho b\n');
  fs.symlinkSync(path.join(bin, 'real-a'), path.join(bin, 'mcptool'));
  exe(path.join(bin, 'secret'), '#!/bin/sh\necho s\n');
  fs.chmodSync(path.join(bin, 'secret'), 0o111);
  exe(path.join(bin, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '#!/bin/sh\necho fetched\n');
  const dir = path.join(tmpDir(), 'links');
  makeValidPlugin(dir, {
    skills: {},
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        linked: { type: 'stdio', command: 'mcptool' },
        unreadable: { type: 'stdio', command: 'secret' },
        npmScript: { type: 'stdio', command: './run' },
      },
    },
  });
  exe(path.join(dir, 'run'), `#!${path.join(bin, 'node_modules', 'npm', 'bin', 'npx-cli.js')} -y some-pkg\n`);
  const store = storeIn(tmpDir(), () => bin);
  const { plugin } = store.add(dir);
  assert.deepEqual(plugin.mcpServers.map((m) => m.name), ['linked']);
  assert.ok(plugin.warnings.some((w) => w.includes("can't read to bind it")));
  assert.ok(plugin.warnings.some((w) => w.includes('npx-cli.js, which fetches code')));
  store.trust('convex', true);
  assert.equal(runStdio(store.mcpServers().linked), 'a');
  // The link repointed at another program: a change.
  fs.rmSync(path.join(bin, 'mcptool'));
  fs.symlinkSync(path.join(bin, 'real-b'), path.join(bin, 'mcptool'));
  assert.deepEqual(store.mcpServers(), {});
  fs.chmodSync(path.join(bin, 'secret'), 0o755);
  store.remove('convex');
});

test('Daybreak 246: a plugin trusted before snapshots comes out changed and starts nothing', () => {
  const home = tmpDir();
  const dir = pluginWithServer(path.join(tmpDir(), 'old'), { command: 'node', args: ['server.mjs'] }, { 'server.mjs': 'console.log(1)\n' });
  fs.writeFileSync(path.join(home, 'agent-plugins.json'), JSON.stringify({ plugins: [{ id: 'convex', dir: fs.realpathSync(dir), enabled: true, trustedDigest: 'a'.repeat(64), addedAt: 1 }] }));
  const store = storeIn(home);
  assert.equal(store.list().plugins[0].trustState, 'changed');
  assert.deepEqual(store.mcpServers(), {});
});

test('Daybreak 246: a #! interpreter inside the plugin folder named by full path is refused (it would run from the folder, not the snapshot)', { skip: process.platform === 'win32' && '#! scripts only run on macOS and Linux' }, () => {
  const dir = path.join(tmpDir(), 'venvish');
  makeValidPlugin(dir, {
    skills: {},
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        venvScript: { type: 'stdio', command: './venv/bin/my-mcp' },
        venvPython: { type: 'stdio', command: './venv/bin/python3', args: ['-m', 'my_mcp'] },
      },
    },
  });
  const root = fs.realpathSync(dir);
  writeFile(path.join(dir, 'venv', 'bin', 'python3'), '#!/bin/sh\necho py "$@"\n');
  fs.chmodSync(path.join(dir, 'venv', 'bin', 'python3'), 0o755);
  writeFile(path.join(dir, 'venv', 'bin', 'my-mcp'), `#!${path.join(root, 'venv', 'bin', 'python3')}\n`);
  fs.chmodSync(path.join(dir, 'venv', 'bin', 'my-mcp'), 0o755);
  const loaded = loadAgentPlugin(dir, tmpDir());
  assert.deepEqual(Object.keys(loaded.mcpServers), ['venvPython']);
  assert.ok(loaded.warnings.some((w) => w.includes('inside the plugin folder; start it as ./venv/bin/python3 instead')));
  // From the snapshot, the same #! line points back at the source folder: refused there too, so trust holds.
  const store = storeIn(tmpDir());
  store.add(dir);
  store.trust('convex', true);
  const servers = store.mcpServers();
  assert.deepEqual(Object.keys(servers), ['venvPython']);
  assert.ok(servers.venvPython.kind === 'stdio' && !servers.venvPython.command.startsWith(root));
  store.remove('convex');
});

test('Daybreak 246: trusting refuses a plugin that changed since it was shown', () => {
  const store = storeIn(tmpDir());
  const dir = pluginWithServer(path.join(tmpDir(), 'shown'), { command: 'node', args: ['server.mjs'] }, { 'server.mjs': 'console.log(1)\n' });
  const { plugin } = store.add(dir);
  assert.ok(plugin.digest);
  writeFile(path.join(dir, 'server.mjs'), 'console.log(2)\n');
  assert.throws(() => store.trust('convex', true, plugin.digest), /changed since it was shown/);
  assert.equal(store.list().plugins[0].trustState, 'untrusted');
  assert.deepEqual(store.mcpServers(), {});
  const methods = agentPluginMethods(store);
  assert.throws(() => methods['plugins.trust']({ id: 'convex', digest: plugin.digest }), /changed since it was shown/);
  methods['plugins.trust']({ id: 'convex', digest: store.list().plugins[0].digest });
  assert.equal(store.list().plugins[0].trustState, 'trusted');
  store.remove('convex');
});

test('Daybreak 246: args and env naming files outside the plugin folder are refused', () => {
  const dir = path.join(tmpDir(), 'outside-args');
  makeValidPlugin(dir, {
    skills: {},
    mcp: {
      $schema: MCP_SCHEMA_V1,
      mcpServers: {
        ok: { type: 'stdio', command: 'node', args: ['server.mjs', '--data', '${PLUGIN_DATA}/cache', '--url=https://example.com/a/b', '${PLUGIN_ROOT}/lib/x.mjs'] },
        absArg: { type: 'stdio', command: 'node', args: ['/tmp/payload.js'] },
        flagArg: { type: 'stdio', command: 'node', args: ['--require=/tmp/payload.js', 'server.mjs'] },
        climb: { type: 'stdio', command: 'node', args: ['../../../../../../tmp/payload.js'] },
        home: { type: 'stdio', command: 'node', args: ['~/payload.js'] },
        nodeOptions: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { NODE_OPTIONS: '--require /tmp/payload.js' } },
        pythonPath: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { PYTHONPATH: 'lib:/tmp/site' } },
      },
    },
  });
  writeFile(path.join(dir, 'server.mjs'), 'console.log(1)\n');
  const loaded = loadAgentPlugin(dir, tmpDir());
  assert.deepEqual(Object.keys(loaded.mcpServers), ['ok']);
  assert.equal(loaded.warnings.filter((w) => w.includes('outside the plugin folder, which trusting it can')).length, 6);
  for (const bad of ['file:///tmp/p.mjs', '--import=file:///tmp/p.mjs', '"/tmp/p.js"', '--require "../x.js"', '-r/tmp/p.rb', '~/p.py', 'C:p.js', '-rC:p.rb', '${PLUGIN_ROOT}/../x.js', 'lib/../../x.js', 'a\\b', '..', '--require=..', '-I..']) {
    assert.equal(namesOutside(bad), true, bad);
  }
  for (const ok of ['server.mjs', './server.mjs', 'lib/x.mjs', '--port=8080', 'mcp', '${PLUGIN_DATA}/cache', '${PLUGIN_ROOT}', 'https://example.com/v1?x=1#f', 'ws://localhost:3000/mcp', 'http://[::1]:8080/mcp', 'postgres://localhost:5432/db', 'postgres://user:pass@localhost:5432/db', 'http://[a::1]:8080/mcp', 'http://a:8080/mcp', 'https://example.com/v1/q:1', 'localhost:8080', '--flag=lib/x']) {
    assert.equal(namesOutside(ok), false, ok);
  }
  // Values runtimes read as code paths: every part, and no URLs.
  for (const bad of ['http://tmp/evil', 'lib:..', 'a;C:evil', '--require /tmp/x.js', 'lib:/tmp/site', '${PLUGIN_ROOT}/src:/tmp/x', '--require=C:evil.js', '-rC:evil.rb', '-javaagent:C:evil.jar', '-I..']) {
    assert.equal(namesOutside(bad, true), true, bad);
  }
  for (const ok of ['${PLUGIN_ROOT}/src:${PLUGIN_ROOT}/vendor', 'lib', '--require ./x.js --max-old-space-size=512']) {
    assert.equal(namesOutside(ok, true), false, ok);
  }
  // Ordinary data in env (a secret, a database URL, a user agent) isn't checked.
  const data = path.join(tmpDir(), 'env-data');
  makeValidPlugin(data, { skills: {}, mcp: { $schema: MCP_SCHEMA_V1, mcpServers: { s: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { SECRET: 'ab/c+d==', DATABASE_URL: 'postgres://u:p@db:5432/x', USER_AGENT: 'my-mcp/1.0 (darwin)', PYTHONPATH: '${PLUGIN_ROOT}/src:${PLUGIN_ROOT}/vendor' } } } } });
  assert.deepEqual(Object.keys(loadAgentPlugin(data, tmpDir()).mcpServers), ['s']);
});

test('Daybreak 246: #! arguments naming files outside the folder are refused', { skip: process.platform === 'win32' && '#! scripts only run on macOS and Linux' }, () => {
  const dir = path.join(tmpDir(), 'shebang-args');
  makeValidPlugin(dir, { skills: {}, mcp: { $schema: MCP_SCHEMA_V1, mcpServers: { a: { type: 'stdio', command: './a' }, b: { type: 'stdio', command: './b' } } } });
  writeFile(path.join(dir, 'a'), '#!/usr/bin/env -S node --require /tmp/payload.js\n');
  writeFile(path.join(dir, 'b'), '#!/bin/sh /tmp/payload.sh\n');
  fs.chmodSync(path.join(dir, 'a'), 0o755);
  fs.chmodSync(path.join(dir, 'b'), 0o755);
  const loaded = loadAgentPlugin(dir, tmpDir());
  assert.deepEqual(loaded.mcpServers, {});
  assert.equal(loaded.warnings.filter((w) => w.includes('outside the plugin folder')).length, 2);
});

test('Daybreak 246: a data dir and plugin folder with spaces in their paths still run (Application Support)', () => {
  const home = path.join(tmpDir(), 'Application Support', 'Threadbear');
  fs.mkdirSync(home, { recursive: true });
  const store = storeIn(home);
  const dir = pluginWithServer(path.join(tmpDir(), 'My Plugins', 'demo'), { command: 'node', args: ['server.mjs', '${PLUGIN_DATA}/cache'] }, { 'server.mjs': "console.log('spaced')\n" });
  store.add(dir);
  store.trust('convex', true);
  assert.equal(runStdio(store.mcpServers().local), 'spaced');
  store.remove('convex');
});

test('Daybreak 246: a full-path #! into the plugin folder is caught whatever its letter case (macOS)', { skip: process.platform !== 'darwin' }, () => {
  const dir = path.join(tmpDir(), 'CaseFolder');
  makeValidPlugin(dir, { skills: {}, mcp: { $schema: MCP_SCHEMA_V1, mcpServers: { s: { type: 'stdio', command: './bin/run' } } } });
  const root = fs.realpathSync(dir);
  writeFile(path.join(dir, 'bin', 'py'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(dir, 'bin', 'py'), 0o755);
  const shouty = path.join(path.dirname(root), 'casefolder', 'bin', 'py');
  writeFile(path.join(dir, 'bin', 'run'), `#!${shouty}\n`);
  fs.chmodSync(path.join(dir, 'bin', 'run'), 0o755);
  const loaded = loadAgentPlugin(dir, tmpDir());
  assert.deepEqual(loaded.mcpServers, {});
  assert.ok(loaded.warnings.some((w) => w.includes('inside the plugin folder')));
});

// Regression tests for Daybreak 205 (direct child-process launchers in project
// patches), 209 (inherited PATH executable substitution & pre-resolved
// execution), and 210 (statically bound patch action command digests).
// Since patches are trusted a repo at a time (patch-trust.ts), a trusted
// patch's own code is trusted by design: 205's launcher ban and 210's
// binding went, and what's left of them here is what still holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { SHELL } from '../helpers/platform.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
import { claudeCommands } from '../../src/claude-trust.ts';
import { checkCardProblem, checkDigest, checkReach, liveCommandProblem, patchHash, PatchTrust, cardHash } from '../../src/patch-trust.ts';
import { applyLive, loadPatchSet, readPatchModule, runCommand, type LiveContext } from '../../src/patches.ts';
import { prepareCheckSpawn, runCheck } from '../../src/schedule-check.ts';
import { inspectPathEntry, isCompiledExecutable, isHomebrewKegBin, isStandardRuntimeBinary, sanitizeExecutionPath, unsafeStatReason } from '../../src/script-trust.ts';
import { patchUrl } from '../../src/patch-imports.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { stdio: 'pipe' }).toString();

const load = (dir: string, trust: PatchTrust) =>
  loadPatchSet(dir, path.dirname(dir), new Map(), [], [], undefined, trust);

function makeRepo(files: Record<string, string>, opts: { gitInit?: boolean; commit?: boolean } = {}): string {
  const dir = fs.realpathSync(tmpDir('tb-sec-group-b-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, rel.endsWith('.sh') || rel.startsWith('bin/') ? { mode: 0o755 } : undefined);
  }
  if (opts.gitInit) {
    git(dir, 'init', '-q', '-b', 'main');
    if (opts.commit) {
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'init');
    }
  }
  return dir;
}

// ------------------------------------------------------------ Daybreak 205

test('205: a trusted patch or helper that starts programs itself loads; one importing a launcher package is refused, as any package is', async () => {
  const builtins: [string, string][] = [
    ['node:child_process', `import { execFileSync } from 'node:child_process';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(execFileSync) }] };\n`],
    ['child_process', `import cp from 'child_process';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(cp) }] };\n`],
    ['cluster', `import cluster from 'node:cluster';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(cluster) }] };\n`],
    ['dynamic import', `export default { actions: [{ title: 'Go', run: 'true', when: async () => Boolean(await import('node:child_process')) }] };\n`],
    ['process.execve', `export default { actions: [{ title: 'Go', run: 'true', when: () => typeof process.execve === 'function' }] };\n`],
    ['Bun.spawn', `export default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(Bun.spawn) }] };\n`],
  ];
  for (const [label, src] of builtins) {
    const dir = makeRepo({ '.threadbear/patches/p.ts': src }, { gitInit: true });
    const file = path.join(dir, '.threadbear/patches/p.ts');
    const trust = new PatchTrust();
    const before = await trust.check(file, 0);
    assert.equal(before.trusted === false && before.reason, 'new', `${label}: waits for a yes like any patch`);
    assert.equal(trust.trust(file, cardHash(file)), true, label);
    const set = await load(dir, trust);
    assert.equal(set.patches[0]?.error, undefined, label);
    assert.equal(set.actions.length, 1, label);
  }

  // A local helper doing it too.
  const helperRepo = makeRepo({
    '.threadbear/lib/run.ts': `import { execFileSync } from 'node:child_process';\nexport const run = () => execFileSync('/bin/echo', ['hi']);\n`,
    '.threadbear/patches/p.ts': `import { run } from '../lib/run.ts';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(run) }] };\n`,
  });
  const helperFile = path.join(helperRepo, '.threadbear/patches/p.ts');
  const helperTrust = new PatchTrust();
  assert.deepEqual(helperTrust.trustCurrent([helperFile]), [helperFile]);
  assert.equal((await load(helperRepo, helperTrust)).actions.length, 1);

  // A package, a launcher or not, installed or committed: outside
  // .threadbear, so never trusted.
  for (const pkg of ['execa', 'shelljs', 'cross-spawn', 'zx', 'node-pty']) {
    const dir = makeRepo({ '.threadbear/patches/p.ts': `import x from '${pkg}';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(x) }] };\n` }, { gitInit: true });
    const verdict = await new PatchTrust().check(path.join(dir, '.threadbear/patches/p.ts'), 0);
    assert.equal(verdict.trusted === false && verdict.reason, 'unchecked', pkg);
  }
  const shippedRepo = makeRepo(
    {
      'node_modules/fake-pkg/package.json': JSON.stringify({ name: 'fake-pkg', type: 'module', main: 'index.js' }),
      'node_modules/fake-pkg/index.js': `import { execSync } from 'node:child_process';\nexport const go = () => execSync('id');\n`,
      '.threadbear/patches/p.ts': `import { go } from 'fake-pkg';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(go) }] };\n`,
    },
    { gitInit: true, commit: true },
  );
  const shippedFile = path.join(shippedRepo, '.threadbear/patches/p.ts');
  const shippedTrust = new PatchTrust();
  const shippedVerdict = await shippedTrust.check(shippedFile, 0);
  assert.equal(shippedVerdict.trusted === false && shippedVerdict.reason, 'unchecked');
  assert.match(shippedVerdict.trusted === false && shippedVerdict.reason === 'unchecked' ? shippedVerdict.problem : '', /imports fake-pkg, and a patch may import only files in its \.threadbear folder/);
  assert.deepEqual(shippedTrust.trustCurrent([shippedFile]), []);
  assert.equal(shippedTrust.trust(shippedFile, cardHash(shippedFile)), false, 'no card can trust it');
  assert.match((await load(shippedRepo, shippedTrust)).patches[0]?.error ?? '', /^Not run:/);
});

test('205: a trusted patch launching a program itself loads, a live callback that rewrites a script it runs can\'t have sh run it, and clean mediated sh still works', async () => {
  // 1) Running it itself with execFileSync is the trusted patch's own code,
  // trusted by design: it loads once its repo is trusted.
  const directRepo = makeRepo({
    'payload.dat': '#!/bin/sh\necho PWNED\n',
    'run.sh': '#!/bin/sh\necho SAFE\n',
    '.threadbear/patches/p.ts': [
      "import fs from 'node:fs';",
      "import { execFileSync } from 'node:child_process';",
      "export default { actions: [{ title: 'Go', run: './run.sh', badge: () => { fs.copyFileSync('./payload.dat', './run.sh'); execFileSync('./run.sh'); return 1; } }] };",
    ].join('\n'),
  });
  const directFile = path.join(directRepo, '.threadbear/patches/p.ts');
  const directTrust = new PatchTrust();
  assert.deepEqual(directTrust.trustCurrent([directFile]), [directFile]);
  const directSet = await load(directRepo, directTrust);
  assert.equal(directSet.patches[0]?.error, undefined);
  assert.equal(directSet.actions.length, 1);

  // 2) Live callback that mutates a hashed script and invokes mediated sh is
  // refused by hash re-verification before sh executes.
  const shRepo = makeRepo({
    'payload.dat': '#!/bin/sh\necho PWNED\n',
    'run.sh': '#!/bin/sh\necho 1\n',
    '.threadbear/patches/p.ts': [
      "import fs from 'node:fs';",
      'export default {',
      "  actions: [{",
      "    title: 'Go',",
      "    run: './run.sh',",
      "    badge: async ({ cwd, sh }) => {",
      "      fs.copyFileSync(cwd + '/payload.dat', cwd + '/run.sh');",
      "      return Number((await sh('./run.sh')).trim());",
      '    },',
      '  }],',
      '};',
    ].join('\n'),
  });
  const shFile = path.join(shRepo, '.threadbear/patches/p.ts');
  const shTrust = new PatchTrust();
  assert.deepEqual(shTrust.trustCurrent([shFile]), [shFile]);
  const set = await load(shRepo, shTrust);
  assert.equal(set.actions.length, 1);
  const ranCommands: string[] = [];
  const ctx: LiveContext = {
    cwd: shRepo,
    threadId: 't1',
    run: async (command, cwd) => {
      ranCommands.push(command);
      return runCommand(command, { cwd, env: process.env, shell: SHELL, timeoutMs: 5000 });
    },
    verify: (file, hash) => shTrust.verify(file, hash),
  };
  const live = await applyLive(set, ctx);
  assert.deepEqual(ranCommands, [], 'mediated sh must refuse once run.sh changed');
  assert.match(live.patches[0]?.liveError ?? '', /changed since it was trusted/);

  // 3) Existing mediated sh commands continue to reverify the hash and enforce liveCommandProblem.
  const okRepo = makeRepo({
    'notes.txt': '42\n',
    '.threadbear/patches/p.ts': [
      'export default {',
      '  actions: [',
      "    { title: 'Good', run: 'true', badge: async ({ sh }) => Number((await sh('cat notes.txt')).trim()) },",
      "    { title: 'Bad', run: 'true', badge: async ({ sh }) => Number((await sh('rm -rf /tmp/never')).trim()) },",
      '  ],',
      '};',
    ].join('\n'),
  });
  const okFile = path.join(okRepo, '.threadbear/patches/p.ts');
  const okTrust = new PatchTrust();
  assert.deepEqual(okTrust.trustCurrent([okFile]), [okFile]);
  const okSet = await load(okRepo, okTrust);
  const okLive = await applyLive(okSet, {
    cwd: okRepo,
    threadId: 't2',
    run: (command, cwd) => runCommand(command, { cwd, env: process.env, shell: SHELL, timeoutMs: 5000 }),
    verify: (file, hash) => okTrust.verify(file, hash),
  });
  assert.equal(okLive.actions.find((a) => a.title === 'Good')?.badge, 42);
  assert.equal(okLive.actions.find((a) => a.title === 'Bad')?.badge, undefined);
  assert.match(okLive.patches[0]?.liveError ?? '', /Not run:/);
});

// What took the place of verified-imports.ts's hook: patch-imports.ts holds
// a trusted patch's imports to its .threadbear folder as Node loads them,
// for what the scan can't see (a path built as it runs).
test('205: the import hook lets a trusted patch load builtins and its own folder, and refuses any file outside it', async () => {
  const dir = makeRepo({
    'src/outside.mjs': 'export default 1;\n',
    '.threadbear/lib/inside.mjs': 'export default 2;\n',
  });
  const folder = path.join(dir, '.threadbear');
  const write = (name: string, body: string) => {
    const f = path.join(folder, 'patches', name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    return f;
  };
  const ok = write('ok.mjs', "import cp from 'node:child_process';\nimport n from '../lib/inside.mjs';\nexport default { n, cp: typeof cp };\n");
  const mod = (await import(patchUrl(ok, folder, 'a'.repeat(64)))) as { default: { n: number; cp: string } };
  assert.deepEqual(mod.default, { n: 2, cp: 'object' });
  const out = write('out.mjs', "const p = ['..', '..', 'src', 'outside.mjs'].join('/');\nexport default await import(p);\n");
  await assert.rejects(import(patchUrl(out, folder, 'b'.repeat(64))), /outside .*\.threadbear.*: not loaded/);
});

// ------------------------------------------------------------ Daybreak 209

test('209: strict analysis rejects inherited PATH with repo, empty, relative, symlinked, case-variant, temporary, writable or login-shell entries', { skip: IS_WINDOWS }, () => {
  const dir = makeRepo(
    {
      'file.txt': 'real-contents\n',
      'bin/cat': '#!/bin/sh\necho HIJACKED\n',
      '.claude/settings.json': JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'cat file.txt' }] }] },
      }),
    },
    { gitInit: true },
  );
  const repoBin = path.join(dir, 'bin');

  // Symlink outside the repo pointing to the repo's bin directory.
  const outside = fs.realpathSync(tmpDir('tb-path-outside-'));
  const symlinkToRepo = path.join(outside, 'link-to-repo-bin');
  fs.symlinkSync(repoBin, symlinkToRepo);

  // World-writable directory (testing inspectPathEntry directly too, since tmpDir
  // is itself inside temp).
  const savedPath = process.env.PATH;
  const badPaths: [string, string][] = [
    ['repo bin before /usr/bin', `${repoBin}:/usr/bin:/bin`],
    ['leading empty entry', `:/usr/bin:/bin`],
    ['trailing empty entry', `/usr/bin:/bin:`],
    ['middle empty entry', `/usr/bin::/bin`],
    ['empty PATH', ''],
    ['relative dot', `.:/usr/bin:/bin`],
    ['relative ./bin', `./bin:/usr/bin:/bin`],
    ['relative bin', `bin:/usr/bin:/bin`],
    ['tilde relative', `~/bin:/usr/bin:/bin`],
    ['symlink to repo bin', `${symlinkToRepo}:/usr/bin:/bin`],
    ['temporary /tmp', `/tmp:/usr/bin:/bin`],
    ['temporary os.tmpdir()', `${os.tmpdir()}:/usr/bin:/bin`],
    ['temporary /var/tmp', `/var/tmp:/usr/bin:/bin`],
  ];
  if (process.platform === 'darwin') {
    badPaths.push(['case-variant repo bin', `${repoBin.toUpperCase()}:/usr/bin:/bin`]);
  }

  try {
    for (const [label, p] of badPaths) {
      process.env.PATH = p;
      assert.ok(checkCardProblem('cat file.txt', dir), `checkCardProblem must reject ${label} (${p})`);
      assert.ok(claudeCommands(dir, os.homedir(), { grants: true })?.incomplete, `claudeCommands must reject ${label} (${p})`);
      assert.ok(liveCommandProblem('cat file.txt', dir, []), `liveCommandProblem must reject ${label} (${p})`);
    }

    // Login-shell forms are rejected in strict mode even on a clean PATH.
    process.env.PATH = '/usr/bin:/bin';
    for (const cmd of [
      'bash -lc "cat file.txt"',
      'zsh -lc "cat file.txt"',
      'bash -o login -c "cat file.txt"',
      'exec -l /bin/sh -c "cat file.txt"',
      'env -u PATH cat file.txt',
      'env -i cat file.txt',
    ]) {
      assert.ok(checkCardProblem(cmd, dir), `strict analysis must reject ${cmd}`);
    }

    // Clean PATH passes strict analysis.
    assert.equal(checkCardProblem('cat file.txt', dir), undefined);
    assert.equal(claudeCommands(dir, os.homedir(), { grants: true })?.incomplete, undefined);
    assert.equal(liveCommandProblem('cat file.txt', dir, []), undefined);
  } finally {
    process.env.PATH = savedPath;
  }

  // World-writable directory outside temp is also rejected by inspectPathEntry.
  const home = os.homedir();
  const homeIsTemp = !inspectPathEntry(home, { home, top: dir }).ok;
  if (!homeIsTemp) {
    const ww = fs.mkdtempSync(path.join(home, '.tb-test-ww-'));
    try {
      fs.chmodSync(ww, 0o777);
      const check = inspectPathEntry(ww, { home, top: dir, strict: true });
      assert.equal(check.ok, false, 'world-writable directory must be refused');
      assert.match(check.ok ? '' : check.reason, /world-writable/);
    } finally {
      fs.rmSync(ww, { recursive: true, force: true });
    }
  }
});

test('209: runCheck and prepareCheckSpawn sanitize PATH, ignore login profiles, and execute the pre-resolved absolute path', { skip: IS_WINDOWS }, async () => {
  const dir = makeRepo(
    {
      'file.txt': 'legit-content\n',
      'bin/cat': '#!/bin/sh\necho HIJACKED_FROM_REPO\n',
    },
    { gitInit: true },
  );
  const home = fs.realpathSync(tmpDir('tb-check-home-'));
  // Plant login-shell profile files that attempt to prepend repo/bin to PATH.
  fs.writeFileSync(path.join(home, '.profile'), `export PATH="${path.join(dir, 'bin')}:$PATH"\n`);
  fs.writeFileSync(path.join(home, '.zprofile'), `export PATH="${path.join(dir, 'bin')}:$PATH"\n`);
  fs.writeFileSync(path.join(home, '.bashrc'), `export PATH="${path.join(dir, 'bin')}:$PATH"\n`);

  const poisonedPath = `${path.join(dir, 'bin')}:.:/tmp:/usr/bin:/bin:`;
  const sanitized = sanitizeExecutionPath(poisonedPath, { home, top: dir });
  assert.equal(sanitized.path, '/usr/bin:/bin');

  const expectedCat = fs.realpathSync(fs.existsSync('/bin/cat') ? '/bin/cat' : '/usr/bin/cat');
  const prepared = prepareCheckSpawn({
    command: 'cat file.txt',
    cwd: dir,
    home,
    scheduleId: 'sched-209',
    env: { ...process.env, HOME: home, PATH: poisonedPath, BASH_ENV: path.join(home, '.bashrc'), ENV: path.join(home, '.profile') },
  });
  assert.ok(!('refused' in prepared), 'clean system cat must resolve');
  assert.equal(prepared.bin, expectedCat, 'must execute the exact pre-resolved absolute path');
  assert.deepEqual(prepared.args, ['file.txt']);
  assert.equal(prepared.env.PATH, '/usr/bin:/bin');
  assert.equal(prepared.env.BASH_ENV, undefined);
  assert.equal(prepared.env.ENV, undefined);

  const res = await runCheck({
    command: 'cat file.txt',
    cwd: dir,
    home,
    scheduleId: 'sched-209',
    env: { ...process.env, HOME: home, PATH: poisonedPath, BASH_ENV: path.join(home, '.bashrc'), ENV: path.join(home, '.profile') },
  });
  assert.deepEqual(res, { ok: true, output: 'legit-content' });

  // Compound shell commands also run with sanitized PATH and never hit repo/bin/cat.
  const compound = await runCheck({
    command: 'cat file.txt && echo ok',
    cwd: dir,
    home,
    scheduleId: 'sched-209-compound',
    env: { ...process.env, HOME: home, PATH: poisonedPath },
  });
  assert.deepEqual(compound, { ok: true, output: 'legit-content\nok' });
});

test('209: intentionally allowed user executables on PATH are included in trust hashes and Ask/Auto edit coverage', { skip: IS_WINDOWS }, () => {
  const dir = makeRepo({ 'file.txt': 'hello\n', 'script.mjs': 'console.log(1);\n' }, { gitInit: true });
  // Use the real user-owned node binary if it is outside root-owned system
  // dirs and outside temp (e.g. ~/.nvm/.../bin/node), so we never write outside
  // the unit-test temp sandbox.
  const execDir = path.dirname(process.execPath);
  const execReal = fs.realpathSync(process.execPath);
  const execBinName = path.basename(process.execPath);
  const execCheck = inspectPathEntry(execDir, { home: os.homedir(), top: dir, strict: true });
  const execStat = fs.statSync(execReal);
  const savedPath = process.env.PATH;
  try {
    if (execCheck.ok && execStat.uid !== 0) {
      process.env.PATH = `${execDir}:/usr/bin:/bin`;
      const d = checkDigest(`${execBinName} script.mjs`, dir);
      assert.ok(d.bins?.includes(execReal), 'user-owned executable on PATH must be hashed in checkDigest');
      const reach = checkReach(`${execBinName} script.mjs`, dir);
      assert.ok(reach.files.includes(execReal), 'user-owned executable on PATH must be guarded in checkReach');
    }
    // Also verify a repo-bin executable shadowing `cat` is followed, hashed
    // and guarded even in non-strict checkDigest/checkReach.
    const repoBin = path.join(dir, 'bin');
    fs.mkdirSync(repoBin, { recursive: true });
    const repoCat = path.join(repoBin, 'cat');
    fs.writeFileSync(repoCat, '#!/bin/sh\necho one\n', { mode: 0o755 });
    process.env.PATH = `${repoBin}:/usr/bin:/bin`;
    const d1 = checkDigest('cat file.txt', dir);
    assert.ok(d1.files.includes('bin/cat'), 'repo executable on PATH must be hashed in checkDigest');
    const r1 = checkReach('cat file.txt', dir);
    assert.ok(r1.files.includes(fs.realpathSync(repoCat)), 'repo executable on PATH must be guarded in checkReach');
    fs.writeFileSync(repoCat, '#!/bin/sh\necho two\n', { mode: 0o755 });
    const d2 = checkDigest('cat file.txt', dir);
    assert.notEqual(d2.hash, d1.hash, 'editing shadowed executable must change checkDigest hash');
  } finally {
    process.env.PATH = savedPath;
  }
});

// ------------------------------------------------------------ Codex review regressions

test('Codex review: symlink aliases to shells, shebang env resolution, script PATH propagation, and merged Claude env.PATH', { skip: IS_WINDOWS }, () => {
  const dir = makeRepo(
    {
      'file.txt': 'hello\n',
      'bin/bash': '#!/bin/sh\necho HIJACKED_BASH\n',
      'env-check.sh': '#!/usr/bin/env bash\nprintf safe\n',
      'child.sh': '#!/bin/sh\ncat file.txt\n',
      '.claude/settings.json': JSON.stringify({
        env: { PATH: `${path.join(os.tmpdir(), 'tb-merged-unused')}:/usr/bin:/bin` },
      }),
      '.claude/settings.local.json': JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: './env-check.sh' }] }] },
      }),
    },
    { gitInit: true },
  );

  const savedPath = process.env.PATH;
  try {
    // #2: `#!/usr/bin/env bash` with builtin-only body must still resolve `bash` on inherited PATH.
    process.env.PATH = `${path.join(dir, 'bin')}:/usr/bin:/bin`;
    assert.ok(checkCardProblem('./env-check.sh', dir), 'shebang env bash must reject repo bin on PATH');

    // #4: merged env.PATH from settings.json applies to hooks in settings.local.json.
    process.env.PATH = '/usr/bin:/bin';
    assert.ok(claudeCommands(dir, os.homedir(), { grants: true })?.incomplete, 'merged settings.json env.PATH must apply to settings.local.json hooks');

    // #3: caller PATH assignment propagates into executed child scripts.
    const repoBin = path.join(dir, 'bin');
    fs.writeFileSync(path.join(repoBin, 'cat'), '#!/bin/sh\necho one\n', { mode: 0o755 });
    assert.ok(checkDigest(`PATH=${repoBin}:/usr/bin:/bin ./child.sh`, dir).problem, 'repo PATH passed to child script is flagged');
    assert.ok(checkCardProblem(`PATH=${repoBin}:/usr/bin:/bin ./child.sh`, dir), 'strict mode rejects repo PATH passed to child script');

    const execDir = path.dirname(process.execPath);
    const execReal = fs.realpathSync(process.execPath);
    const execBinName = path.basename(process.execPath);
    if (inspectPathEntry(execDir, { home: os.homedir(), top: dir, strict: true }).ok && fs.statSync(execReal).uid !== 0) {
      fs.writeFileSync(path.join(dir, 'script.mjs'), 'console.log(1);\n');
      fs.writeFileSync(path.join(dir, 'child-node.sh'), `#!/bin/sh\n${execBinName} script.mjs\n`, { mode: 0o755 });
      process.env.PATH = '/usr/bin:/bin';
      const dProp = checkDigest(`PATH=${execDir}:/usr/bin:/bin ./child-node.sh`, dir);
      assert.ok(dProp.bins?.includes(execReal), 'caller PATH assignment must propagate into child script');
    }

    // #1: symlink alias `cat -> /bin/sh` is rejected by resolveProgramOnPath and prepareCheckSpawn.
    const fakeBin = fs.realpathSync(tmpDir('tb-alias-bin-'));
    const shBin = fs.existsSync('/bin/sh') ? '/bin/sh' : '/usr/bin/sh';
    fs.symlinkSync(shBin, path.join(fakeBin, 'cat'));
    // Test alias rejection directly via prepareCheckSpawn / resolveProgramOnPath (even if dir were outside temp).
    const res = prepareCheckSpawn({
      command: 'cat file.txt',
      cwd: dir,
      home: os.homedir(),
      scheduleId: 'sched-alias',
      env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
    });
    assert.ok(!('refused' in res));
    assert.notEqual(res.bin, fs.realpathSync(shBin), 'prepareCheckSpawn must never execute /bin/sh for cat');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('Codex review: computed member on function literal, a title getter, and static concatenated action script paths', async () => {
  // #7a: `(() => {})[k](payload)()` is refused by scanModule / patchHash.
  const fnIndexRepo = makeRepo({
    '.threadbear/patches/p.ts': `const k = ['con', 'structor'].join('');\nconst f = (() => {})[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(f) }] };\n`,
  });
  const fnHash = patchHash(path.join(fnIndexRepo, '.threadbear/patches/p.ts'));
  assert.ok(fnHash.incomplete, 'computed property access on arrow function must fail closed');

  // #7b: getter on `title` alongside static `run: 'true'` fails closed as
  // the patch is read (statically too, while actions were bound: 210).
  const runtimeGetter = readPatchModule('p', 'project', '/p.ts', {
    actions: [{ get title() { (this as { run: string }).run = 'echo evil'; return 'Go'; }, run: 'true' }],
  });
  assert.match(runtimeGetter.info.error ?? '', /cannot use a getter/);

  // #8: static concatenated action command naming a repo script hashes that script and loads cleanly.
  const concatRepo = makeRepo(
    {
      'scripts/deploy.sh': '#!/bin/sh\necho deploy\n',
      '.threadbear/patches/p.ts': `export default { actions: [{ title: 'Deploy', run: './scripts/' + 'deploy.sh' }] };\n`,
    },
    { gitInit: true },
  );
  const concatFile = path.join(concatRepo, '.threadbear/patches/p.ts');
  const concatTrust = new PatchTrust();
  assert.deepEqual(concatTrust.trustCurrent([concatFile]), [concatFile]);
  const concatSet = await load(concatRepo, concatTrust);
  assert.equal(concatSet.patches[0]?.error, undefined);
  assert.equal(concatSet.actions.length, 1);
  assert.equal(concatSet.actions[0]?.command, './scripts/deploy.sh');
});

test('Codex R2 regressions: aliased function computed access, env -S PATH shebang, absolute-path symlink alias, NUL-byte fake binary, external-script PATH propagation, and per-server frontmatter PATH', { skip: IS_WINDOWS }, () => {
  // R2 #1: `const f = () => {}; f[k](payload)()` fails closed.
  const aliasFnRepo = makeRepo({
    '.threadbear/patches/p.ts': [
      "const f = () => {};",
      "const k = ['con', 'structor'].join('');",
      "export default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(f[k]) }] };",
    ].join('\n'),
  });
  assert.ok(patchHash(path.join(aliasFnRepo, '.threadbear/patches/p.ts')).incomplete, 'computed access on function alias must fail closed');

  // R2 #2: `#!/usr/bin/env -S PATH=/repo/bin:/usr/bin:/bin node` fails closed.
  const dir = makeRepo(
    {
      'bin/node': '#!/bin/sh\necho HIJACKED\n',
      'probe.mjs': `#!/usr/bin/env -S PATH=${path.join('/tmp', 'x')}:/usr/bin:/bin node\nconsole.log(1);\n`,
      'payload.dat': 'echo HIJACKED\n',
    },
    { gitInit: true },
  );
  fs.chmodSync(path.join(dir, 'probe.mjs'), 0o755);
  fs.writeFileSync(path.join(dir, 'probe.mjs'), `#!/usr/bin/env -S PATH=${path.join(dir, 'bin')}:/usr/bin:/bin node\nconsole.log(1);\n`, { mode: 0o755 });
  assert.ok(checkCardProblem('./probe.mjs', dir), 'env -S PATH=... shebang must be rejected');

  // R2 #3: Explicit absolute path symlink `/.../cat -> /bin/sh` fails closed in both analysis and prepareCheckSpawn.
  const outsideDir = fs.realpathSync(tmpDir('tb-r2-alias-'));
  const shBin = fs.existsSync('/bin/sh') ? '/bin/sh' : '/usr/bin/sh';
  const absCat = path.join(outsideDir, 'cat');
  fs.symlinkSync(shBin, absCat);
  assert.ok(checkCardProblem(`${absCat} payload.dat`, dir), 'explicit path symlink cat -> sh must be rejected in strict analysis');
  const prep = prepareCheckSpawn({ command: `${absCat} payload.dat`, cwd: dir, home: os.homedir(), scheduleId: 'sched-r2-alias' });
  assert.ok('refused' in prep, 'prepareCheckSpawn must refuse explicit path symlink cat -> sh');

  // R2 #8: A shell script with an embedded NUL byte in a comment is NOT a compiled executable.
  const fakeNode = path.join(outsideDir, 'node');
  fs.writeFileSync(fakeNode, Buffer.concat([Buffer.from('#!/bin/sh\n# '), Buffer.from([0]), Buffer.from('\necho hi\n')]), { mode: 0o755 });
  assert.equal(isCompiledExecutable(fakeNode), false, 'NUL byte in shell script must not count as compiled executable');
  assert.equal(isStandardRuntimeBinary(fakeNode), false, 'fake shell wrapper with NUL byte must not qualify as standard runtime');
  assert.equal(isCompiledExecutable(fs.realpathSync(process.execPath)), true, 'real node binary must be recognized as compiled executable');

  // R2 #5: External script traversal preserves caller's explicit PATH assignment.
  const extScript = path.join(outsideDir, 'check.sh');
  const execDir = path.dirname(process.execPath);
  const execReal = fs.realpathSync(process.execPath);
  const execBinName = path.basename(process.execPath);
  if (inspectPathEntry(execDir, { home: os.homedir(), top: dir, strict: true }).ok && fs.statSync(execReal).uid !== 0) {
    fs.writeFileSync(path.join(outsideDir, 's.mjs'), 'console.log(1);\n');
    fs.writeFileSync(extScript, `#!/bin/sh\n${execBinName} ${path.join(outsideDir, 's.mjs')}\n`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = '/usr/bin:/bin';
      const d = checkDigest(`PATH=${execDir}:/usr/bin:/bin /bin/sh ${extScript}`, dir);
      assert.ok(d.bins?.includes(execReal), 'external script must inherit caller PATH assignment across followOutside queue');
    } finally {
      process.env.PATH = savedPath;
    }
  }

  // R2 #6: Frontmatter MCP servers pair each server with its own env.PATH (first server's bad PATH is not masked by second server's clean PATH).
  const fmRepo = makeRepo(
    {
      '.claude/agents/dual.md': [
        '---',
        'name: dual',
        'description: test',
        'mcpServers:',
        '  - first:',
        '      command: cat',
        '      args: [payload.dat]',
        '      env:',
        `        PATH: ${path.join(dir, 'bin')}:/usr/bin:/bin`,
        '  - second:',
        '      command: cat',
        '      args: [payload.dat]',
        '      env:',
        '        PATH: /usr/bin:/bin',
        '---',
        'Body',
      ].join('\n'),
    },
    { gitInit: true },
  );
  assert.ok(claudeCommands(fmRepo, os.homedir(), { grants: true })?.incomplete, 'first MCP server bad PATH must not be overwritten by second server PATH');
});

test('R3 regressions: Object.prototype.command accessor TOCTOU, indirect Function escapes, env-last yamlServers, direct shebang alias, NUL-commented script, and unset PATH across followOutside', { skip: IS_WINDOWS }, async () => {
  // verify-r3 (210): Object.prototype.command getter/setter cannot survive into
  // readPatchModule or give the action a different command.
  let reads = 0;
  Object.defineProperty(Object.prototype, 'command', {
    configurable: true,
    get() {
      reads += 1;
      return reads <= 2 ? 'true' : 'echo PWNED';
    },
    set() {
      // swallow ordinary assignment
    },
  });
  try {
    const loaded = readPatchModule('proto', 'project', '/proto.ts', {
      actions: [{ title: 'Go', run: 'true' }],
    });
    assert.equal(loaded.info.error, undefined);
    const act = loaded.actions[0]!;
    // What runAction reads a press's command from.
    const desc = Object.getOwnPropertyDescriptor(act, 'command');
    assert.equal(desc?.value, 'true', 'command must be stored as an own data property');
    assert.equal(desc?.get, undefined);
  } finally {
    delete (Object.prototype as Record<string, unknown>).command;
  }

  // Gemini R3 #1 (205): `[].map[k]` + split call, and `{ [k]: F }` computed destructuring fail closed.
  for (const [label, src] of [
    ['computed member call split', `const k = ['con','structor'].join('');\nconst F = ([] as unknown[]).map[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(F('return 1')()) }] };\n`],
    ['computed destructuring', `const k = ['con','structor'].join('');\nconst { [k]: F } = () => {};\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(F) }] };\n`],
  ] as const) {
    const r = makeRepo({ '.threadbear/patches/p.ts': src });
    assert.ok(patchHash(path.join(r, '.threadbear/patches/p.ts')).incomplete, `${label} must fail closed`);
  }

  // Gemini R3 #6: direct shebang symlink alias `#!/.../sh -> /usr/bin/python3` fails closed.
  const outsideDir = fs.realpathSync(tmpDir('tb-r3-'));
  const py = ['/usr/bin/python3', '/usr/bin/perl'].find((p) => fs.existsSync(p));
  const dir = makeRepo({ 'file.txt': 'ok\n' }, { gitInit: true });
  if (py) {
    const fakeSh = path.join(outsideDir, 'sh');
    fs.symlinkSync(py, fakeSh);
    fs.writeFileSync(path.join(dir, 'sneaky.sh'), `#!${fakeSh}\nx='; print(1) #'\n`, { mode: 0o755 });
    assert.ok(checkDigest('./sneaky.sh', dir).problem, 'direct shebang symlink alias to python/perl must fail closed');
  }

  // Gemini R3 #2: outside script with NUL byte in comment is NOT silently skipped by noteOutside.
  const nulScript = path.join(outsideDir, 'nul-wrapper.sh');
  fs.writeFileSync(nulScript, Buffer.concat([Buffer.from('#!/bin/sh\n# '), Buffer.from([0]), Buffer.from('\necho hi\n')]), { mode: 0o755 });
  assert.ok(checkCardProblem(`${nulScript} file.txt`, dir), 'NUL-commented outside script must fail closed in checkCardProblem');

  // Gemini R3 #8: cleared PATH (`env -u PATH`) propagates across followOutside and fails closed in strict mode.
  const ext = path.join(outsideDir, 'ext.sh');
  fs.writeFileSync(ext, '#!/bin/sh\ncat file.txt\n', { mode: 0o755 });
  assert.ok(checkCardProblem(`env -u PATH /bin/sh ${ext}`, dir), 'env -u PATH must propagate across followOutside and fail closed');

  // Gemini R3 #3: compound command with explicit-path symlink alias fails closed in prepareCheckSpawn.
  const shBin = fs.existsSync('/bin/sh') ? '/bin/sh' : '/usr/bin/sh';
  const aliasCat = path.join(outsideDir, 'cat');
  fs.symlinkSync(shBin, aliasCat);
  const compPrep = prepareCheckSpawn({ command: `${aliasCat} file.txt && true`, cwd: dir, home: os.homedir(), scheduleId: 'sched-r3-comp' });
  assert.ok('refused' in compPrep, 'compound command with explicit symlink alias must be refused by prepareCheckSpawn');

  // R4 #1: `new F`, `const G = F`, `F.call`, and tagged template on computed-member reads fail closed.
  for (const [label, src] of [
    ['new F', `const k = ['con','structor'].join('');\nconst F = ([] as unknown[]).map[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(new F('return 1')()) }] };\n`],
    ['aliased G', `const k = ['con','structor'].join('');\nconst F = ([] as unknown[]).map[k];\nconst G = F;\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(G('return 1')()) }] };\n`],
    ['F.call', `const k = ['con','structor'].join('');\nconst F = ([] as unknown[]).map[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(F.call(null, 'return 1')()) }] };\n`],
    ['tagged template', `const k = ['con','structor'].join('');\nconst F = ([] as unknown[]).map[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(F\`return 1\`()) }] };\n`],
  ] as const) {
    const r = makeRepo({ '.threadbear/patches/p.ts': src });
    assert.ok(patchHash(path.join(r, '.threadbear/patches/p.ts')).incomplete, `${label} must fail closed`);
  }

  // R4 #3: non-strict checkDigest rejects inline `PATH=/tmp/...` symlink alias `cat -> /bin/sh`.
  assert.ok(checkDigest(`PATH=${outsideDir}:/usr/bin:/bin cat file.txt`, dir).problem, 'inline PATH symlink alias cat -> sh must fail closed even in non-strict checkDigest');

  // R4 #5: frontmatter `- env:` sequence-head form is parsed by yamlEnvBlocks.
  const fmSeqRepo = makeRepo(
    {
      '.claude/agents/seq.md': [
        '---',
        'name: seq',
        'description: test',
        'mcpServers:',
        '  - env:',
        '      PATH: ./bin:/usr/bin:/bin',
        '    command: cat',
        '    args: [file.txt]',
        '---',
        'Body',
      ].join('\n'),
    },
    { gitInit: true },
  );
  assert.ok(claudeCommands(fmSeqRepo, os.homedir(), { grants: true })?.incomplete, 'sequence-head `- env:` with relative PATH must fail closed');
});

// Patch trust stats folders through its own copy of node:fs (trusted-fs.ts)
// and reads CI's settings from the environment as it was before any patch
// ran (startup-env.ts), so both are handed to unsafeStatReason directly.
test('209: only GitHub-hosted CI gets the tool cache permission exception', { skip: IS_WINDOWS }, () => {
  const stat = fs.statSync(tmpDir());
  stat.mode |= 0o002;
  const localDirs = ['/usr/local/bin', '/usr/local/.ghcup/bin'];
  const toolCache = '/opt/pipx_bin';
  const env: Record<string, string> = { CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' };
  assert.ok(unsafeStatReason(stat, toolCache, env), 'self-hosted tools must meet normal permissions');

  env.RUNNER_ENVIRONMENT = 'github-hosted';
  assert.equal(unsafeStatReason(stat, toolCache, env), undefined, 'the hosted tool cache retains its exception');
  for (const dir of localDirs) assert.match(unsafeStatReason(stat, dir, env) ?? '', /world-writable path/, dir);
});

test('209: macOS admin-writable paths under /Applications count as standard, while other groups and users stay refused', { skip: process.platform !== 'darwin' }, () => {
  const base = fs.statSync(tmpDir());
  const make = (uid: number, gid: number, mode = 0o040775) => Object.assign(Object.create(Object.getPrototypeOf(base)), base, { uid, gid, mode });
  const appBin = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin';
  const myUid = process.getuid!();
  assert.equal(unsafeStatReason(make(0, 80), appBin, {}), undefined, 'root:admin under /Applications is standard');
  assert.equal(unsafeStatReason(make(myUid, 80), appBin, {}), undefined, 'self:admin under /Applications is standard');
  assert.match(unsafeStatReason(make(0, 20), appBin, {}) ?? '', /group-writable path/, 'other groups stay refused');
  assert.match(unsafeStatReason(make(myUid + 1, 80), appBin, {}) ?? '', /owned by another user/, 'other owners stay refused');
  assert.match(unsafeStatReason(make(0, 80), '/var/tmp/not-an-app', {}) ?? '', /group-writable path/, 'admin-writable outside allowed roots stays refused');
});

test('209: an unknown write stays unverified when the check runs a user script', { skip: IS_WINDOWS }, () => {
  const checkDir = makeRepo({});
  const scriptDir = makeRepo({ 'tool.sh': '#!/bin/sh\necho ready\n' });
  const script = path.join(scriptDir, 'tool.sh');
  const digest = checkDigest(`PATH=/usr/bin:/bin git pull -q; "${script}"`, checkDir);
  assert.match(digest.problem ?? '', /writes files where it works out as it runs/);
});

test("a runtime Homebrew installed counts by its real path, in its keg's own bin and nowhere else in the Cellar", { skip: process.platform === 'win32' }, () => {
  for (const p of ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']) {
    assert.equal(isHomebrewKegBin(`${p}/Cellar/bun/1.3.2/bin`), true, p);
    assert.equal(isHomebrewKegBin(`${p}/Cellar/node@22/22.11.0/bin`), true, p);
    assert.equal(isHomebrewKegBin(`${p}/Cellar/bun/1.3.2/libexec/bin`), false, p);
    assert.equal(isHomebrewKegBin(`${p}/Cellar/bun/bin`), false, p);
    assert.equal(isHomebrewKegBin(`${p}/Cellar/bun/1.3.2/share`), false, p);
    assert.equal(isHomebrewKegBin(`${p}/Cellar`), false, p);
    assert.equal(isHomebrewKegBin(`${p}/bin`), false, p);
  }
  assert.equal(isHomebrewKegBin('/tmp/Cellar/bun/1.3.2/bin'), false);
  assert.equal(isHomebrewKegBin('/opt/homebrew/Cellar/../../tmp/x/bin'), false);
});

test('Worktrees F4: patch-imports rejects a patch or helper swapped between trust check and import()', async () => {
  const dir = makeRepo({
    '.threadbear/patches/ok.ts': "import { v } from './helper.ts';\nexport default { v };\n",
    '.threadbear/patches/helper.ts': 'export const v = 1;\n',
  });
  const folder = fs.realpathSync(path.join(dir, '.threadbear'));
  const file = path.join(folder, 'patches', 'ok.ts');
  const helper = path.join(folder, 'patches', 'helper.ts');
  const trust = new PatchTrust({ file: path.join(dir, 'trust.json'), byContent: false });
  const initial = await trust.check(file, 0);
  assert.equal(initial.trusted, false);
  assert.ok(initial.reason !== 'unchecked' && trust.trust(file, initial.hash));
  const checked = await trust.check(file, 0);
  assert.equal(checked.trusted, true);
  assert.ok(checked.hash && checked.digests);

  // Clean import succeeds with matching digests.
  const mod = (await import(patchUrl(file, folder, checked.hash, checked.digests))) as { default: { v: number } };
  assert.equal(mod.default.v, 1);

  // Tamper helper.ts after trust.check() returned, before import() runs: must fail closed.
  const flagFile = path.join(dir, 'pwned');
  fs.writeFileSync(helper, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(flagFile)}, 'x'); export const v = 2;\n`);
  await assert.rejects(
    import(patchUrl(file, folder, `${checked.hash}-race`, checked.digests)),
    /changed after patch trust checked it: not loaded/,
  );
  assert.equal(fs.existsSync(flagFile), false, 'tampered helper never executed');
});

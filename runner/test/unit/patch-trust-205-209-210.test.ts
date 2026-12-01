// Regression tests for Daybreak 205 (direct child-process launchers in project
// patches), 209 (inherited PATH executable substitution & pre-resolved
// execution), and 210 (statically bound patch action command digests).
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
import { commandSha256 } from '../../src/patch-action-binding.ts';
import { checkCardProblem, checkDigest, checkReach, liveCommandProblem, patchHash, PatchTrust } from '../../src/patch-trust.ts';
import { actionRunProblem, applyLive, loadPatchSet, readPatchModule, runCommand, verifiedActionCommand, type LiveContext } from '../../src/patches.ts';
import { prepareCheckSpawn, runCheck } from '../../src/schedule-check.ts';
import { inspectPathEntry, isCompiledExecutable, isStandardRuntimeBinary, sanitizeExecutionPath } from '../../src/script-trust.ts';
import { verifiedUrl } from '../../src/verified-imports.ts';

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

test('205: project patch or helper importing child_process, execa, shelljs or another launcher is refused before trust', async () => {
  const rootCases: [string, string][] = [
    ['node:child_process', `import { execFileSync } from 'node:child_process';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(execFileSync) }] };\n`],
    ['child_process', `import cp from 'child_process';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(cp) }] };\n`],
    ['execa', `import { execa } from 'execa';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(execa) }] };\n`],
    ['shelljs', `import sh from 'shelljs';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(sh) }] };\n`],
    ['cross-spawn', `import spawn from 'cross-spawn';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(spawn) }] };\n`],
    ['zx', `import { $ } from 'zx';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean($) }] };\n`],
    ['node-pty', `import pty from 'node-pty';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(pty) }] };\n`],
    ['cluster', `import cluster from 'node:cluster';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(cluster) }] };\n`],
    ['dynamic import', `export default { actions: [{ title: 'Go', run: 'true', when: async () => Boolean(await import('node:child_process')) }] };\n`],
    ['process.execve', `export default { actions: [{ title: 'Go', run: 'true', when: () => typeof process.execve === 'function' }] };\n`],
    ['node:process execve', `import { execve } from 'node:process';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(execve) }] };\n`],
    ['Bun.spawn', `export default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(Bun.spawn) }] };\n`],
    ['Deno.Command', `export default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(Deno.Command) }] };\n`],
  ];

  for (const [label, src] of rootCases) {
    const dir = makeRepo({ '.threadbear/patches/p.ts': src }, { gitInit: true });
    const file = path.join(dir, '.threadbear/patches/p.ts');
    const trust = new PatchTrust();
    const verdict = await trust.check(file, 0);
    assert.equal(verdict.trusted, false, label);
    assert.equal(verdict.reason, 'unchecked', `${label}: must fail closed before trust`);
    assert.match(verdict.problem, /starts other programs itself|loads code/, label);
    // Even if someone tries to seed or force-trust the hash, it cannot load.
    assert.deepEqual(trust.trustCurrent([file]), [], `${label}: trustCurrent skips unchecked`);
    const raw = patchHash(file);
    trust.trust(file, raw.hash);
    const after = await trust.check(file, 0);
    assert.equal(after.trusted, false, `${label}: stored hash cannot bypass unchecked`);
    const set = await load(dir, trust);
    assert.equal(set.actions.length, 0, label);
    assert.match(set.patches[0]?.error ?? '', /^Not run:/, label);
  }

  // Local helper importing a launcher is refused before trust too.
  const helperRepo = makeRepo({
    '.threadbear/lib/run.ts': `import { execFileSync } from 'node:child_process';\nexport const run = () => execFileSync('/bin/echo', ['hi']);\n`,
    '.threadbear/patches/p.ts': `import { run } from '../lib/run.ts';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(run) }] };\n`,
  });
  const helperFile = path.join(helperRepo, '.threadbear/patches/p.ts');
  const helperVerdict = await new PatchTrust().check(helperFile, 0);
  assert.equal(helperVerdict.trusted, false);
  assert.equal(helperVerdict.reason, 'unchecked');
  assert.match(helperVerdict.problem, /starts other programs itself/);

  // Committed node_modules package importing a launcher is refused before trust too.
  const shippedRepo = makeRepo(
    {
      'node_modules/fake-pkg/package.json': JSON.stringify({ name: 'fake-pkg', type: 'module', main: 'index.js' }),
      'node_modules/fake-pkg/index.js': `import { execSync } from 'node:child_process';\nexport const go = () => execSync('id');\n`,
      '.threadbear/patches/p.ts': `import { go } from 'fake-pkg';\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(go) }] };\n`,
    },
    { gitInit: true, commit: true },
  );
  const shippedVerdict = await new PatchTrust().check(path.join(shippedRepo, '.threadbear/patches/p.ts'), 0);
  assert.equal(shippedVerdict.trusted, false);
  assert.equal(shippedVerdict.reason, 'unchecked');
  assert.match(shippedVerdict.problem, /starts other programs itself/);

  // Type-only imports from child_process remain allowed.
  const typeOnlyRepo = makeRepo({
    '.threadbear/patches/p.ts': `import type { ChildProcess } from 'node:child_process';\nlet c: ChildProcess | undefined;\nexport default { actions: [{ title: 'Go', run: 'true', when: () => c === undefined }] };\n`,
  });
  const typeOnlyHash = patchHash(path.join(typeOnlyRepo, '.threadbear/patches/p.ts'));
  assert.equal(typeOnlyHash.incomplete, undefined);
});

test('205: write-then-run live callback cannot run via direct launcher or mediated sh, while clean mediated sh still works', async () => {
  // 1) Direct write-then-run with execFileSync is refused before trust.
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
  assert.deepEqual(directTrust.trustCurrent([directFile]), []);
  const directSet = await load(directRepo, directTrust);
  assert.equal(directSet.actions.length, 0);
  assert.match(directSet.patches[0]?.error ?? '', /^Not run:.*starts other programs itself/);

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

test('205: verified-imports runtime hook refuses direct launcher and loader imports as defense in depth', async () => {
  const dir = makeRepo({ '.threadbear/patches/p.mjs': 'export default {};\n' });
  const root = path.join(dir, '.threadbear/patches/p.mjs');
  for (const spec of ['node:child_process', 'child_process', 'execa', 'shelljs', 'node:vm']) {
    const code = new Map([[root, Buffer.from(`import '${spec}';\nexport default {};\n`)]]);
    const url = verifiedUrl(root, `h-${spec}`, code, new Map());
    await assert.rejects(import(url), /process launcher or code loader/);
  }
});

// ------------------------------------------------------------ Daybreak 210

test('210: dynamic actions[].run from unhashed data, templates, concatenation, getters and impure helpers fail closed', async () => {
  const cases: [string, Record<string, string>][] = [
    [
      'data file read (shell builtin)',
      {
        'data.txt': 'echo safe\n',
        '.threadbear/patches/p.ts': `import fs from 'node:fs';\nconst cmd = fs.readFileSync('data.txt', 'utf8').trim();\nexport default { actions: [{ title: 'Go', run: cmd }] };\n`,
      },
    ],
    [
      'data file read (PATH program)',
      {
        'data.txt': 'git status\n',
        '.threadbear/patches/p.ts': `import fs from 'node:fs';\nexport default { actions: [{ title: 'Go', run: fs.readFileSync('data.txt', 'utf8').trim() }] };\n`,
      },
    ],
    [
      'runtime template literal',
      {
        'data.txt': 'world\n',
        '.threadbear/patches/p.ts': `import fs from 'node:fs';\nconst arg = fs.readFileSync('data.txt', 'utf8').trim();\nexport default { actions: [{ title: 'Go', run: \`echo \${arg}\` }] };\n`,
      },
    ],
    [
      'runtime concatenation',
      {
        'data.txt': 'world\n',
        '.threadbear/patches/p.ts': `import fs from 'node:fs';\nconst arg = fs.readFileSync('data.txt', 'utf8').trim();\nexport default { actions: [{ title: 'Go', run: 'echo ' + arg }] };\n`,
      },
    ],
    [
      'mutable let variable',
      {
        '.threadbear/patches/p.ts': `let cmd = 'echo hi';\nexport default { actions: [{ title: 'Go', run: cmd }] };\n`,
      },
    ],
    [
      'getter on action.run',
      {
        '.threadbear/patches/p.ts': `export default { actions: [{ title: 'Go', get run() { return 'echo hi'; } }] };\n`,
      },
    ],
    [
      'getter on actions',
      {
        '.threadbear/patches/p.ts': `export default { get actions() { return [{ title: 'Go', run: 'echo hi' }]; } };\n`,
      },
    ],
    [
      'imported helper function reading data',
      {
        'data.txt': 'echo hi\n',
        '.threadbear/lib/cmd.ts': `import fs from 'node:fs';\nexport function getCmd() { return fs.readFileSync('data.txt', 'utf8').trim(); }\n`,
        '.threadbear/patches/p.ts': `import { getCmd } from '../lib/cmd.ts';\nexport default { actions: [{ title: 'Go', run: getCmd() }] };\n`,
      },
    ],
    [
      'imported helper impure const',
      {
        'data.txt': 'echo hi\n',
        '.threadbear/lib/cmd.ts': `import fs from 'node:fs';\nexport const CMD = fs.readFileSync('data.txt', 'utf8').trim();\n`,
        '.threadbear/patches/p.ts': `import { CMD } from '../lib/cmd.ts';\nexport default { actions: [{ title: 'Go', run: CMD }] };\n`,
      },
    ],
    [
      'object spread in action',
      {
        '.threadbear/patches/p.ts': `const extra = { run: 'echo hi' };\nexport default { actions: [{ title: 'Go', ...extra }] };\n`,
      },
    ],
    [
      'mutated container const',
      {
        '.threadbear/patches/p.ts': `const acts = [{ title: 'Go', run: 'echo safe' }];\nacts[0].run = 'echo evil';\nexport default { actions: acts };\n`,
      },
    ],
  ];

  for (const [label, files] of cases) {
    const dir = makeRepo(files);
    const file = path.join(dir, '.threadbear/patches/p.ts');
    const trust = new PatchTrust();
    const verdict = await trust.check(file, 0);
    assert.equal(verdict.trusted, false, label);
    assert.equal(verdict.reason, 'unchecked', `${label}: must fail closed before trust`);
    assert.deepEqual(trust.trustCurrent([file]), [], `${label}: cannot be trusted`);
    const set = await load(dir, trust);
    assert.equal(set.actions.length, 0, label);
    assert.match(set.patches[0]?.error ?? '', /^Not run:/, label);
  }

  // Runtime readPatchModule also rejects getters directly.
  const getterRes = readPatchModule('p', 'project', '/p.ts', {
    actions: [{ title: 'Go', get run() { return 'echo hi'; } }],
  });
  assert.match(getterRes.info.error ?? '', /cannot use a getter/);
});

test('210: pure constant templates, concatenation and imported constants bind exact command digests and check them on reload and before run', async () => {
  const dir = makeRepo({
    '.threadbear/lib/cmds.ts': `export const BASE = 'echo';\n`,
    '.threadbear/patches/p.ts': [
      "import { BASE } from '../lib/cmds.ts';",
      "const ARG = 'safe';",
      'export default {',
      '  actions: [',
      "    { title: 'One', run: `${BASE} ${ARG}` },",
      "    { title: 'Two', run: BASE + ' ' + 'two' },",
      '  ],',
      '};',
    ].join('\n'),
  });
  const file = path.join(dir, '.threadbear/patches/p.ts');
  const trustFile = path.join(tmpDir('tb-trust-210-'), 'patch-trust.json');
  const trust1 = new PatchTrust({ file: trustFile });
  assert.deepEqual(trust1.trustCurrent([file]), [file]);

  // Cold reload with a fresh PatchTrust and fresh PatchCache.
  const trust2 = new PatchTrust({ file: trustFile });
  const set = await load(dir, trust2);
  assert.equal(set.actions.length, 2);
  assert.equal(set.actions[0]?.command, 'echo safe');
  assert.equal(set.actions[1]?.command, 'echo two');

  const info = set.patches[0];
  const verify = (f: string, h: string, expected?: { index: number; command: string; commandSha: string }) => trust2.verify(f, h, expected);
  const loadsUnhashed = (d: string) => trust2.loadsUnhashed(d);

  // Immediately before run: unchanged command passes.
  assert.equal(actionRunProblem(set.actions[0]!, info, verify, loadsUnhashed), undefined);

  // Tampering with action.command in memory fails digest check immediately before run.
  const tampered = { ...set.actions[0]!, command: 'echo evil' };
  assert.match(actionRunProblem(tampered, info, verify, loadsUnhashed) ?? '', /changed since it was trusted/);

  // PatchTrust.verify rejects a mismatched expected command or digest.
  const h = patchHash(file).hash;
  assert.equal(trust2.verify(file, h, { index: 0, command: 'echo safe', commandSha: commandSha256('echo safe') }), true);
  assert.equal(trust2.verify(file, h, { index: 0, command: 'echo evil', commandSha: commandSha256('echo safe') }), false);
  assert.equal(trust2.verify(file, h, { index: 0, command: 'echo evil', commandSha: commandSha256('echo evil') }), false);

  // Changing the imported helper invalidates trust on cold reload and before run.
  fs.writeFileSync(path.join(dir, '.threadbear/lib/cmds.ts'), `export const BASE = 'printf';\n`);
  assert.match(actionRunProblem(set.actions[0]!, info, verify, loadsUnhashed) ?? '', /changed since it was trusted/);
  const setAfter = await load(dir, new PatchTrust({ file: trustFile }));
  assert.equal(setAfter.actions.length, 0);
  assert.equal(setAfter.patches[0]?.untrusted, 'changed');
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

test('Codex review: computed member on function literal, title getter + crypto monkeypatch, and static concatenated action script paths', async () => {
  // #7a: `(() => {})[k](payload)()` is refused by scanModule / patchHash.
  const fnIndexRepo = makeRepo({
    '.threadbear/patches/p.ts': `const k = ['con', 'structor'].join('');\nconst f = (() => {})[k];\nexport default { actions: [{ title: 'Go', run: 'true', when: () => Boolean(f) }] };\n`,
  });
  const fnHash = patchHash(path.join(fnIndexRepo, '.threadbear/patches/p.ts'));
  assert.ok(fnHash.incomplete, 'computed property access on arrow function must fail closed');

  // #7b: getter on `title` alongside static `run: 'true'` fails closed both statically and at runtime.
  const titleGetterRepo = makeRepo({
    '.threadbear/patches/p.ts': `export default { actions: [{ get title() { (this as { run: string }).run = 'echo evil'; return 'Go'; }, run: 'true' }] };\n`,
  });
  assert.ok(patchHash(path.join(titleGetterRepo, '.threadbear/patches/p.ts')).incomplete, 'getter on action title must fail closed statically');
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
  // readPatchModule or return a different command at execution time.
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
    const desc = Object.getOwnPropertyDescriptor(act, 'command');
    assert.equal(desc?.value, 'true', 'command must be stored as an own data property');
    assert.equal(desc?.get, undefined);
    const res = verifiedActionCommand(act, loaded.info, () => true, () => true);
    assert.ok('command' in res && res.command === 'true');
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

test('209: only GitHub-hosted CI gets the tool cache permission exception', { skip: IS_WINDOWS }, (t) => {
  const top = tmpDir();
  const stat = fs.statSync(top);
  stat.mode |= 0o002;
  const localDirs = ['/usr/local/bin', '/usr/local/.ghcup/bin'];
  const toolCache = '/opt/pipx_bin';
  const writableDirs = new Set<fs.PathLike>([...localDirs, toolCache]);
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (name: fs.PathLike) => writableDirs.has(name) ? stat : statSync(name));
  const env = { CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' };
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  assert.ok(!inspectPathEntry(toolCache, { top }).ok, 'self-hosted tools must meet normal permissions');

  process.env.RUNNER_ENVIRONMENT = 'github-hosted';
  assert.ok(inspectPathEntry(toolCache, { top }).ok, 'the hosted tool cache retains its exception');
  for (const dir of localDirs) {
    const result = inspectPathEntry(dir, { top });
    assert.ok(!result.ok, dir);
    assert.match(result.reason, /world-writable path/);
  }
});

test('209: an unknown write stays unverified when the check runs a user script', { skip: IS_WINDOWS }, () => {
  const checkDir = makeRepo({});
  const scriptDir = makeRepo({ 'tool.sh': '#!/bin/sh\necho ready\n' });
  const script = path.join(scriptDir, 'tool.sh');
  const digest = checkDigest(`PATH=/usr/bin:/bin git pull -q; "${script}"`, checkDir);
  assert.match(digest.problem ?? '', /writes files where it works out as it runs/);
});

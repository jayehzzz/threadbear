import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { ProcessRegistry, approxStartTime, descendantStartedSince, etimeSeconds, followUpKillDue, groupAlive, hasExited, groupSpawner, killGroup, ownStartTime, pidExists, processInfo, sameStart, sameStartTime, startOf } from '../../src/proc.ts';
import { acquireLock, isLockHeld } from '../../src/lock.ts';
import { nullLogger } from '../../src/log.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { IS_WINDOWS, NO_SIGNALS_ON_WINDOWS, onlyOnWindows, skipOnWindows, withoutPowerShell } from '../helpers/platform.ts';
import { pathToFileURL } from 'node:url';

const RUNNER_DIR = path.join(import.meta.dirname, '..', '..');

// A detached process (its own group). With ignoreTerm, SIGTERM does nothing.
// Windows has no groups and no SIGTERM to ignore (it ends the process
// outright), so a node child that waits stands in there. It resolves once the
// child says it's ready, so its trap is set: a fixed 200 ms wasn't always
// enough on a loaded box, and a SIGTERM before the trap ends it at once. Its
// sleep outlasts any test (they kill it), so a slow run never sees it end
// by itself (a fork at load ~386 took minutes over these).
async function group(ignoreTerm = false): Promise<ChildProcess> {
  // exec, not a fork: a group killed just after "ready" could miss a sleep
  // bash was still forking, which then ran on by itself.
  const script = `${ignoreTerm ? 'trap "" TERM; ' : ''}echo ready; exec sleep 3600`;
  const c = IS_WINDOWS
    ? spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
    : spawn('/bin/bash', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  c.unref();
  await new Promise((r) => c.stdout!.once('data', r));
  c.stdout!.destroy();
  return c;
}

async function until(fn: () => boolean, ms = PATIENCE_MS): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

// On Linux ps's lstart is the boot time plus the process's age, and the boot
// time moves when the clock is stepped (WSL, 17 Nov), so records there also
// keep the boot id and /proc's start ticks, which don't. lstart stays in them
// for older releases, and records older runners wrote still match.
test("a process's recorded start doesn't depend on the clock, and older records still match", skipOnWindows("lstart is ps's, and Windows records its own start time"), () => {
  const info = processInfo(process.pid)!;
  const ps = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim().replace(/\s+/g, ' ');
  assert.equal(info.lstart, ps, 'lstart is still what older releases compare');
  if (process.platform === 'linux') {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    assert.equal(info.started, `${boot}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`);
    // A clock step moves lstart but not started: still the same process.
    assert.equal(sameStart({ lstart: 'Mon Jan 1 00:00:00 2001', started: info.started }, info), true);
    // Same ticks in another boot is another process.
    assert.equal(sameStart({ lstart: ps, started: `other-boot:${info.started!.split(':').pop()}` }, info), false);
  } else {
    const utc = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } }).trim().replace(/\s+/g, ' ');
    assert.equal(info.started, `utc:${Date.parse(`${utc} UTC`) / 1000}`);
  }
  assert.deepEqual(startOf(info), info.started ? { lstart: ps, started: info.started } : { lstart: ps });
  assert.equal(sameStart(startOf(info), info), true);
  assert.equal(sameStart({ lstart: ps }, info), true, 'a record an older runner wrote');
  assert.equal(sameStart({ lstart: 'Mon Jan 1 00:00:00 2001' }, info), false);
  assert.equal(sameStart({}, info), false);
  assert.equal(sameStart({ lstart: ps }, null), false);
});

// macOS's lstart is in the Mac's time zone: Perth to Sydney on 6 Dec 2026
// made every thread's CLI look recycled and every tb call failed. started
// there is the UTC start, so a record matches whatever zone either side was
// read in, and a record an older runner wrote with lstart alone still
// matches at a real UTC offset.
const SKIP_TZ = IS_WINDOWS || process.platform === 'linux' ? 'started is /proc\'s on Linux, and Windows records its own start time' : false;
const psIn = (tz: string) => execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: tz } }).trim().replace(/\s+/g, ' ');
const infoIn = (tz: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `import { processInfo } from ${JSON.stringify(pathToFileURL(path.join(RUNNER_DIR, 'src', 'proc.ts')).href)}; console.log(JSON.stringify(processInfo(${process.pid})))`], { encoding: 'utf8', env: { ...process.env, TZ: tz } }));

test("a process's recorded start doesn't change with the Mac's time zone", { skip: SKIP_TZ }, () => {
  const perth = infoIn('Australia/Perth');
  const sydney = infoIn('Australia/Sydney');
  assert.equal(perth.lstart, psIn('Australia/Perth'), 'lstart is still local, for older releases');
  assert.notEqual(perth.lstart, sydney.lstart);
  assert.match(perth.started, /^utc:\d+$/);
  assert.equal(perth.started, sydney.started);
  assert.equal(sameStart(startOf(perth), sydney), true, 'recorded in Perth, read in Sydney');
  assert.equal(sameStart({ lstart: sydney.lstart, started: 'utc:1' }, sydney), false, 'a utc: record is checked on that alone');
  // An odd TZ in the runner's environment (not a quarter hour off UTC):
  // the two readings never agree, so the local one stands alone as before,
  // never null (which the sweep would take for the group's leader gone).
  const odd = infoIn('<+0020>-00:20');
  assert.equal(odd.lstart, psIn('<+0020>-00:20'));
  assert.equal(odd.started, undefined);
  assert.equal(sameStart(startOf(perth), odd), false, 'a utc: record read without utc: falls back to lstart, as an older runner would');
});

test('a record an older runner wrote in local time still matches, at a real UTC offset', { skip: SKIP_TZ }, () => {
  const info = infoIn('Australia/Sydney');
  const at = Number(info.started.slice(4));
  // When the runner noted it, seconds after the spawn.
  const noted = (seconds = 0) => new Date((at + seconds) * 1000 + 300).toISOString();
  for (const tz of ['Australia/Perth', 'Australia/Sydney', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Kiritimati', 'Etc/GMT+12']) {
    assert.equal(sameStart({ lstart: psIn(tz), startedAt: noted() }, info), true, `a CLI's entry written in ${tz}`);
  }
  const shifted = (seconds: number) => {
    const d = new Date((at + seconds) * 1000);
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.toUTCString().slice(0, 3)} ${mon} ${d.getUTCDate()} ${d.toISOString().slice(11, 19)} ${d.getUTCFullYear()}`;
  };
  const entry = (seconds: number, after = 0) => sameStart({ lstart: shifted(seconds), startedAt: noted(after) }, info);
  assert.equal(entry(8 * 3600), true, '+8');
  assert.equal(entry(5 * 3600 + 45 * 60), true, '+5:45');
  assert.equal(entry(14 * 3600), true, '+14');
  assert.equal(entry(-12 * 3600), true, '-12');
  assert.equal(entry(8 * 3600 + 1), false, 'a second out');
  assert.equal(entry(8 * 3600 + 7 * 60), false, 'not a quarter hour');
  assert.equal(entry(14 * 3600 + 900), false, 'past +14');
  assert.equal(entry(-12 * 3600 - 900), false, 'past -12');
  // A recycled pid: this process started an hour after the entry was noted,
  // whether its local time differs or (after a DST change) is the same.
  assert.equal(entry(8 * 3600, -3600), false);
  assert.equal(sameStart({ lstart: info.lstart, startedAt: noted(-3600) }, info), false, 'the same local time an hour later');
  assert.equal(sameStart({ lstart: shifted(8 * 3600), started: 'boot:1', startedAt: noted() }, info), false, 'a record with started of its own');
  // A tool group has no startedAt, and the sweep kills what matches: exact only.
  assert.equal(sameStart({ lstart: info.lstart }, info), true);
  assert.equal(sameStart({ lstart: shifted(8 * 3600) }, info), false);
  // The runner lock opts in to any real offset.
  assert.equal(sameStart({ lstart: shifted(8 * 3600) }, info, true), true);
  assert.equal(sameStart({ lstart: shifted(8 * 3600 + 7 * 60) }, info, true), false);
});

test("an older runner's lock written in another time zone still holds, for a runner only", { skip: SKIP_TZ }, async () => {
  const run = tmpDir();
  // A stand-in runner: its command line names main.ts, as a runner's does.
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'main.ts'], { stdio: 'ignore' });
  try {
    assert.ok(await until(() => Boolean(processInfo(holder.pid!)?.command.includes('main.ts'))), 'the stand-in started');
    const kiritimati = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(holder.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'Pacific/Kiritimati' } }).trim().replace(/\s+/g, ' ');
    fs.writeFileSync(path.join(run, 'runner.pid'), JSON.stringify({ pid: holder.pid, lstart: kiritimati }));
    assert.equal(isLockHeld(run), true, 'a runner whose lock was written at +14');
    // The same kind of record on a process that isn't a runner (a recycled pid) needs an exact match.
    fs.writeFileSync(path.join(run, 'runner.pid'), JSON.stringify({ pid: process.pid, lstart: psIn('Pacific/Kiritimati') }));
    assert.equal(isLockHeld(run), psIn('Pacific/Kiritimati') === processInfo(process.pid)!.lstart);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('the startup sweep waits until old groups are gone, and leaves a recycled pid alone', async () => {
  const run = tmpDir();
  const stubborn = await group(true);
  const other = await group();
  try {
    const entries = [
      { pid: stubborn.pid, command: '/bin/bash', startedAt: new Date().toISOString(), lstart: processInfo(stubborn.pid!)!.lstart, groups: [] },
      // Same pid as something alive, but it started at another time: a recycled pid.
      { pid: other.pid, command: '/bin/bash', startedAt: new Date().toISOString(), lstart: 'Mon Jan  1 00:00:00 2001', groups: [] },
    ];
    fs.writeFileSync(path.join(run, 'children.json'), JSON.stringify(entries));
    const reg = new ProcessRegistry(run, nullLogger);
    const t0 = Date.now();
    assert.equal(await reg.sweepOrphans(300), 1);
    assert.equal(groupAlive(stubborn.pid!), false, 'gone by the time the sweep returns');
    if (!IS_WINDOWS) assert.ok(Date.now() - t0 >= 300, 'it ignored SIGTERM, so it took a SIGKILL');
    assert.equal(groupAlive(other.pid!), true, 'the recycled pid was not touched');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'children.json'), 'utf8')), []);
  } finally {
    killGroup(stubborn.pid!, 'SIGKILL');
    killGroup(other.pid!, 'SIGKILL');
  }
});

test("a CLI that dies hard has its tool commands' process groups stopped too", NO_SIGNALS_ON_WINDOWS, async () => {
  const run = tmpDir();
  const reg = new ProcessRegistry(run, nullLogger);
  const spawnCli = groupSpawner(reg, nullLogger, () => {});
  // A stand-in CLI that runs a "tool command" in a group of its own, as
  // Claude Code's Bash tool does.
  const script = `const c = require('node:child_process').spawn('/bin/sleep', ['3600'], { detached: true, stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);`;
  const cli = spawnCli({ command: process.execPath, args: ['-e', script], cwd: run, env: process.env, signal: new AbortController().signal } as any) as unknown as ChildProcess;
  const toolPid = await new Promise<number>((resolve) => cli.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
  try {
    await reg.scan();
    assert.deepEqual(reg.toolGroups(cli.pid!), [toolPid]);
    const saved = JSON.parse(fs.readFileSync(path.join(run, 'children.json'), 'utf8'));
    assert.equal(saved[0].groups[0].pgid, toolPid, 'recorded for a runner restart too');
    process.kill(cli.pid!, 'SIGKILL');
    assert.ok(await until(() => !groupAlive(toolPid)), 'the tool command was stopped');
    assert.deepEqual(reg.pids(), []);
  } finally {
    killGroup(toolPid, 'SIGKILL');
    killGroup(cli.pid!, 'SIGKILL');
  }
});

test('only one runner holds the data dir lock; a dead or recycled holder is taken over', async () => {
  const run = tmpDir();
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireLock } from ${JSON.stringify(pathToFileURL(path.join(RUNNER_DIR, 'src', 'lock.ts')).href)}; acquireLock(process.argv[1]); console.log('held'); setInterval(() => {}, 1000);`, run], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => holder.stdout!.once('data', r));
    const second = acquireLock(run);
    assert.deepEqual(second, { heldBy: holder.pid });
    holder.kill('SIGKILL');
    await new Promise((r) => holder.once('exit', r));
    const mine = acquireLock(run);
    assert.ok('release' in mine, 'a dead holder is taken over');
    mine.release();
    assert.equal(fs.existsSync(path.join(run, 'runner.pid')), false);
    // A live pid that started at a different time isn't the old runner.
    fs.writeFileSync(path.join(run, 'runner.pid'), JSON.stringify({ pid: process.ppid, lstart: 'Mon Jan  1 00:00:00 2001' }));
    const again = acquireLock(run);
    assert.ok('release' in again);
    again.release();
  } finally {
    holder.kill('SIGKILL');
  }
});

test('a lock with no start time still counts while a runner under launch.mjs holds it', async () => {
  const run = tmpDir();
  // A release runs as `node <home>/runner/launch.mjs`, not main.ts.
  const script = path.join(tmpDir(), 'launch.mjs');
  fs.writeFileSync(script, "console.log('up'); setInterval(() => {}, 1000);\n");
  const holder = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => holder.stdout!.once('data', r));
    fs.writeFileSync(path.join(run, 'runner.pid'), JSON.stringify({ pid: holder.pid, lstart: '' }));
    assert.deepEqual(acquireLock(run), { heldBy: holder.pid });
  } finally {
    holder.kill('SIGKILL');
  }
});

// Takes the lock in a child process and says what happened. With
// `powershell: false` the child can't run PowerShell, so on Windows it can't
// read start times (the way policy, AppLocker or a timeout under load stop it).
// A child that got the lock keeps it until it is killed.
async function takeLock(run: string, powershell: boolean): Promise<{ result: string; proc: ChildProcess }> {
  const code = `import { acquireLock } from ${JSON.stringify(pathToFileURL(path.join(RUNNER_DIR, 'src', 'lock.ts')).href)}; const l = acquireLock(process.argv[1]); console.log('heldBy' in l ? 'heldBy ' + l.heldBy : 'acquired'); if ('heldBy' in l) process.exit(0); setInterval(() => {}, 1000);`;
  const proc = spawn(process.execPath, ['--input-type=module', '-e', code, run], { stdio: ['ignore', 'pipe', 'inherit'], env: powershell ? process.env : withoutPowerShell() });
  const result = await new Promise<string>((resolve) => {
    proc.stdout!.once('data', (d) => resolve(String(d).trim()));
    proc.once('exit', (code) => resolve(`exited ${code}`));
  });
  return { result, proc };
}

const WITH_AND_WITHOUT = [true, false];

for (const holderHasPowerShell of WITH_AND_WITHOUT) {
  for (const checkerHasPowerShell of WITH_AND_WITHOUT) {
    test(
      `a second runner is refused whether or not PowerShell can be run (holder ${holderHasPowerShell ? 'with' : 'without'}, second ${checkerHasPowerShell ? 'with' : 'without'})`,
      onlyOnWindows('Only Windows reads start times through PowerShell'),
      async () => {
        const run = tmpDir();
        const first = await takeLock(run, holderHasPowerShell);
        let second: { result: string; proc: ChildProcess } | undefined;
        try {
          assert.equal(first.result, 'acquired');
          second = await takeLock(run, checkerHasPowerShell);
          assert.equal(second.result, `heldBy ${first.proc.pid}`);
        } finally {
          second?.proc.kill('SIGKILL');
          first.proc.kill('SIGKILL');
        }
      },
    );
  }
}

test('a holder that is gone is taken over even when PowerShell can not be run', onlyOnWindows('Only Windows reads start times through PowerShell'), async () => {
  const run = tmpDir();
  const first = await takeLock(run, false);
  assert.equal(first.result, 'acquired');
  first.proc.kill('SIGKILL');
  await new Promise((r) => first.proc.once('exit', r));
  const second = await takeLock(run, false);
  try {
    assert.equal(second.result, 'acquired');
  } finally {
    second.proc.kill('SIGKILL');
  }
});

const READS_START_TIMES = onlyOnWindows('Only Windows reads start times through PowerShell');

test('a start time worked out in-process is close to the one the system reports, and a different one is not the same process', READS_START_TIMES, () => {
  const real = processInfo(process.pid)!.lstart;
  assert.match(ownStartTime(), /^~\d+$/);
  assert.ok(sameStartTime(ownStartTime(), real), 'the estimate matches this process');
  assert.ok(sameStartTime(real, real));
  const hourAgo = approxStartTime(Date.now() - 3_600_000);
  assert.equal(sameStartTime(hourAgo, real), false, 'a process an hour older is another one');
  assert.equal(sameStartTime(approxStartTime(Date.now() + 60_000), real), false);
  // A real reading is never matched loosely, and junk matches nothing.
  assert.equal(sameStartTime(String(BigInt(real) + 1n), real), false);
  assert.equal(sameStartTime('Mon Jan  1 00:00:00 2001', real), false);
  assert.equal(sameStartTime('', real), false);
  assert.equal(sameStartTime('~12abc', real), false);
});

test('pidExists says whether a process is there without touching it', () => {
  assert.equal(pidExists(process.pid), true);
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return new Promise<void>((resolve) =>
    gone.once('exit', () => {
      assert.equal(pidExists(gone.pid!), false);
      resolve();
    }),
  );
});

test('a lock whose estimated start time is far from the live process it names is taken over', READS_START_TIMES, () => {
  const run = tmpDir();
  fs.writeFileSync(path.join(run, 'runner.pid'), JSON.stringify({ pid: process.ppid, lstart: approxStartTime(Date.now() - 86_400_000) }));
  const taken = acquireLock(run);
  assert.ok('release' in taken, 'another program now has that pid');
  taken.release();
});

test('a runner that could not read its start time still leaves one in the lock', READS_START_TIMES, async () => {
  const run = tmpDir();
  const first = await takeLock(run, false);
  try {
    assert.equal(first.result, 'acquired');
    const held = JSON.parse(fs.readFileSync(path.join(run, 'runner.pid'), 'utf8')) as { pid: number; lstart: string };
    assert.equal(held.pid, first.proc.pid);
    assert.match(held.lstart, /^~\d+$/);
    assert.ok(sameStartTime(held.lstart, processInfo(first.proc.pid!)!.lstart), 'it is the start time the system gives that process');
  } finally {
    first.proc.kill('SIGKILL');
  }
});

test("a CLI added while PowerShell can't be run is recorded with a start time, and the next runner's sweep still stops it and leaves a reused pid alone", READS_START_TIMES, async () => {
  const run = tmpDir();
  const cli = await group();
  const bystander = await group();
  const was = process.env.PATH;
  try {
    // PowerShell can't be run for the duration of the add only.
    const noPs = withoutPowerShell();
    const key = Object.keys(noPs).find((k) => k.toLowerCase() === 'path')!;
    process.env[key] = noPs[key];
    if (noPs.THREADBEAR_NO_POWERSHELL) process.env.THREADBEAR_NO_POWERSHELL = noPs.THREADBEAR_NO_POWERSHELL;
    const reg = new ProcessRegistry(run, nullLogger);
    try {
      reg.add(cli.pid!, process.execPath);
    } finally {
      process.env[key] = was;
      delete process.env.THREADBEAR_NO_POWERSHELL;
    }
    const saved = JSON.parse(fs.readFileSync(path.join(run, 'children.json'), 'utf8')) as { pid: number; lstart?: string }[];
    assert.match(saved[0].lstart ?? '', /^~\d+$/, 'the entry kept a start time');
    // Another live process's pid with a start time of the same kind but far off: not ours.
    saved.push({ pid: bystander.pid!, lstart: approxStartTime(Date.now() - 86_400_000) } as never);
    fs.writeFileSync(path.join(run, 'children.json'), JSON.stringify(saved));
    const next = new ProcessRegistry(run, nullLogger);
    assert.equal(await next.sweepOrphans(300), 1);
    assert.equal(groupAlive(cli.pid!), false, 'the CLI the first runner left was stopped');
    assert.equal(groupAlive(bystander.pid!), true, 'the reused pid was not touched');
  } finally {
    process.env.PATH = was;
    killGroup(cli.pid!, 'SIGKILL');
    killGroup(bystander.pid!, 'SIGKILL');
  }
});

test('the SIGKILL that follows a SIGTERM is skipped on Windows once the process has exited, and sent on a Mac whatever its exit', async () => {
  const live = await group();
  try {
    assert.equal(followUpKillDue(live.pid!, false), true, 'a group that is there and not seen to exit is killed');
    // On a Mac the group is what counts: a CLI that exited with a code after SIGTERM can
    // leave a member that ignored it, and the SIGKILL still has to reach that.
    assert.equal(followUpKillDue(live.pid!, true), !IS_WINDOWS, 'an exited process: the pid may be someone else\'s on Windows');
    assert.equal(hasExited({ exitCode: null, signalCode: null }), false);
    assert.equal(hasExited({ exitCode: 0, signalCode: null }), true);
    assert.equal(hasExited({ exitCode: null, signalCode: 'SIGTERM' }), true);
  } finally {
    killGroup(live.pid!, 'SIGKILL');
  }
  // A killed process is a zombie until node reaps it, and a zombie still counts as a group.
  assert.ok(await until(() => !groupAlive(live.pid!)), 'the group is gone');
  assert.equal(followUpKillDue(live.pid!, false), false, 'nothing there, nothing to kill');
});

test('a member of a CLI\'s group that ignores SIGTERM is still killed when the CLI exits cleanly on SIGTERM', NO_SIGNALS_ON_WINDOWS, async () => {
  const run = tmpDir();
  const spawnCli = groupSpawner(new ProcessRegistry(run, nullLogger), nullLogger, () => {});
  // A stand-in CLI that exits with a code on SIGTERM, with a program in its group that ignores it.
  // The pid is printed only once the program has said its trap is set (echo ready): a SIGTERM
  // that arrives before the trap would end it, which a slow macOS runner showed.
  const script = `const c = require('node:child_process').spawn('/bin/sh', ['-c', 'trap "" TERM; echo ready; exec sleep 3600'], { stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => console.log(c.pid)); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);`;
  const abort = new AbortController();
  const cli = spawnCli({ command: process.execPath, args: ['-e', script], cwd: run, env: process.env, signal: abort.signal } as any) as unknown as ChildProcess;
  const straggler = await new Promise<number>((resolve) => cli.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
  try {
    abort.abort();
    await new Promise((r) => cli.once('exit', r));
    assert.equal(cli.exitCode, 0, 'the CLI went on SIGTERM, with a code');
    assert.equal(groupAlive(cli.pid!), true, 'the straggler holds the group');
    // Waits on the group, not a fixed 8 s: the 3 s timer and the reap both run late under load.
    assert.ok(await until(() => !groupAlive(cli.pid!)), 'the SIGKILL 3 s on reached it');
  } finally {
    killGroup(cli.pid!, 'SIGKILL');
    try {
      process.kill(straggler, 'SIGKILL');
    } catch {
      // gone
    }
  }
});


test('writable foreign process files never authorize RPC callers', async () => {
  const run = tmpDir();
  const registry = new ProcessRegistry(run, nullLogger);
  const entry = { pid: process.pid, command: 'main.ts', startedAt: new Date().toISOString(), threadId: 'victim', ...startOf(processInfo(process.pid)!) };
  for (const e of [entry, { ...entry, lstart: undefined, started: undefined }]) {
    fs.writeFileSync(path.join(run, 'children-123.json'), JSON.stringify([e]));
    assert.equal(await registry.threadOfPid(process.pid), undefined);
  }
  registry.foreignEntries = async () => [entry];
  assert.equal(await registry.threadOfPid(process.pid), 'victim', 'live authenticated peer entries still place the CLI');
  registry.foreignEntries = async () => [{ ...entry, lstart: undefined, started: undefined }];
  assert.equal(await registry.threadOfPid(process.pid), undefined, 'missing start identity fails closed');
});


test('exited foreign CLI entries cannot shadow a recycled PID but still name their live job', async () => {
  const registry = new ProcessRegistry(tmpDir(), nullLogger);
  registry.foreignEntries = async () => [{ pid: process.pid, command: 'node', startedAt: '', lstart: 'old-start', threadId: 'old', job: 'job-old', exited: true }];
  assert.equal(await registry.threadOfPid(process.pid), undefined);
  assert.equal(await registry.threadOfJob('job-old'), 'old');
  registry.foreignEntries = async () => [
    { pid: process.pid, command: 'node', startedAt: '', lstart: 'old-start', threadId: 'old' },
    { pid: process.pid, command: 'node', startedAt: '', ...startOf(processInfo(process.pid)!), threadId: 'current' },
  ];
  assert.equal(await registry.threadOfPid(process.pid), 'current');
});

test('a stale or cold foreign PID cache gets one authenticated refresh before deciding', async () => {
  const registry = new ProcessRegistry(tmpDir(), nullLogger);
  const current = { pid: process.pid, command: 'node', startedAt: '', ...startOf(processInfo(process.pid)!), threadId: 'current' };
  for (const cold of [false, true]) {
    const calls: (boolean | undefined)[] = [];
    registry.foreignEntries = async (fresh) => {
      calls.push(fresh);
      return fresh ? [current] : cold ? [] : [{ ...current, threadId: 'old', lstart: 'old-start', started: undefined }];
    };
    assert.equal(await registry.threadOfPid(process.pid), 'current');
    assert.deepEqual(calls, [false, true]);
  }
  registry.foreignEntries = async (fresh) => fresh ? [] : [{ ...current, lstart: 'old-start', started: undefined }];
  assert.equal(await registry.threadOfPid(process.pid), undefined, 'an exited drain entry no longer rejects a recycled unrelated PID');
});

test('the process-registry key: one per home, a leftover temporary link is swept, a foreign hard link is refused', async () => {
  const { readRegistryKey, paths } = await import('../../src/config.ts');
  const home = tmpDir();
  const key = readRegistryKey(home);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(readRegistryKey(home), key, 'a second runner reads the same key');
  const file = path.join(paths.secrets(home), 'process-registry-key');
  // A runner stopped between linking its temporary file and removing it.
  fs.linkSync(file, path.join(paths.secrets(home), 'process-registry-key.123.abc'));
  assert.equal(readRegistryKey(home), key);
  assert.equal(fs.statSync(file).nlink, 1);
  // A hard link anywhere else keeps it readable outside secrets/.
  const outside = path.join(tmpDir(), 'stolen');
  fs.linkSync(file, outside);
  assert.throws(() => readRegistryKey(home), /signing-key file/);
});

test('etimeSeconds reads ps etime in every width', () => {
  assert.equal(etimeSeconds('00:07'), 7);
  assert.equal(etimeSeconds('12:34'), 754);
  assert.equal(etimeSeconds('01:02:03'), 3723);
  assert.equal(etimeSeconds('2-01:02:03'), 2 * 86_400 + 3723);
  assert.equal(etimeSeconds(' 1-00:00:00 '), 86_400);
  assert.equal(etimeSeconds('nope'), undefined);
});

test('descendantStartedSince sees a command started since below the agent or in its noted groups, not an older one', { skip: process.platform === 'win32' }, async () => {
  // A stand-in agent whose only child is a sleep, and a worker in a group of
  // its own that isn't below it (as a shell's worker left to launchd is).
  // Their sleeps outlast the test (killed below): at 30 s, a loaded box's
  // slow ps calls let them end first, and the checks then saw nothing.
  const agent = spawn('/bin/sh', ['-c', 'sleep 3600 & wait'], { detached: true, stdio: 'ignore' });
  const worker = spawn('/bin/sleep', ['3600'], { detached: true, stdio: 'ignore' });
  try {
    const since = Date.now() - 60_000;
    const deadline = Date.now() + PATIENCE_MS;
    while (!(await descendantStartedSince(agent.pid!, since))) {
      assert.ok(Date.now() < deadline, 'the agent\'s sleep never showed');
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(await descendantStartedSince(agent.pid!, Date.now() + 60_000), false, 'one from before the shell opened');
    assert.equal(await descendantStartedSince(process.pid + 10_000_000, since), false, 'nothing below a pid that has no children');
    assert.equal(await descendantStartedSince(process.pid + 10_000_000, since, [worker.pid!]), true, 'a worker in a noted group');
    assert.equal(await descendantStartedSince(worker.pid!, since), false, 'the agent itself, leading its own group, is not a command');
  } finally {
    try { process.kill(-agent.pid!, 'SIGKILL'); } catch { /* gone */ }
    worker.kill('SIGKILL');
  }
});

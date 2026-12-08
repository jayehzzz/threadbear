// Idle CPU the way ADEMark's A6 counts it: the release app and a real runner
// from this checkout (runner/scripts/dev-runner.sh, a throwaway data dir), at
// rest with the window in front and then covered by another window. ADEMark
// adds up the app and the runner (both in the app's process tree), so this
// prints both. On Tinker Desk's desktop:
//
//   desktop/scripts/remote.sh tinker-desk --desk --perf -- bash -c 'cd desktop &&
//     cargo build --release -p threadbear-gpui &&
//     cd .. && node features/tools/real-idle.ts'
//
// REAL_IDLE_SECONDS sets each window (60, as A6), REAL_IDLE_SETTLE the wait
// after launch (60) and REAL_IDLE_ROUNDS how many front/covered pairs (3).
// REAL_IDLE_THREADS=<n> first has the runner do n tiny Haiku threads, as
// ADEMark's five agents had done before A6 (it needs a Claude login there).
// The hello cards are marked seen (`tourSeen`): their pictures redraw.
// REAL_IDLE_JSON=<file> writes the numbers. REAL_IDLE_DIAG=1 then looks at
// where it went, front and covered: the app's stacks (`sample`), the runner's
// own profile (tb profile) and the messages and timers it handled
// (rpc-count.mjs), which slow both a little, so not during the numbers.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();
if (process.platform !== 'darwin') throw new Error('This measurement uses macOS process counters.');
const seconds = Number(process.env.REAL_IDLE_SECONDS ?? 60);
const settle = Number(process.env.REAL_IDLE_SETTLE ?? 60);
const rounds = Number(process.env.REAL_IDLE_ROUNDS ?? 3);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tb-real-idle-'));
const home = path.join(work, 'home');
const counters = path.join(work, 'counters');
const cover = path.join(work, 'cover');
const front = path.join(work, 'front');
execFileSync('clang', ['-O2', path.join(root, 'features/tools/process-counters.c'), '-o', counters]);
fs.writeFileSync(path.join(work, 'cover.swift'), `import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let frame = NSScreen.main!.frame
let w = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
w.backgroundColor = .gray
w.isOpaque = true
w.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
`);
execFileSync('swiftc', ['-O', path.join(work, 'cover.swift'), '-o', cover]);
// Brings a process's app forward without Apple events (which need an
// Automation grant the desk session may not have).
fs.writeFileSync(path.join(work, 'front.swift'), `import AppKit
let pid = pid_t(CommandLine.arguments[1])!
_ = NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateAllWindows])
`);
execFileSync('swiftc', ['-O', path.join(work, 'front.swift'), '-o', front]);
const binary = process.env.TB_GPUI_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(root, 'desktop/target'), 'release', 'threadbear-gpui');
if (!fs.existsSync(binary)) throw new Error(`No release app at ${binary}: cargo build --release -p threadbear-gpui`);

const children: ChildProcess[] = [];
function stopAll() {
  for (const child of children.reverse()) if (child.exitCode === null) child.kill('SIGTERM');
}
process.on('exit', stopAll);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { stopAll(); process.exit(130); });

fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(home, 'desktop-settings.json'), JSON.stringify({ tourSeen: true }));
const runnerLog = fs.openSync(path.join(work, 'runner.log'), 'a');
const diag = process.env.REAL_IDLE_DIAG === '1';
const counted = path.join(work, 'rpc-count.txt');
const runnerEnv = diag ? { NODE_OPTIONS: `--import ${path.join(root, 'features/tools/rpc-count.mjs')}`, RPC_COUNT_FILE: counted } : {};
const runner = spawn(path.join(root, 'runner/scripts/dev-runner.sh'), ['--home', home], { stdio: ['ignore', runnerLog, runnerLog], env: { ...process.env, THREADBEAR_SENTRY: 'off', ...runnerEnv } });
children.push(runner);
let runnerPid = 0;
for (let i = 0; i < 120 && !runnerPid; i++) {
  await delay(500);
  const m = /runner starting \{[^\n]*"pid":(\d+)/.exec(fs.readFileSync(path.join(work, 'runner.log'), 'utf8'));
  if (m) runnerPid = Number(m[1]);
}
if (!runnerPid) throw new Error(`The dev runner didn't start: ${path.join(work, 'runner.log')}`);

const threads = Number(process.env.REAL_IDLE_THREADS ?? 0);
for (let i = 0; i < threads; i++) {
  try {
    execFileSync(path.join(home, 'tb'), ['new', 'say hi', '--model', 'claude-haiku-5-5', '--wait'], { encoding: 'utf8', timeout: 120_000 });
  } catch (e) {
    console.error(`thread ${i + 1} didn't run: ${String((e as { stderr?: string }).stderr ?? e).slice(0, 200)}`);
  }
}
const appLog = fs.openSync(path.join(work, 'app.log'), 'a');
const app = spawn(binary, [], { stdio: ['ignore', appLog, appLog], env: { ...process.env, THREADBEAR_HOME: home, THREADBEAR_SENTRY: 'off', THREADBEAR_RICH_CACHE_DIR: path.join(work, 'rich') } });
children.push(app);
await delay(settle * 1000);

type Counts = { cpuNs: number; interruptWakeups: number; idleWakeups: number };
const read = (pid: number): Counts => JSON.parse(execFileSync(counters, [String(pid)], { encoding: 'utf8' }));
async function measure(label: string) {
  const pids = { app: app.pid!, runner: runnerPid };
  const before = Object.fromEntries(Object.entries(pids).map(([k, pid]) => [k, read(pid)]));
  const start = performance.now();
  await delay(seconds * 1000);
  const elapsed = (performance.now() - start) / 1000;
  const out: Record<string, unknown> = { label };
  let cpu = 0;
  for (const [k, pid] of Object.entries(pids)) {
    const a = before[k]!, b = read(pid);
    const pct = (b.cpuNs - a.cpuNs) / (elapsed * 1e7);
    cpu += pct;
    out[k] = { cpuPercent: +pct.toFixed(3), wakeupsPerSecond: +((b.interruptWakeups + b.idleWakeups - a.interruptWakeups - a.idleWakeups) / elapsed).toFixed(1) };
  }
  out.totalCpuPercent = +cpu.toFixed(3);
  console.log(JSON.stringify(out));
  return out;
}

const results = [];
for (let round = 0; round < rounds; round++) {
  execFileSync(front, [String(app.pid)]);
  await delay(5000);
  results.push(await measure('front'));
  const glass = spawn(cover, [], { stdio: 'ignore' });
  children.push(glass);
  await delay(5000);
  results.push(await measure('covered'));
  glass.kill('SIGTERM');
}
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
for (const label of ['front', 'covered']) {
  const rows = results.filter((r) => r.label === label) as Array<{ totalCpuPercent: number; app: { cpuPercent: number; wakeupsPerSecond: number }; runner: { cpuPercent: number; wakeupsPerSecond: number } }>;
  console.log(`${label}: total ${median(rows.map((r) => r.totalCpuPercent))}%  app ${median(rows.map((r) => r.app.cpuPercent))}% (${median(rows.map((r) => r.app.wakeupsPerSecond))}/s)  runner ${median(rows.map((r) => r.runner.cpuPercent))}% (${median(rows.map((r) => r.runner.wakeupsPerSecond))}/s)`);
}
if (diag) {
  for (const label of ['front', 'covered']) {
    execFileSync(front, [String(app.pid)]);
    const glass = label === 'covered' ? spawn(cover, [], { stdio: 'ignore' }) : undefined;
    if (glass) children.push(glass);
    await delay(5000);
    process.kill(runnerPid, 'SIGUSR2');
    const stacks = path.join(work, `sample-${label}.txt`);
    const sampled = spawn('sample', [String(app.pid), '20', '-mayDie', '-file', stacks], { stdio: 'ignore' });
    const profiled = execFileSync(path.join(home, 'tb'), ['profile', '20'], { encoding: 'utf8' });
    await new Promise((resolve) => sampled.once('exit', resolve));
    fs.rmSync(counted, { force: true });
    process.kill(runnerPid, 'SIGUSR2');
    for (let i = 0; i < 20 && !fs.existsSync(counted); i++) await delay(250);
    console.log(`\n### ${label}: runner messages and timers\n${fs.existsSync(counted) ? fs.readFileSync(counted, 'utf8').split('\n').slice(0, 30).join('\n') : '(none)'}`);
    console.log(`\n### ${label}: runner profile\n${profiled.split('\n').slice(0, 24).join('\n')}`);
    const text = fs.existsSync(stacks) ? fs.readFileSync(stacks, 'utf8') : '';
    const top = text.indexOf('Sort by top of stack');
    console.log(`\n### ${label}: app stacks (top of stack)\n${top >= 0 ? text.slice(top).split('\n').slice(0, 30).join('\n') : '(no sample)'}`);
    const graph = text.indexOf('Call graph:');
    console.log(`\n### ${label}: app call graph\n${graph >= 0 ? text.slice(graph).split('\n').slice(0, 80).map((l) => l.slice(0, 200)).join('\n') : ''}`);
    glass?.kill('SIGTERM');
  }
}
if (process.env.REAL_IDLE_JSON) fs.writeFileSync(process.env.REAL_IDLE_JSON, JSON.stringify(results, null, 2));
stopAll();
await delay(3000);
fs.rmSync(work, { recursive: true, force: true });

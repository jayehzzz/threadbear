// How long the app takes from being opened again to taking typing, as
// ADEMark's relaunch test (A2) times it: the bundle opened through Launch
// Services by an app in front, with the runner already up, then ADEMark's
// own echo timer (bench/native's `ademark-native echo`) clicks the composer
// once the app is in front and types its probe every 50 ms until two letters
// of it are read off the glass. The app was quit normally (Command-Q) before
// each run, so it saved its window as a user's does. Takes the keyboard and
// needs Screen Recording: Tinker Desk's desktop only, never Mike's (AGENTS.md).
//
//   desktop/scripts/remote.sh tinker-desk --desk --perf -- bash -c 'cd desktop &&
//     cargo build --release -p threadbear-gpui &&
//     THREADBEAR_BUILT_ON=here scripts/make-bundle.sh "${CARGO_TARGET_DIR:-target}/release" /tmp/tb-relaunch/Threadbear\ GPUI.app /tmp &&
//     cd .. && node features/tools/relaunch-perf.ts "/tmp/tb-relaunch/Threadbear GPUI.app"'
//
// macOS lets an app opened through Launch Services come to the front only
// when what asked for it is in front (ADEMark runs from Ghostty, in front).
// The Desk Runner never is, so each open is asked for from a Terminal window
// this clicks to the front first (launch-app.swift), and the echo timer,
// which needs the Desk Runner's Accessibility and Screen Recording, follows
// the new pid from here. Terminal only runs what's on the home disk: a file
// on an external one has macOS ask it for access, with nobody to answer.
//
// The app reads its data folder from THREADBEAR_HOME, which Launch Services
// only passes on from launchd's own environment, so it's set there
// (`launchctl setenv`) for the run and taken out after, and it runs as the
// installed app (THREADBEAR_GPUI_APP_DIR), as ADEMark's does: make the bundle
// with a checkout that isn't one (make-bundle.sh's third argument), so it
// doesn't follow main and build itself updates. A build with launch marks
// put in by hand, appending "<CLOCK_UPTIME_RAW ns> <what>" lines to the file
// THREADBEAR_LAUNCH_TRACE names, gets them printed against the run's t0.
// RELAUNCH_PERF_RUNS picks the runs (8), ADEMARK_NATIVE the helper (a
// checkout's bench/native/bin/ademark-native), RELAUNCH_PERF_JSON=<file>
// writes the numbers, RELAUNCH_PERF_VERBOSE prints every run's marks.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../support/driver.ts';
import { ensurePerfLock } from './perf-lock.ts';
import { realDrag, screenWindows, swiftTool } from './real-screen.ts';

await ensurePerfLock();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.resolve(process.argv[2] ?? '');
const exe = path.join(bundle, 'Contents/MacOS/threadbear-gpui');
if (!fs.existsSync(exe)) throw new Error(`No app bundle at ${bundle}`);
const native = process.env.ADEMARK_NATIVE ?? '/Volumes/TinkerSSD/ademark-prep/bench/native/bin/ademark-native';
const runs = Number(process.env.RELAUNCH_PERF_RUNS ?? 8);
// ADEMark's Threadbear profile, for a 1600 x 1000 window: the new thread's box
// and the point it clicks to focus it.
const region = '530,380,640,44';
const focus = '568,396';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tb-relaunch-'));
const trace = path.join(home, 'launch-trace.txt');
const ready = path.join(home, 'mock-ready');
const mock = spawn(process.execPath, [path.join(root, 'mock-runner/server.mjs'), '--data-dir', home, '--port', '0', '--quiet', '--ready-file', ready], {
  env: { ...process.env, TB_MOCK_NO_REMOTE: '1' }, stdio: 'ignore',
});
for (let i = 0; i < 300 && !fs.existsSync(ready); i += 1) await sleep(50);
if (!fs.existsSync(ready)) throw new Error("the mock runner didn't start");

// By the executable's own path: other copies of the app (a dev-app.sh one)
// may be running, and a command line naming the bundle isn't the app. The
// lowest pid is the app; any others are its picture workers.
const real = fs.realpathSync(exe);
const appPids = () => spawnSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).stdout.split('\n')
  .map((l) => /^\s*(\d+)\s+(.+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && (m[2] === exe || m[2] === real))
  .map((m) => Number(m[1])).sort((a, b) => a - b);
const ademark = (args: string[]) => JSON.parse(execFileSync(native, args, { encoding: 'utf8', maxBuffer: 64 << 20 })) as Record<string, unknown>;
const frontPid = () => {
  const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
  return Number(/=\s*(\d+)/.exec(execFileSync('lsappinfo', ['info', '-only', 'pid', asn], { encoding: 'utf8' }))?.[1] ?? 0);
};
async function quit(): Promise<void> {
  const [app] = appPids();
  if (app) {
    try { ademark(['keys', '--pid', String(app), '--combo', 'cmd+q']); } catch { /* not in front: TERM below */ }
  }
  for (let i = 0; i < 100 && appPids().length; i += 1) await sleep(100);
  for (const pid of appPids()) process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && appPids().length; i += 1) await sleep(100);
}

// The Terminal side: a loop that opens the app each time it's asked.
// In /tmp, on the home disk whatever TMPDIR says (remote.sh's is on Tinker
// Desk's external one).
const host = fs.mkdtempSync('/private/tmp/tb-relaunch-host-');
fs.copyFileSync(swiftTool('launch-app'), path.join(host, 'launch-app'));
fs.chmodSync(path.join(host, 'launch-app'), 0o755);
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const script = path.join(host, 'host.command');
fs.writeFileSync(script, `#!/bin/bash
cd ${q(host)}
while [ ! -e stop ]; do
  for ask in ask-*; do
    [ -e "$ask" ] || continue
    n=\${ask#ask-}; rm -f "$ask"
    ./launch-app ${q(bundle)} > "told-$n.tmp" 2>&1; mv "told-$n.tmp" "told-$n"
  done
  sleep 0.02
done
exit 0
`, { mode: 0o755 });
execFileSync('open', ['-a', 'Terminal', script]);
let terminalPid = 0;
for (let i = 0; i < 100 && !terminalPid; i += 1) {
  await sleep(100);
  terminalPid = screenWindows().find((w) => w.owner === 'Terminal' && w.frame[2] > 200)?.pid ?? 0;
}
if (!terminalPid) throw new Error('no Terminal window to open the app from');
function toFront(): void {
  if (frontPid() === terminalPid) return;
  const win = screenWindows().find((w) => w.pid === terminalPid && w.frame[2] > 200);
  if (!win) throw new Error('the Terminal window went');
  const at: [number, number] = [Math.trunc(win.frame[0] + win.frame[2] / 2), Math.trunc(win.frame[1] + win.frame[3] / 2)];
  realDrag(swiftTool('realdrag'), at, at, 0.05, { pid: terminalPid });
}
let asked = 0;
/** Has Terminal open the app; resolves with t0, when it asked. */
async function open(): Promise<number> {
  toFront();
  await sleep(300);
  asked += 1;
  const told = path.join(host, `told-${asked}`);
  fs.writeFileSync(path.join(host, `ask-${asked}`), '');
  for (let i = 0; i < 6000 && !fs.existsSync(told); i += 1) await sleep(5);
  if (!fs.existsSync(told)) throw new Error('Terminal never opened the app');
  return Number(fs.readFileSync(told, 'utf8').trim().split('\n')[0]);
}

const setenv = (k: string, v: string) => execFileSync('launchctl', ['setenv', k, v]);
const results: { ready: number; marks: Record<string, number> }[] = [];
const ms = (ns: number, t0: number) => Math.round((ns - t0) / 1e5) / 10;
try {
  setenv('THREADBEAR_HOME', home);
  setenv('THREADBEAR_LAUNCH_TRACE', trace);
  setenv('THREADBEAR_GPUI_APP_DIR', bundle);
  // Once untimed: the first launch in a new folder does its once-only steps,
  // and the window is set to ADEMark's size, which the quit saves.
  await open();
  for (let i = 0; i < 200 && !appPids().length; i += 1) await sleep(50);
  await sleep(3000);
  ademark(['window', '--pid', String(appPids()[0]), '--size', '1600x1000', '--front']);
  await sleep(2000);
  await quit();
  for (let run = 1; run <= runs; run += 1) {
    await sleep(4000);
    fs.rmSync(trace, { force: true });
    const frames = path.join(home, `frames-${run}.json`);
    const opened = open();
    // The echo timer follows the new pid from as soon as it's there; its own
    // clock starts then, and the times below are from t0.
    let pid = 0;
    for (let i = 0; i < 3000 && !pid; i += 1) {
      pid = appPids()[0] ?? 0;
      if (!pid) await sleep(2);
    }
    if (!pid) throw new Error('the app never started');
    const echo = ademark(['echo', '--pid', String(pid), '--triggers', '[]', '--region', region, '--focus-click', focus,
      '--probe', 'ademarkqz', '--interval-ms', '50', '--timeout-s', '30', '--frames', frames]);
    const t0 = await opened;
    const marks: Record<string, number> = {};
    const lines = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n') : [];
    for (const line of lines) {
      const [ns, ...what] = line.split(' ');
      const key = what.join(' ');
      if (!(key in marks)) marks[key] = ms(Number(ns), t0);
    }
    const shot = JSON.parse(fs.readFileSync(frames, 'utf8')) as { frames: { t_ns: number; ocr: string[] }[] };
    if (shot.frames[0]) marks['(echo) first frame seen'] = ms(shot.frames[0].t_ns, t0);
    const blank = shot.frames.find((f) => f.ocr.length === 0);
    if (blank) marks['(echo) placeholder gone: first key shown'] = ms(blank.t_ns, t0);
    marks['(echo) started'] = ms(Number(echo.t0_ns), t0);
    if (echo.ready_ms === null || echo.ready_ms === undefined) {
      console.log(`run ${run}: never ready: ${JSON.stringify(echo).slice(0, 400)}`);
    } else {
      const value = ms(Number(echo.t0_ns) + Number(echo.ready_ms) * 1e6, t0);
      results.push({ ready: value, marks });
      console.log(`run ${run}: ready ${value} ms`);
    }
    if (run === 1 || process.env.RELAUNCH_PERF_VERBOSE) {
      for (const line of lines.slice(0, 120)) {
        const [ns, ...what] = line.split(' ');
        console.log(`  ${ms(Number(ns), t0).toFixed(1).padStart(8)} ${what.join(' ')}`);
      }
    }
    await quit();
  }
} finally {
  for (const k of ['THREADBEAR_HOME', 'THREADBEAR_LAUNCH_TRACE', 'THREADBEAR_GPUI_APP_DIR']) spawnSync('launchctl', ['unsetenv', k]);
  await quit();
  mock.kill();
  fs.writeFileSync(path.join(host, 'stop'), '');
  await sleep(500);
  // Its window, which says the script ended: closed if it's in front.
  try { toFront(); ademark(['keys', '--pid', String(terminalPid), '--combo', 'cmd+w']); } catch { /* left open */ }
}
const sorted = results.map((r) => r.ready).sort((a, b) => a - b);
console.log(`ready median ${sorted[Math.floor(sorted.length / 2)]} ms over ${sorted.length}: ${sorted.join(' ')}`);
const keys = [...new Set(results.flatMap((r) => Object.keys(r.marks)))];
for (const k of keys) {
  const vs = results.map((r) => r.marks[k]).filter((v): v is number => v !== undefined).sort((a, b) => a - b);
  if (vs.length) console.log(`  ${String(vs[Math.floor(vs.length / 2)]).padStart(8)} ms  ${k}`);
}
if (process.env.RELAUNCH_PERF_JSON) fs.writeFileSync(process.env.RELAUNCH_PERF_JSON, JSON.stringify(results, null, 2));
fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(host, { recursive: true, force: true });

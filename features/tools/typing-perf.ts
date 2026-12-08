// How long a key typed in the composer takes to show while agent threads
// stream, as ADEMark's typing-lag test (A8) has it: five new threads, each
// streaming a reply (the mock's `mock.stream`, 30 chunks a second, as the
// runner sends them at most), the first of them open, and 60 letters typed
// into its box, one every 250 ms give or take a fifth. From the real key
// leaving the window server to the frame after the app handled it being
// handed over (the last vsync to the glass isn't in it), with how long the
// key waited to be handled, the frames drawn, their work, and the main
// thread's CPU a second; and from the key to its letter on the glass, timed
// from outside with ScreenCaptureKit as ADEMark does (key-glass.swift), so
// it needs Screen Recording. Real keys through the window server, so only on a
// machine nobody's using, and a release build with frame-stats:
//
//   desktop/scripts/remote.sh tinker-desk --desk --perf -- bash -c 'cd desktop &&
//     cargo build --release -p threadbear-gpui --features automation,frame-stats &&
//     cd .. && TB_GPUI_PROFILE=release node features/tools/typing-perf.ts'
//
// TYPING_PERF_ROUNDS picks the rounds (idle,stream by default: nothing
// streaming, then five threads); TYPING_PERF_SAMPLE=<folder> saves a `sample`
// profile of each round and prints where the main thread's time went;
// TYPING_PERF_JSON=<file> writes the numbers; TYPING_PERF_SHOTS=<folder>
// saves a picture of the window after each round, to check the strip watched
// is the box's words. TB_GPUI_BIN picks the build, so
// two builds compare by running it on each in turn.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GpuiDriver } from '../support/gpui.ts';
import { sleep } from '../support/driver.ts';
import { assertInFront, swiftTool, windowFrame, work } from './real-screen.ts';
import { ensurePerfLock } from './perf-lock.ts';

await ensurePerfLock();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const probe = path.join(work, 'key-glass');
execFileSync('swiftc', ['-O', path.join(root, 'features/tools/key-glass.swift'), '-o', probe]);
const dragger = swiftTool('realdrag');

type Key = { dispatchedNs: number; presentedNs: number | null };
type Screen = { hz: number; presented: number; late: number; missedRefreshes: number; workMs: Record<string, number> };
const pct = (xs: number[], q: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(q * xs.length))] : NaN);
const r1 = (v: number) => Math.round(v * 10) / 10;
const results: Record<string, unknown> = {};

const app = new GpuiDriver();
await app.start();
try {
  for (let i = 0; i < 600; i += 1) {
    const d = await app.dump();
    if (d.connection === 'connected' && d.sidebar.sections.some((s) => s.threads.length)) break;
    await sleep(50);
  }
  // ADEMark's window is 1600 x 1000; a little shorter, so the box is still
  // clear of the bottom of a 1080-line screen.
  await app.do({ cmd: 'resize', w: 1600, h: Number(process.env.TYPING_PERF_HEIGHT ?? 880) });
  await sleep(800);
  // Five new threads, each opened in turn as sending to it would, so the
  // four behind stay loaded and subscribed; the first is opened last.
  const ids: string[] = [];
  for (let i = 1; i <= 5; i += 1) {
    const made = JSON.parse(await app.do({ cmd: 'mock', method: 'thread', params: { title: `Stream ${i}` } })) as { thread?: { id: string }; id?: string };
    ids.push(made.thread?.id ?? made.id ?? '');
  }
  if (ids.some((id) => !id)) throw new Error(`mock.thread gave no id: ${JSON.stringify(ids)}`);
  const open = async (id: string) => {
    await app.do({ cmd: 'open', id });
    for (let i = 0; i < 400 && (await app.dump()).transcript.state !== 'loaded'; i += 1) await sleep(50);
  };
  for (const id of [...ids.slice(1), ids[0]]) await open(id);
  await app.do({ cmd: 'front' });
  await sleep(800);
  const [x, y, w, h] = windowFrame(app.pid!);
  const box: [number, number] = [x + Math.round(w / 2) + 150, y + h - 50];
  // What's watched for each letter: the box's first line of words, from
  // the main panel's left (past the sidebar) to the right of the window,
  // over the bottom of the window. TYPING_PERF_STRIP=dx,dy,w,h from the
  // window's bottom left overrides it.
  const [sx, sy, sw, sh] = (process.env.TYPING_PERF_STRIP ?? '420,-118,700,26').split(',').map(Number);
  const strip = [x + sx, y + h + sy, sw, sh];
  assertInFront(app.pid!, [box, [strip[0] + 4, strip[1] + 4], [strip[0] + sw - 4, strip[1] + sh - 4]]);
  // A click in the composer, which only focuses it.
  execFileSync(dragger, [String(box[0]), String(box[1]), String(box[0]), String(box[1]), '0', '']);
  await sleep(600);
  console.log(`window ${w} x ${h} at ${x},${y}, load average ${os.loadavg().map((n) => n.toFixed(1)).join(' ')}`);

  const round = async (name: string, streams: string[]) => {
    await app.do({ cmd: 'type', text: '', replace: true }).catch(() => undefined);
    // Each its own reply of text, code and tool calls, long enough to
    // outlast the typing, two seconds apart as ADEMark sends them.
    for (const id of streams) {
      await app.do({ cmd: 'mock', method: 'stream', params: { threadId: id, hz: 30, seconds: 40, tools: true } });
      await sleep(streams.length > 1 ? 2000 : 0);
    }
    await sleep(1500);
    await app.do({ cmd: 'frame-stats', reset: true });
    await app.do({ cmd: 'input-probe', start: true });
    const sampler = process.env.TYPING_PERF_SAMPLE
      ? spawn('/usr/bin/sample', [String(app.pid), '14', '-mayDie', '-file', path.join(process.env.TYPING_PERF_SAMPLE, `typing-${name}.txt`)], { stdio: 'ignore' })
      : undefined;
    const started = Date.now();
    const lines = execFileSync(probe, ['60', '250', '0.2', ...strip.map(String)]).toString().trim().split('\n');
    const posts = lines.map((l) => Number(l.split(' ')[0]));
    const glass = lines.map((l) => Number(l.split(' ')[1])).filter((ms) => ms >= 0).sort((a, b) => a - b);
    if (process.env.TYPING_PERF_SHOTS) await app.shot(path.join(process.env.TYPING_PERF_SHOTS, `typing-${name}.png`));
    await sleep(500);
    const seconds = (Date.now() - started) / 1000;
    const got = JSON.parse(await app.do({ cmd: 'input-probe' })) as { keys: Key[]; frames: number; lost: number; mainCpuMs: number; error?: string };
    if (got.error) throw new Error(got.error);
    const stats = JSON.parse(await app.do({ cmd: 'frame-stats', reset: true })) as { screens: Screen[] };
    if (sampler) await new Promise((done) => (sampler.exitCode === null ? sampler.on('exit', done) : done(null)));
    const typed = (await app.dump()).composer.text.length;
    const lat: number[] = [];
    const queue: number[] = [];
    for (const ns of posts) {
      const k = got.keys.find((k) => k.dispatchedNs >= ns && k.presentedNs);
      if (!k) continue;
      lat.push((k.presentedNs! - ns) / 1e6);
      queue.push((k.dispatchedNs - ns) / 1e6);
    }
    lat.sort((a, b) => a - b);
    queue.sort((a, b) => a - b);
    const s = [...stats.screens].sort((a, b) => b.presented - a.presented)[0];
    const res = {
      keys: posts.length,
      // To the glass, as ADEMark times it (to within a refresh).
      glassP50: r1(pct(glass, 0.5)),
      glassP95: r1(pct(glass, 0.95)),
      glassMax: r1(glass.at(-1) ?? NaN),
      unseen: posts.length - glass.length,
      matched: lat.length,
      typed,
      p50: r1(pct(lat, 0.5)),
      p95: r1(pct(lat, 0.95)),
      max: r1(lat.at(-1) ?? NaN),
      waitP50: r1(pct(queue, 0.5)),
      waitP95: r1(pct(queue, 0.95)),
      framesPerSecond: r1(got.frames / seconds),
      cpuPerSecond: Math.round(got.mainCpuMs / seconds),
      cpuPerFrame: r1(got.mainCpuMs / Math.max(1, got.frames)),
      late: s?.late,
      hz: s?.hz,
      workMs: s?.workMs,
      // Each key's own times, in the order typed: to the glass (-1 unseen),
      // to its frame handed over and to being handled (null unmatched).
      perKey: lines.map((l, i) => {
        const k = got.keys.find((k) => k.dispatchedNs >= posts[i] && k.presentedNs);
        return { glass: Number(l.split(' ')[1]), handover: k ? r1((k.presentedNs! - posts[i]) / 1e6) : null, handled: k ? r1((k.dispatchedNs - posts[i]) / 1e6) : null };
      }),
    };
    results[name] = res;
    if (got.lost) console.log(`  (the journal lost ${got.lost} entries)`);
    console.log(
      `${name}: key to the glass (ms) p50 ${res.glassP50}, p95 ${res.glassP95}, worst ${res.glassMax}, ${res.unseen} unseen; ${res.matched} of ${res.keys} keys matched, ${typed} letters in the box; key to frame handed over (ms) p50 ${res.p50}, p95 ${res.p95}, worst ${res.max}; waiting to be handled p50 ${res.waitP50}, p95 ${res.waitP95}; ${res.framesPerSecond} frames a second at ${res.hz} Hz, ${res.late} late; main thread ${res.cpuPerSecond} ms CPU a second, ${res.cpuPerFrame} a frame; work per frame p50 ${s?.workMs?.p50} p90 ${s?.workMs?.p90} p99 ${s?.workMs?.p99}`,
    );
    if (sampler) console.log(execFileSync(process.execPath, [path.join(root, 'features/tools/sample-split.mjs'), path.join(process.env.TYPING_PERF_SAMPLE!, `typing-${name}.txt`)]).toString());
    // Let the streams end before any next round: the last began
    // 2 s a stream after the first, which began before `started`.
    if (streams.length) await sleep(Math.max(0, 40_000 + 2000 * streams.length - (Date.now() - started)));
  };
  for (const r of (process.env.TYPING_PERF_ROUNDS ?? 'idle,stream').split(',').filter(Boolean)) {
    await round(r, r === 'stream' ? ids : []);
  }
  console.log(`\nRESULTS ${JSON.stringify(results)}`);
  if (process.env.TYPING_PERF_JSON) fs.writeFileSync(process.env.TYPING_PERF_JSON, JSON.stringify(results, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await app.stop();
  process.exit();
}

#!/usr/bin/env node
// Records the hero's clips: the desktop app on the mock runner (made-up threads, dark mode),
// driven through one feature each, recorded from its window and encoded into public/clips/. The
// results are committed, so this only runs when the clips should change.
//
// It films through the desktop app's filming script, desktop/scripts/film.sh, so the window is
// on Tinker Desk's desktop (a 2x virtual display there), never on this Mac. From site/:
//
//   ../desktop/scripts/film.sh start --turns scripts/clips/turns.json
//   node scripts/clips.mjs [name...]        (all of them without names)
//   ../desktop/scripts/film.sh stop
//
// film.sh holds Tinker Desk's build lock while it's up, so stop it as soon as the takes are done.
// A clip changes the mock's threads (it sends messages, answers a card, archives), so retake one
// from a fresh app: stop, then `start --no-build --turns scripts/clips/turns.json` again.
//
// turns.json has the made-up replies the mock streams when a clip sends a message or answers a
// card, and made-up content for a few demo threads (their asks, a review and its pictures in
// clips/mockups, a panel). The app is driven by its scripted commands: `click-at` goes through
// its hit testing as a real click does, without moving the real pointer (film.sh parks that off
// the window). The pointer and a ring for each click are drawn afterwards (clips/cursor.mjs and
// clips/overlays), from where each clip clicked; a spot is found by its label (`label-point`)
// where the control has one, else measured from a `film.sh shot`, so a control that moves needs
// its numbers here checked. Check each clip's frames after a change. Needs ffmpeg here; encodes
// are software x264 on two threads, to stay light on the Mac they run on. Without names it
// encodes the phone clip from its B-roll file too, so name the six app clips to leave it be.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CURSOR, RING, cursorPath, sendcmds } from "./clips/cursor.mjs";

const site = join(dirname(fileURLToPath(import.meta.url)), "..");
const filmSh = join(site, "../desktop/scripts/film.sh");
const out = join(site, "public/clips");
const work = mkdtempSync(join(tmpdir(), "threadbear-site-clips-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
mkdirSync(out, { recursive: true });
// CLIPS_KEEP=<folder> keeps each take (<name>.mov) and where its clicks were (<name>.mov.json)
// there; with CLIPS_REENCODE=1 too, the clips are encoded again from those takes, not filmed.
const keep = process.env.CLIPS_KEEP;
const reencode = process.env.CLIPS_REENCODE === "1";
if (keep) mkdirSync(keep, { recursive: true });

function film(...args) {
  const r = spawnSync(filmSh, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`film.sh ${args[0]}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}
/** Sends the app commands (dev-app.sh's), in one go. */
const run = (...commands) => film("do", ...commands.map((c) => JSON.stringify(c)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where a control is, by its label: its middle, in window points. */
function spot(label, prefix = false) {
  const m = run({ cmd: "label-point", label, prefix }).match(/ok (-?[\d.]+) (-?[\d.]+)/);
  if (!m) throw new Error(`no ${label} on screen`);
  return [Number(m[1]), Number(m[2])];
}

// What the pointer does during a recording, for clips/cursor.mjs: seconds since the recording
// started, and where (window points). A command is a round trip to Tinker Desk (about 0.6 s),
// so each is timed from its answer, a moment after the app did it.
let events = [];
let recordingStarted = 0;
const now = () => (Date.now() - recordingStarted) / 1000;
/**
 * A click at a spot in the window, through its hit testing as a real one goes (the real pointer
 * stays put), with the pointer drawn there. `review`: in that review's window.
 */
function click(x, y, review) {
  run({ cmd: "click-at", x, y, ...(review ? { review } : {}) });
  events.push({ t: now() - 0.2, x, y, click: true });
}
/** The pointer goes to a spot (a control the next command presses by script, or a row it hovers). */
function aim(x, y, clicks = true) {
  events.push({ t: now() + 0.05, x, y, click: clicks });
}
/** Types like a person: the message box filled a few letters at a time. */
function type(text) {
  for (let i = 8; i < text.length + 8; i += 8) run({ cmd: "type", text: text.slice(0, i), replace: true });
}
/** Waits for a thread's turn to finish, as the dump reports it. */
async function idle(thread, ms = 25000) {
  const end = Date.now() + ms;
  await wait(600);
  while (Date.now() < end) {
    const dump = JSON.parse(film("dump", "--json"));
    const row = (dump.sidebar?.sections ?? []).flatMap((s) => s.threads ?? []).find((t) => t.id === thread);
    if (row && !["running", "starting", "waiting"].includes(row.status)) return;
    await wait(300);
  }
  throw new Error(`${thread} still running`);
}

// One per slide in scripts/build.mjs's SLIDES, in the same order, which follows the launch video's:
// the bits Mike is most excited about. `setup` runs before recording; `window` gives the number
// of a window other than the main one to record (alone, so the main one doesn't cover it);
// `file` is a clip made elsewhere, cropped to the others' shape instead of recorded. Spots are
// window points in the 1240 x 820 window: from `label-point` where a control has a label, else
// measured from a `film.sh shot` (at 2x, so halved).
const CLIPS = {
  // A card of asks answered one click at a time (each pick moves the card on), then sent, and
  // the thread goes off to work.
  decisions: {
    setup: () => run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_testflight_beta" }),
    play: async () => {
      await wait(1300);
      click(476, 641); // Done
      await wait(1300);
      click(599, 619); // The testers group
      await wait(1300);
      click(493, 643); // Send them
      await wait(1000);
      click(...spot("Send")); // the send button
      await idle("demo_testflight_beta");
      await wait(1400);
    },
  },
  // The options window: the note, then each design in turn, then all of them side by side, one
  // picked and a reply typed. Opened afresh, so it starts at the note.
  options: {
    setup: () => {
      run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_design_review" });
      try { run({ cmd: "review", close: true }); } catch {}
      run({ cmd: "review" }, { cmd: "resize", review: "review_account_picker", w: 1240, h: 820 });
    },
    window: () => run({ cmd: "window", review: "review_account_picker" }).match(/ok (\d+)/)[1],
    // Closed after, as the recordings of the main window take in the app's other windows too.
    after: () => run({ cmd: "review", close: true }),
    play: async () => {
      const review = "review_account_picker";
      await wait(1200);
      for (let i = 0; i < 3; i++) {
        click(134, 715, review); // next: A, B, then C
        await wait(1200);
      }
      click(50, 662, review); // All 3
      await wait(1600);
      click(300, 662, review); // B's tick box
      await wait(900);
      click(907, 727, review); // the reply box
      await wait(300);
      const reply = "Stats first, but give the map a bit more room";
      for (let i = 7; i < reply.length + 7; i += 7) run({ cmd: "review", reply: reply.slice(0, i) });
      await wait(1500);
    },
  },
  // Finished threads archived from their row's archive button, each flying off into the
  // archive; the next one slides up into the same spot.
  inbox: {
    setup: () => run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_upload_resume" }),
    play: async () => {
      // The row's middle, then its archive button, which shows on a hovered row.
      const [, y] = spot("Tidy the imports in the uploader\n", true);
      for (const id of ["demo_tidy_imports", "demo_reply_buttons", "demo_settings_tabs"]) {
        await wait(900);
        aim(200, y, false);
        await wait(250);
        run({ cmd: "hover", id });
        await wait(550);
        click(354, y);
        await wait(700);
      }
      await wait(900);
    },
  },
  // No folder to pick: a new thread just starts. Then the librarian's page, where it files
  // threads into projects.
  librarian: {
    setup: () => run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_upload_resume" }),
    play: async () => {
      await wait(1000);
      click(354, 57); // Start a new thread
      await wait(900);
      aim(...spot("Message"));
      await wait(300);
      type("Why does the Walkies map jump when I zoom out?");
      await wait(400);
      click(...spot("Send"));
      await wait(2600);
      click(22, 166); // the Librarian, in the left rail
      await wait(2800);
    },
  },
  // The iPhone app, from the launch video's B-roll (Mike's own thread on his phone: the bike
  // pedal picture it made him). No pointer: it's a phone.
  phone: {
    file: process.env.CLIPS_PHONE ?? join(homedir(), "dev/convex/convex-videos/threadbear-launch/broll/bike-pedals/phone-thread.mp4"),
  },
  // Patches: the built-in Convex panel and a project's own stats panel, from the icons down the
  // pane's right edge, then one of its buttons above the message box.
  patches: {
    setup: () => run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_dark_mode" }, { cmd: "panel", id: "threadbear.highlights" }),
    play: async () => {
      await wait(1100);
      click(1218, 56); // Convex
      await wait(1900);
      click(1218, 92); // Walkies stats
      await wait(1900);
      click(722, 670); // Deploy to prod
      await wait(2000);
    },
  },
  // Mike's release in the Updates panel, brought into this copy by a thread.
  fork: {
    setup: () => {
      run({ cmd: "mode", mode: "inbox" }, { cmd: "open", id: "demo_upload_resume" });
      // The tag matches turns.json's made-up merge, and the date the thread's title.
      run({ cmd: "mock", method: "updates", params: { state: "idle", upstream: { state: "available", checkedAt: new Date().toISOString(),
        release: { tag: "release/2026-12-02", commit: "64b4f2e", date: "2026-12-02T09:00:00.000Z", changes: 6, subjects: [
          "The hero plays clips of the app", "Setup asks which Convex team in the dry run", "Copying from a thread keeps its links in Slack",
          "A card about pools the first time a pool has two logins", "Editing a message asks before it stops background work",
          "Schedules can change their login"] } } } });
    },
    play: async () => {
      await wait(1000);
      click(22, 722); // Updates, in the left rail
      // The app's own idea of the pointer off the rail, or the icon's big tooltip covers the panel.
      run({ cmd: "point", x: 700, y: 300, scrollY: 0 });
      await wait(1800);
      click(...spot("Start a thread that merges Mike's release", true)); // Bring Them In
      run({ cmd: "point", x: 700, y: 300, scrollY: 0 });
      await wait(5500);
    },
  },
};

for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CLIPS)) {
  const clip = CLIPS[name];
  if (!clip) throw new Error(`No clip called ${name}`);
  const mp4 = join(out, `${name}.mp4`);
  if (clip.file) {
    // Cropped from the middle to the windows' 1600 x 1058, sound off.
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", clip.file, "-vf",
      "crop=ih*1600/1058:ih,fps=30,scale=1600:1058:flags=lanczos,format=yuv420p", "-c:v", "libx264", "-preset", "slow", "-threads", "2",
      "-crf", "26", "-an", "-movflags", "+faststart", mp4]);
  } else {
    if (!(keep && reencode)) {
      console.log(`${name}: setting up`);
      try { run({ cmd: "escape" }); } catch {}
      try { run({ cmd: "updates", show: false }); } catch {}
      clip.setup();
      await wait(1200);
    }
    const raw = join(keep ?? work, `${name}.mov`);
    if (!(keep && reencode)) {
      rmSync(raw, { force: true });
      const recording = spawn(filmSh, ["record", raw, "--seconds", "60", ...(clip.window ? ["--window", clip.window()] : [])],
        { stdio: ["ignore", "pipe", "inherit"] });
      const exited = new Promise((r) => recording.on("exit", r));
      // The clock for the pointer starts when the recorder says it's recording.
      await new Promise((r, j) => {
        recording.stdout.on("data", (d) => String(d).includes("recording") && r());
        recording.on("exit", () => j(new Error(`${name}: the recorder stopped before it started`)));
      });
      recordingStarted = Date.now();
      events = [];
      await wait(400);
      await clip.play();
      film("cut");
      await exited;
      clip.after?.();
      if (keep) writeFileSync(`${raw}.json`, JSON.stringify(events));
    } else {
      events = JSON.parse(readFileSync(`${raw}.json`, "utf8"));
    }
    if (!existsSync(raw)) throw new Error(`${name}: nothing recorded`);
    // H.264 for every browser, 1600 wide (the hero shows it at 1100 at most, so sharp on 2x
    // screens up to about 800), 30 fps, no sound, the index up front so it starts at once.
    const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw], { encoding: "utf8" }));
    const path = cursorPath(events, [...name].reduce((n, c) => n * 31 + c.charCodeAt(0), 7));
    const cmds = join(work, `${name}.cursor.txt`);
    writeFileSync(cmds, sendcmds(path, seconds));
    // Each click's ring, a fifth of a second under the pointer, then the pointer on top.
    const overlays = join(site, "scripts/clips/overlays");
    const n = path.clicks.length;
    // The traffic lights: the window's own come out as a grey blob in a recording, so the blob is
    // painted over in the title bar's colour and the lights (from the dark screenshot set, the
    // circles alone) laid on top.
    let graph = `[3]format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='clip((r(X,Y)-44)*18,0,255)'[lights];` +
      `[0]drawbox=x=6:y=6:w=146:h=50:color=0x1c1c1c:t=fill[bare];[bare][lights]overlay=0:0,fps=30,scale=1600:-2:flags=lanczos[v0];`;
    if (n) graph += `[2]scale=${RING}:${RING},split=${n}${path.clicks.map((_, i) => `[r${i}]`).join("")};`;
    path.clicks.forEach((c, i) => {
      graph += `[v${i}][r${i}]overlay=x=${Math.round(c.x - RING / 2)}:y=${Math.round(c.y - RING / 2)}:enable='between(t,${c.t.toFixed(2)},${(c.t + 0.22).toFixed(2)})'[v${i + 1}];`;
    });
    graph += `[1]scale=${CURSOR.w}:${CURSOR.h}[cur];[v${n}]sendcmd=f='${cmds}'[vc];[vc][cur]overlay@cur=x=0:y=0,format=yuv420p[out]`;
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-threads", "2", "-i", raw, "-i", join(overlays, "cursor.png"), "-i", join(overlays, "click.png"),
      "-i", join(overlays, "lights.png"), "-filter_complex", graph, "-filter_complex_threads", "2", "-map", "[out]", "-c:v", "libx264", "-preset", "slow", "-threads", "2", "-crf", "26", "-an", "-movflags", "+faststart", mp4]);
  }
  // The first frame, for the poster and for anyone with reduced motion.
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", mp4, "-frames:v", "1", "-c:v", "libwebp", "-quality", "80", join(out, `${name}.webp`)]);
  const seconds = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp4], { encoding: "utf8" }).trim();
  console.log(`${name}: ${mp4.replace(site + "/", "")}, ${Number(seconds).toFixed(1)} s`);
}

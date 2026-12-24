// What someone else's copy of this repo shows from its own patches
// (.threadbear/patches): every chip and panel a thread in their fork gets.
// Wayne opened a thread in his fork on 6 Nov and found a Sentry chip
// pointing at Mike's Sentry, which he couldn't open and wasn't meant to see.
//
// The patches load here as on a stranger's Mac: a home folder with nothing
// of Mike's in it (no ~/dev/me/poddle, no keys), so a `when` that looks for
// something of Mike's comes out false. What's left must match SHOWN below.
// Adding to SHOWN means every fork shows it: only things anyone can use
// (public pages, the repo's own scripts), never Mike's accounts. Something
// only Mike needs gets a `when` that checks for something only he has, as
// app-store.ts's onMikesMac does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from '../helpers/tmp.ts';
import { applyLive, loadPatchSet, type CommandOutcome } from '../../src/patches.ts';
import { plainShell } from '../../src/system-tools.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const SHOWN = {
  actions: [['Website', 'https://threadbear.mikecann.app/']],
  panels: ['Worktrees'],
};

// Things of Mike's that a stranger's copy must never show, whatever SHOWN
// says, so a careless update to SHOWN still fails.
const MIKES = [/mikec\.sentry\.io/, /appstoreconnect\.apple\.com/, /~\/dev\/me\//, /\/Users\/m5-mike/, /mikecann@|mike@studio/];

test("a fork's own patches show nothing of Mike's", async () => {
  const home = tmpDir();
  const copy = path.join(home, 'dev', 'threadbear');
  fs.cpSync(path.join(REPO, '.threadbear'), path.join(copy, '.threadbear'), { recursive: true });
  const base = await loadPatchSet(copy, home);
  assert.deepEqual(base.patches.filter((p) => p.error).map((p) => `${p.id}: ${p.error}`), []);
  // Commands run in the real checkout, for git, but with the stranger's home.
  const data = path.join(home, 'data');
  const run = async (command: string): Promise<CommandOutcome> => {
    // Git Bash on Windows, as the runner uses: there's no /bin/sh there, and a
    // command that can't start reads as a `when` saying no.
    const [shell, ...args] = plainShell();
    const r = spawnSync(shell, [...args, command], { cwd: REPO, env: { ...process.env, HOME: home, THREADBEAR_HOME: data }, encoding: 'utf8', timeout: 20_000 });
    return { ok: r.status === 0, exitCode: r.status ?? undefined, text: `${r.stdout ?? ''}${r.stderr ?? ''}`, truncated: false, durationMs: 0 };
  };
  const set = await applyLive(base, { cwd: copy, threadId: 'fork-view', run });
  // Something of Mike's that fails here (the app-store panel's badge running
  // Poddle's script) stays quiet: two forks' check-ups said "Patch
  // `app-store` won't load: node ~/dev/me/poddle/scripts/asc-status.mjs
  // failed" (discussions/85, 21 Nov).
  assert.deepEqual(set.patches.filter((p) => p.liveError).map((p) => `${p.id}: ${p.liveError}`), []);

  const shown = JSON.stringify([set.actions, set.panels]);
  for (const mark of MIKES) assert.doesNotMatch(shown, mark);
  assert.deepEqual(
    {
      actions: set.actions.map((a) => [a.title, a.url ?? a.command ?? a.prompt]),
      panels: set.panels.map((p) => p.title),
    },
    SHOWN,
  );

  // With plugins switched on, Worktrees is a plugin and the patch's own goes.
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ experiments: { plugins: true } }, null, 2));
  const on = await applyLive(base, { cwd: copy, threadId: 'fork-view', run });
  assert.deepEqual(on.panels.map((p) => p.title), []);
});

// Text the app and runner show people or send to agents runs in every fork,
// where the person at the Mac isn't Mike. The investigate prompt told a
// fork's agent "Mike was pressing Trust..." and a closed question said
// "before Mike saw it" (fork-leak review, 8 Nov). Strings may still name
// Mike where he's meant: his releases that a fork follows from upstream, the
// About credit, and the push key only he can fix. Anything else says "the
// user" or "you". Comments are fine; debug-only Automation is skipped.
const MIKE_MEANT = [
  /Mike'?s (new |newer |latest )?releases?\b/,
  /releases? (from|Mike)|from Mike|Mike marked|Mike has a newer release|Mike hasn't made a release/i,
  /only Mike can fix/,
  /Made in Busselton by Mike/,
  /upstream remote \(Mike's repo\)/,
  // The check-ups a fork offers to send him (checkup.ts).
  /\bcheck-ups?\b/,
];

function sourceFiles(dir: string, ext: string[]): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.build' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p, ext));
    else if (ext.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

test('strings shown or sent in a fork only name Mike where he is meant', () => {
  const files = sourceFiles(path.join(REPO, 'runner/src'), ['.ts']);
  const found: string[] = [];
  for (const file of files) {
    // By line, whatever a Windows checkout ends them with: a stray \r stops
    // `.*$` reaching a comment's end, so it counted as code (25 Nov 2026).
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
      // Drop a comment: a whole-line one, or one after code (" // ").
      const code = /^\s*(\/\/|\*|\/\*)/.test(line) ? '' : line.replace(/\s\/\/\s.*$/, '');
      // Only text inside quotes or backticks.
      const strings = code.match(/(['"`])(?:\\.|(?!\1).)*\1/g) ?? [];
      for (const s of strings) if (/\bMike\b/.test(s) && !MIKE_MEANT.some((m) => m.test(s))) found.push(`${path.relative(REPO, file)}:${i + 1}: ${s.slice(0, 120)}`);
    });
  }
  assert.deepEqual(found, []);
});

// Mike's machines, his cloud box's branch prefix and his addresses mean
// nothing in a fork, and a prompt naming them sends a fork's agent looking
// for hosts it hasn't got. The fork-leak review on 10 Nov found "bruce and
// the Pixel" and `HEAD:cloud/<topic>` in the follow-origin prompts, inside
// multi-line backtick strings the quote matcher above can't see, and his
// real addresses in the mock runner (a fixture, so not scanned here; its
// sample runner is still called bruce). So this one reads every line that isn't
// a comment, in every folder whose text reaches a person or an agent, not
// just quoted text. Rust stops at its #[cfg(test)] module; tests and
// fixtures elsewhere aren't scanned.
const MIKES_OWN = /\b(bruce|tinker-desk|Tinker Desk|the Pixel)\b|HEAD:cloud\/|[\w.+-]+@(gmail\.com|org\.io|convex\.dev)\b/i;

test("text that runs in a fork names none of Mike's machines or addresses", () => {
  const files = [
    ...sourceFiles(path.join(REPO, 'runner/src'), ['.ts', '.md']),
    ...['gpui', 'core', 'client', 'dock', 'web'].flatMap((d) => sourceFiles(path.join(REPO, 'desktop', d, 'src'), ['.rs'])),
    // The native Android app (added 10 Nov) ships to other people's phones
    // too, so the 11 Nov fork-leak review added it here.
    ...['app', 'kit'].flatMap((d) => sourceFiles(path.join(REPO, 'android-native', d, 'src/main'), ['.kt'])),
    ...['ios/Threadbear', 'ios/ThreadbearKit/Sources', 'ios/NotificationService'].flatMap((d) => sourceFiles(path.join(REPO, d), ['.swift'])),
    ...sourceFiles(path.join(REPO, 'web/src'), ['.ts', '.tsx']),
    ...sourceFiles(path.join(REPO, 'convex'), ['.ts']).filter((f) => !f.includes('/_generated/')),
  ].filter((f) => !/\.test\.tsx?$/.test(f));
  const found: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const end = file.endsWith('.rs') ? lines.findIndex((l) => /^\s*#\[cfg\(test\)\]/.test(l)) : -1;
    lines.slice(0, end < 0 ? undefined : end).forEach((line, i) => {
      // A comment says why, for whoever reads the code; Markdown has none.
      const code = file.endsWith('.md') ? line : /^\s*(\/\/|\/\*|\*(\s|\/|$))/.test(line) ? '' : line.replace(/\s\/\/\s.*$/, '');
      if (MIKES_OWN.test(code)) found.push(`${path.relative(REPO, file)}:${i + 1}: ${code.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(found, []);
});

// The repo is public and forked, so a real address of Mike's in it is in
// every copy for good. 21 Nov 2026: two docs named his real tailnet (the
// `tail…` part of bruce's and the Pixel's MagicDNS names). Write
// `<tailnet>` or `example` instead; secrets are GitHub push protection's job.
test('the repo names no real tailnet', () => {
  const FAKE = new Set(['example', 'tail1', 'tail1234', 'x']);
  const r = spawnSync('git', ['grep', '-hoIE', '[A-Za-z0-9-]+\\.ts\\.net'], { cwd: REPO, encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  const real = new Set(
    r.stdout
      .split('\n')
      .filter(Boolean)
      .map((name) => name.replace(/\.ts\.net$/, ''))
      .filter((tailnet) => !FAKE.has(tailnet)),
  );
  assert.deepEqual([...real], [], 'a real tailnet name is in the repo: write <tailnet> or example.ts.net');
});

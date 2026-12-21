// Words the user said aloud, vouched for by a schedule's check
// (docs/protocol/task-workspace.md, "Said aloud"). A schedule listed in
// runner.json's `ownerVoiceSchedules` is one the user set up to hear their
// own voice (Mike's "hey Earshot" watcher): its check may write the words
// it matched to his voice in the file THREADBEAR_CHECK_META names, as
// `{"ownerSaid": ["..."]}`. The runner, not the agent, puts them under the
// scheduled message on a line it signs, and update_tasks' `asked` may quote
// them as it may quote a typed message.
//
// The line is signed because the message is all that travels (a handover,
// the backend's copy, what a check kept across a restart): a schedule's own
// words, a transcript the check printed, or another thread's message can
// hold a line that looks the same, and none of them has the runner's token.
// A real line is there for any agent to read and copy, so it only counts
// where the runner put it: at the very end of that schedule's message,
// under the same check output it was signed with, in a message logged
// within OWNER_SAID_LIFE_MS of the check (the two reviews of 19 Dec 2026:
// yesterday's line pasted into today's output or the schedule's words
// counted). The list is the user's alone, in runner.json: no tool or
// request sets it.
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const HEAD = "Voice check: the schedule's check matched these words to the user's own voice, so update_tasks' asked may quote them:";
// id, when signed (ms), the length of the check output above it, the MAC, the words.
const FOOT = /\n\nVoice check: [^\n]*\nowner-said ([\w-]{1,80}) (\d{1,15}) (\d{1,7}) ([0-9a-f]{64}) (\[[^\n]*\])$/;
const BLOCK_HEAD = '\n\nIts check found this:';
const CONTEXT = 'threadbear-owner-said-v2\n';
// As many lines as a spoken request has, each no longer than one is.
const OWNER_SAID_MAX = 20;
const OWNER_SAID_CHARS = 400;
const META_BYTES = 64 * 1024;
// A check's output waits for its run to be sent (a busy thread, a restart);
// past this its words are an old request's, offered rather than added.
const OWNER_SAID_LIFE_MS = 60 * 60_000;
// The message's clock and the check's are the same Mac's, a moment apart.
const CLOCK_SLOP_MS = 60_000;

export type Sign = (text: string) => string;

// One per run: a run that timed out, or another runner's, can't leave
// words where this run reads them.
export function checkMetaFile(home: string, scheduleId: string): string {
  return path.join(home, 'schedule-checks', `${scheduleId}.${crypto.randomBytes(8).toString('hex')}.meta.json`);
}

export function ownerVoiceSchedule(json: { ownerVoiceSchedules?: unknown } | undefined, scheduleId: string): boolean {
  const list = json?.ownerVoiceSchedules;
  return Array.isArray(list) && list.includes(scheduleId);
}

// One line each, so words with a newline in can't start a line of their own.
function clean(words: unknown): string[] {
  if (!Array.isArray(words)) return [];
  const out: string[] = [];
  for (const w of words.slice(0, OWNER_SAID_MAX * 4)) {
    const s = typeof w === 'string' ? w.replace(/\s+/g, ' ').trim().slice(0, OWNER_SAID_CHARS) : '';
    if (s) out.push(s);
    if (out.length === OWNER_SAID_MAX) break;
  }
  return out;
}

// What the check left in its meta file, which is then removed. Only a small
// plain file is read: the check chose what's at that path, and a pipe, a
// link or something huge there must not hold up or fill the runner.
export function takeOwnerSaid(file: string): string[] {
  let words: string[] = [];
  let fd: number | undefined;
  try {
    // Windows has no O_NOFOLLOW, so a link is looked for first there.
    if (fs.constants.O_NOFOLLOW === undefined && !fs.lstatSync(file).isFile()) throw new Error('not a plain file');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (st.isFile() && st.size <= META_BYTES) {
      const buf = Buffer.alloc(st.size);
      const n = fs.readSync(fd, buf, 0, st.size, 0);
      words = clean((JSON.parse(buf.subarray(0, n).toString('utf8')) as { ownerSaid?: unknown } | null)?.ownerSaid);
    }
  } catch {
    // None written, not a plain file, or not JSON: nothing said.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  clearOwnerSaid(file);
  return words;
}

// Never a walk through whatever a check put there: a folder with things in
// it is left, at a path of this run's own that nothing reads again.
export function clearOwnerSaid(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    try {
      fs.rmdirSync(file);
    } catch {
      // Not there, or a folder that isn't empty.
    }
  }
}

const mac = (sign: Sign, scheduleId: string, at: number, block: string, json: string) =>
  sign(`${CONTEXT}${scheduleId}\n${at}\n${crypto.createHash('sha256').update(block, 'utf8').digest('hex')}\n${json}`);

// What goes under the check's output `block` (checkOutcome's, from "Its
// check found this:" to its closing fence), or nothing when nothing was said.
export function ownerSaidExtra(scheduleId: string, words: string[], block: string, at: number, sign: Sign): string {
  const said = clean(words);
  if (!said.length || !block.startsWith(BLOCK_HEAD)) return '';
  const json = JSON.stringify(said);
  return `\n\n${HEAD}\nowner-said ${scheduleId} ${at} ${block.length} ${mac(sign, scheduleId, at, block, json)} ${json}`;
}

// A scheduled message's check output without the signed line under it, for
// what asks whether it ends in a check's output.
export function withoutOwnerSaid(text: string): string {
  const m = FOOT.exec(text);
  return m ? text.slice(0, m.index) : text;
}

// The message without when its line was signed and the signature, which
// differ on every run: two runs that found and heard the same are the same
// news to a busy thread's queue (runner.ts, prepareQueue).
export function sameOwnerSaid(text: string): string {
  const m = FOOT.exec(text);
  return m ? `${text.slice(0, m.index)}\n${m[5]}` : text;
}

// The words the runner signed for this schedule at the end of its message
// `text`, logged at `ts` (ms): none unless the line is the message's last,
// sits under the check output it was signed with, and isn't an old one.
export function readOwnerSaid(text: string, scheduleId: string, ts: number, sign: Sign): string[] {
  const m = FOOT.exec(text);
  if (!m || m[1] !== scheduleId) return [];
  const at = Number(m[2]);
  if (!Number.isFinite(ts) || ts < at - CLOCK_SLOP_MS || ts > at + OWNER_SAID_LIFE_MS) return [];
  // The output is found by its signed length, not by looking for its
  // heading, which a transcript in it could hold too.
  const block = text.slice(Math.max(0, m.index - Number(m[3])), m.index);
  if (block.length !== Number(m[3]) || !block.startsWith(BLOCK_HEAD)) return [];
  const want = Buffer.from(mac(sign, scheduleId, at, block, m[5]), 'utf8');
  const got = Buffer.from(m[4], 'utf8');
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return [];
  try {
    return clean(JSON.parse(m[5]));
  } catch {
    return [];
  }
}

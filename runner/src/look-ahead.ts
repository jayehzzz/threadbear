// A folder's Claude Code settings looked at ahead of a new thread's first
// message (runner/warm-start.ts takes the look when the new-thread page
// opens), and used for that message only while everything the look read
// stats as it did then (look-record.ts says how, docs/protocol/trust.md
// "Looking ahead" why that holds). Otherwise the message's look is taken
// afresh, as it always was.
//
// Only a look that found nothing to ask about is kept: no settings,
// .mcp.json server, agent, skill or command that runs anything or grants
// anything. That's every look at a folder with none of them (most, and
// ADEMark's), and all such a look reads is the files and folders
// claude-trust.ts looks at and one git listing; one that found something
// follows commands through PATH, imports and more processes, which this
// doesn't vouch for.
//
// The check at the message is a few dozen stats, on the runner's main
// thread: the message then goes to the CLI straight away, rather than
// after the main thread has finished the rest of what the new thread set
// off (its reply, the broadcasts), which a worker's answer waits behind
// (ADEMark A4 on the M5, 1 Dec: 12 ms for a worker's check of 0.3 ms).
import path from 'node:path';
import { claudeCommandsKinds } from './claude-trust.ts';
import { lookPrint, printHolds, record, type LookPrint } from './look-record.ts';

export type AheadLook = { cwd: string; home: string; kinds: boolean[]; print: LookPrint };
// `ahead`: kept for later; else `why` not, and `racy` when it may be once
// the folder has been still a while.
export type AheadReply = { ahead?: AheadLook; why?: string; racy?: true };

const LISTING = ['ls-files', '-t', '-s', '-o', '--exclude-standard', '-z'];
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// On the trust worker: the look, recorded.
export function lookAhead(cwd: string, home: string, kinds: boolean[]): AheadReply {
  // Absolute, so nothing depends on the process's own folder.
  if (!path.isAbsolute(cwd) || !path.isAbsolute(home)) return { why: 'a folder given relatively' };
  const { value, rec } = record(() => claudeCommandsKinds(cwd, home, kinds));
  if (value.some((f) => f !== undefined)) return { why: 'the folder has settings, agents or skills to look at' };
  // The git it ran: none (a thread in home), the one listing that worked,
  // or, outside a checkout, the listing and the check after it both
  // failing (nestedSkills). Anything else (a repository inside, which
  // gets a listing of its own) reads what this can't see.
  const calls = rec.git;
  if (calls.some((c) => c.dir !== path.resolve(cwd))) return { why: 'the look ran git in another folder' };
  const listed = calls.length === 1 && calls[0].ok && same(calls[0].args, LISTING);
  const outside = calls.length === 2 && !calls[0].ok && same(calls[0].args, LISTING) && !calls[1].ok && same(calls[1].args, ['rev-parse', '--is-inside-work-tree']);
  if (calls.length && !listed && !outside) return { why: "the look ran git in a way a look taken ahead can't follow" };
  const made = lookPrint(rec);
  if ('why' in made) return { why: made.why, ...(made.racy ? { racy: true as const } : {}) };
  return { ahead: { cwd, home, kinds: [...kinds], print: made.print } };
}

// Why the look taken ahead doesn't answer for `kinds` in `cwd` now, if it
// doesn't: then the message's look is taken afresh. Only stats and
// realpaths (lstat underneath), which never wait on a FIFO, and at most
// MAX_PRINTED of them.
export function aheadFails(cwd: string, home: string, kinds: boolean[], ahead: AheadLook | undefined): string | undefined {
  if (!ahead) return 'none taken';
  if (ahead.cwd !== cwd || ahead.home !== home) return 'taken of another folder';
  if (!kinds.every((k) => ahead.kinds.includes(k))) return 'taken for other kinds of thread';
  return printHolds(ahead.print);
}

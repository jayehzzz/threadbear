import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { diffLines } from '../../src/diff.ts';
import { appliedChanges, undoChanges } from '../../src/undo-edits.ts';
import { cutPointBefore } from '../../src/transcripts.ts';
import type { PersistedEvent } from '../../src/protocol.ts';
import { tmpDir } from '../helpers/tmp.ts';

// An agent's edit of a file: writes the new text and returns the events
// the thread would have for it.
let seq = 0;
function edit(file: string, after: string, opts: { ok?: boolean; itemId?: string } = {}): PersistedEvent[] {
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, after);
  const itemId = opts.itemId ?? `item${++seq}`;
  const env = { ts: '', threadId: 't' };
  return [
    { ...env, seq: ++seq, type: 'edit.diff', itemId, path: file, hunks: diffLines(before, after) },
    { ...env, seq: ++seq, type: 'tool.result', itemId, ok: opts.ok ?? true, text: '', truncated: false, images: [] },
  ];
}

test('undoing edits puts files back the way they were, newest first', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(a, lines.join('\n') + '\n');
  const original = fs.readFileSync(a, 'utf8');
  const events = [
    ...edit(a, original.replace('line 2\n', 'line two\n')),
    ...edit(a, fs.readFileSync(a, 'utf8').replace('line 15\n', 'line 15\nnew line\n')),
    ...edit(a, fs.readFileSync(a, 'utf8').replace('line two\n', 'LINE TWO\n')),
  ];
  const r = undoChanges(appliedChanges(events), dir);
  assert.deepEqual(r, { undone: [a], failed: [] });
  assert.equal(fs.readFileSync(a, 'utf8'), original);
});

test('a file the agent made is deleted, and one it deleted comes back', () => {
  const dir = tmpDir();
  const made = path.join(dir, 'new.txt');
  const events = edit(made, 'hello\nworld\n');
  const gone = path.join(dir, 'gone.txt');
  fs.writeFileSync(gone, 'keep me\n');
  // Codex's shape for a deleted file: the old text as one all-minus hunk.
  events.push(
    { seq: ++seq, ts: '', threadId: 't', type: 'edit.diff', itemId: 'del', path: gone, hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-keep me'] }] },
    { seq: ++seq, ts: '', threadId: 't', type: 'tool.result', itemId: 'del', ok: true, text: '', truncated: false, images: [] },
  );
  fs.rmSync(gone);
  const r = undoChanges(appliedChanges(events), dir);
  assert.deepEqual(r.failed, []);
  assert.equal(fs.existsSync(made), false);
  assert.equal(fs.readFileSync(gone, 'utf8'), 'keep me\n');
});

test('a file changed since in a way the diff does not fit is left alone and reported', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  fs.writeFileSync(a, 'one\ntwo\nthree\n');
  const events = edit(a, 'one\nTWO\nthree\n');
  // Alex rewrote the same line afterwards.
  fs.writeFileSync(a, 'one\nzwei\nthree\n');
  const r = undoChanges(appliedChanges(events), dir);
  assert.deepEqual(r.undone, []);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].reason, /changed since/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one\nzwei\nthree\n');
});

test('an edit that moved down the file is still found', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  fs.writeFileSync(a, 'a\nb\nc\nd\ne\nf\ng\n');
  const events = edit(a, 'a\nb\nc\nd\nE\nf\ng\n');
  // Lines added above it later, by hand or a command.
  fs.writeFileSync(a, 'x\ny\na\nb\nc\nd\nE\nf\ng\n');
  const r = undoChanges(appliedChanges(events), dir);
  assert.deepEqual(r.failed, []);
  assert.equal(fs.readFileSync(a, 'utf8'), 'x\ny\na\nb\nc\nd\ne\nf\ng\n');
});

test('only changes that ran count, and a later diff of the same item replaces the earlier one', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  fs.writeFileSync(a, 'one\n');
  const failedEdit = edit(a, 'one\n', { ok: false });
  const events = [
    // Codex sends a patch's diff again as it changes; only the last counts.
    { seq: ++seq, ts: '', threadId: 't', type: 'edit.diff', itemId: 'p', path: a, hunks: diffLines('one\n', 'uno\n') },
    ...edit(a, 'ONE\n', { itemId: 'p' }),
    ...failedEdit,
  ] as PersistedEvent[];
  const changes = appliedChanges(events);
  assert.equal(changes.length, 1);
  const r = undoChanges(changes, dir);
  assert.deepEqual(r.failed, []);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one\n');
});

test('cutPointBefore resumes at the entry before the message, or starts fresh for a session\'s first', () => {
  const lines = [
    { type: 'queue-operation' },
    { uuid: 'att', parentUuid: null, type: 'attachment' },
    { uuid: 'm1', parentUuid: 'att', type: 'user' },
    { uuid: 'a1', parentUuid: 'm1', type: 'assistant' },
    { uuid: 'r1', parentUuid: 'a1', type: 'user' },
    { uuid: 'a2', parentUuid: 'r1', type: 'assistant' },
    { uuid: 'm2', parentUuid: 'a2', type: 'user' },
    'not json',
  ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
  assert.deepEqual(cutPointBefore(lines, 'm2'), { resumeAt: 'a2', first: false });
  assert.deepEqual(cutPointBefore(lines, 'm1'), { first: true });
  assert.equal(cutPointBefore(lines, 'nope'), null);
  // Only a user entry counts as the message.
  assert.equal(cutPointBefore(lines, 'a1'), null);
});

// R15 (2 Dec 2026): the undo wrote through whatever was at the path now, as
// Mike. An agent confined to its folder could swap a file (or a folder) it
// had changed for a link to one outside, or for a named pipe that blocks
// the runner; and a moved thread's diffs are the other machine's paths.
test("undo leaves a file alone that's a link, behind a linked folder, or a pipe now", () => {
  const dir = tmpDir();
  const outside = tmpDir();
  const target = path.join(outside, 'agent.plist');
  // A file the agent emptied (an undo makes it again), then swapped for a
  // link to one outside.
  const a = path.join(dir, 'agent.plist');
  fs.writeFileSync(a, 'payload\n');
  const emptiedA = edit(a, '');
  fs.rmSync(a);
  fs.symlinkSync(target, a);
  // The same in a folder the agent then swapped for a linked one.
  fs.mkdirSync(path.join(dir, 'sub'));
  const b = path.join(dir, 'sub', 'agent.plist');
  fs.writeFileSync(b, 'payload\n');
  const emptiedB = edit(b, '');
  fs.rmSync(path.join(dir, 'sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'sub'));
  const r = undoChanges(appliedChanges([...emptiedA, ...emptiedB]), dir);
  assert.deepEqual(r.undone, []);
  assert.deepEqual(r.failed.map((f) => f.path).sort(), [a, b].sort());
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written outside');
  if (process.platform !== 'win32') {
    const c = path.join(dir, 'c.txt');
    const changed = edit(c, 'x\n');
    fs.rmSync(c);
    execFileSync('mkfifo', [c]);
    const p = undoChanges(appliedChanges(changed), dir);
    assert.deepEqual(p.failed.map((f) => f.path), [c]);
  }
});

test("a moved thread's diffs are shown but never undone here", () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  fs.writeFileSync(a, 'before\n');
  const events = edit(a, 'after\n').map((e) => (e.type === 'edit.diff' ? { ...e, moved: true as const } : e));
  assert.deepEqual(appliedChanges(events), []);
  assert.equal(fs.readFileSync(a, 'utf8'), 'after\n');
});

// Gemini's review of the R15 fix: a link above the thread's folder is
// Mike's own (~/dev on another disk), and doesn't stop an undo there; a hard
// link in the folder is a file elsewhere too; an executable keeps its mode;
// and in a thread moved here before diffs were stamped, nothing from before
// the move's note is undone.
test("undo inside a folder reached through a link works; a hard link doesn't; modes stay", () => {
  const real = tmpDir();
  const linked = path.join(tmpDir(), 'dev');
  fs.symlinkSync(real, linked);
  const a = path.join(linked, 'run.sh');
  fs.writeFileSync(a, '#!/bin/sh\necho one\n');
  fs.chmodSync(a, 0o755);
  const events = edit(a, '#!/bin/sh\necho two\n');
  assert.deepEqual(undoChanges(appliedChanges(events), linked), { undone: [a], failed: [] });
  assert.equal(fs.readFileSync(a, 'utf8'), '#!/bin/sh\necho one\n');
  // Windows has no execute bits: chmod there only sets read-only.
  if (process.platform !== 'win32') assert.equal(fs.statSync(a).mode & 0o777, 0o755);
  const outside = path.join(tmpDir(), 'target.txt');
  const b = path.join(real, 'b.txt');
  fs.writeFileSync(b, 'one\npayload\n');
  const cut = edit(b, 'one\n');
  fs.writeFileSync(outside, 'one\n');
  fs.rmSync(b);
  fs.linkSync(outside, b);
  assert.deepEqual(undoChanges(appliedChanges(cut), real).failed.map((f) => f.path), [b]);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'one\n', 'the file elsewhere is untouched');
});

test("in a thread moved here before diffs were stamped, nothing from before the move is undone", () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.txt');
  fs.writeFileSync(a, 'before\n');
  const before = edit(a, 'after\n');
  const note = { ts: '', threadId: 't', seq: ++seq, type: 'system.note' as const, text: 'Moved from mini to this Mac, in /x.' };
  const later = edit(a, 'later\n');
  assert.deepEqual(appliedChanges([...before, note, ...later]).map((c) => c.seq), [later[0]!.seq]);
});

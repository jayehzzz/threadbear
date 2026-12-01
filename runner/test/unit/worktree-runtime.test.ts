import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORKTREE_RT_FIELDS, worktreeOpOf, worktreeRuntime, type WorktreeRtFields } from '../../src/worktree-runtime.ts';

test('prepare -> archiveRequested -> endPrepare triggers checkArchive cleanly', () => {
  const rt: WorktreeRtFields = {};
  const prep = Promise.resolve();
  assert.equal(worktreeRuntime(rt, { kind: 'beginPrepare', promise: prep }).ok, true);
  assert.equal(worktreeOpOf(rt).kind, 'preparing');

  // Archive arrives during prepare: takeArchive must NOT consume archivePending yet.
  worktreeRuntime(rt, { kind: 'requestArchive' });
  assert.equal(worktreeRuntime(rt, { kind: 'takeArchive' }).out.archiveTaken, false);
  assert.equal(rt.archivePending, true);

  // Cannot start cleanup while preparing.
  assert.equal(worktreeRuntime(rt, { kind: 'beginCleanup', promise: Promise.resolve() }).ok, false);

  // Stale endPrepare promise is ignored.
  assert.deepEqual(worktreeRuntime(rt, { kind: 'endPrepare', promise: Promise.resolve() }).out, { matched: false });
  assert.equal(worktreeOpOf(rt).kind, 'preparing');

  // Real endPrepare returns to idle and signals checkArchive.
  const end = worktreeRuntime(rt, { kind: 'endPrepare', promise: prep });
  assert.equal(end.out.matched, true);
  assert.equal(end.out.checkArchive, true);
  assert.equal(end.out.runTrashCleanup, false);
  assert.equal(worktreeOpOf(rt).kind, 'idle');

  // Now takeArchive consumes archivePending once.
  assert.equal(worktreeRuntime(rt, { kind: 'takeArchive' }).out.archiveTaken, true);
  assert.equal(rt.archivePending, false);
});

test('re-archive arriving during an in-flight cleanup waits until endCleanup instead of being dropped', () => {
  const rt: WorktreeRtFields = {};
  const sweep = Promise.resolve();
  assert.equal(worktreeRuntime(rt, { kind: 'beginCleanup', promise: sweep }).ok, true);

  // Thread re-archived while sweepArchivedWorktrees / settleLostCleanups is running:
  worktreeRuntime(rt, { kind: 'requestArchive' });
  // takeArchive MUST NOT clear archivePending while cleaning is running!
  assert.equal(worktreeRuntime(rt, { kind: 'takeArchive' }).out.archiveTaken, false);
  assert.equal(rt.archivePending, true);

  // When cleanup finishes, endCleanup signals checkArchive so the new archive runs.
  const end = worktreeRuntime(rt, { kind: 'endCleanup', promise: sweep });
  assert.equal(end.out.checkArchive, true);
  assert.equal(worktreeOpOf(rt).kind, 'idle');
  assert.equal(worktreeRuntime(rt, { kind: 'takeArchive' }).out.archiveTaken, true);
});

test('trash handoff: defers to prepare, chains after cleaning, or cleans now when idle', () => {
  // 1. Idle -> cleanNow
  const idle: WorktreeRtFields = {};
  assert.deepEqual(worktreeRuntime(idle, { kind: 'trash' }).out.trashAction, { kind: 'cleanNow' });
  assert.equal(idle.trashed, true);

  // 2. Preparing -> deferToPrepare, then endPrepare signals runTrashCleanup (not checkArchive)
  const prepRt: WorktreeRtFields = {};
  const prep = Promise.resolve();
  worktreeRuntime(prepRt, { kind: 'beginPrepare', promise: prep });
  worktreeRuntime(prepRt, { kind: 'requestArchive' });
  assert.deepEqual(worktreeRuntime(prepRt, { kind: 'trash' }).out.trashAction, { kind: 'deferToPrepare' });
  assert.equal(prepRt.archivePending, false);
  const done = worktreeRuntime(prepRt, { kind: 'endPrepare', promise: prep });
  assert.equal(done.out.runTrashCleanup, true);
  assert.equal(done.out.checkArchive, false);

  // 3. Cleaning -> chainAfterCleaning(wait)
  const cleanRt: WorktreeRtFields = {};
  const cleaning = Promise.resolve();
  worktreeRuntime(cleanRt, { kind: 'beginCleanup', promise: cleaning });
  const tr = worktreeRuntime(cleanRt, { kind: 'trash' });
  assert.deepEqual(tr.out.trashAction, { kind: 'chainAfterCleaning', wait: cleaning });
  assert.equal(worktreeRuntime(cleanRt, { kind: 'endCleanup', promise: cleaning }).out.checkArchive, false);
});

test('only worktree-runtime.ts writes rt.preparing, rt.cleaning, rt.archivePending or rt.trashed in runner/src', () => {
  const srcDir = path.resolve(import.meta.dirname, '../../src');
  const writeRe = new RegExp(`\\b(?:rt|st\\.rt)\\.(${WORKTREE_RT_FIELDS.join('|')})\\s*=|\\bdelete\\s+(?:rt|st\\.rt)\\.(${WORKTREE_RT_FIELDS.join('|')})\\b`);
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.ts') && path.basename(full) !== 'worktree-runtime.ts') {
        const lines = fs.readFileSync(full, 'utf8').split('\n');
        lines.forEach((line, idx) => {
          const code = line.replace(/\/\/.*$/, '');
          if (writeRe.test(code)) offenders.push(`${path.relative(srcDir, full)}:${idx + 1}: ${line.trim()}`);
        });
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, [], 'direct writes to WorktreeRtFields bypass worktreeRuntime');
});

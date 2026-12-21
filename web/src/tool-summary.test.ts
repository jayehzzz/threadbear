// node --test web/src/tool-summary.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDiffLine, describeToolRun } from './tool-summary.ts';

test('describeToolRun matches desktop WorkSummary phrasing and order', () => {
  assert.equal(describeToolRun([]), 'Worked');
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read voice guides' },
      { toolKind: 'read', text: 'Read notes.md' },
      { toolKind: 'read', text: 'Read instructions' },
    ]),
    'Read 3 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read a.ts' },
      { toolKind: 'command', text: 'npm test' },
      { toolKind: 'edit', text: 'Edit a.ts' },
      { toolKind: 'edit', text: 'Edit b.ts' },
    ]),
    'Read a file, ran a command, edited 2 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'search', text: 'Search foo' },
      { toolKind: 'search', text: 'Search bar' },
    ]),
    'Searched twice',
  );
  assert.equal(
    describeToolRun([
      { text: 'Read voice guides' },
      { text: 'Read X instructions' },
    ]),
    'Read 2 files',
  );
});

test('describeToolRun deduplicates repeated reads and edits of the same file', () => {
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read web/src/share.tsx (lines 1-80)' },
      { toolKind: 'read', text: 'Read web/src/share.tsx (lines 81-160)' },
    ]),
    'Read a file',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read src/app.ts:1-40' },
      { toolKind: 'read', text: 'Read src/app.ts:41-90' },
      { toolKind: 'read', text: 'Read src/other.ts:1-20' },
    ]),
    'Read 2 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'edit', text: 'Edit web/src/share.tsx' },
      { toolKind: 'edit', text: 'Edit web/src/share.tsx' },
    ]),
    'Edited a file',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read src/A.ts' },
      { toolKind: 'read', text: 'Read src/a.ts' },
    ]),
    'Read 2 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'NotebookRead' },
      { toolKind: 'read', text: 'NotebookRead' },
    ]),
    'Read 2 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'edit', text: 'Edit 2 files' },
      { toolKind: 'edit', text: 'Edit 2 files' },
    ]),
    'Edited 4 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'Read notes' },
      { toolKind: 'read', text: 'Read notes (1)' },
    ]),
    'Read 2 files',
  );
  assert.equal(
    describeToolRun([
      { toolKind: 'read', text: 'NotebookRead' },
      { toolKind: 'read', text: 'Read #0' },
    ]),
    'Read 2 files',
  );
});

test('classifyDiffLine identifies added, removed, hunk, and context lines', () => {
  assert.equal(classifyDiffLine('+added line'), 'add');
  assert.equal(classifyDiffLine('-removed line'), 'del');
  assert.equal(classifyDiffLine('+++counter;'), 'add');
  assert.equal(classifyDiffLine('---counter;'), 'del');
  assert.equal(classifyDiffLine('+++ counter;'), 'add');
  assert.equal(classifyDiffLine('--- counter;'), 'del');
  assert.equal(classifyDiffLine('++++'), 'add');
  assert.equal(classifyDiffLine('----'), 'del');
  assert.equal(classifyDiffLine('@@ -1,3 +1,4 @@'), 'hunk');
  assert.equal(classifyDiffLine(' unchanged'), 'context');
});

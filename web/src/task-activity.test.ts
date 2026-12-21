// node --test web/src/task-activity.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actor, changeMark, phrases, turns } from './task-activity.ts';

type Case<I, E> = { name: string; input: I; expect: E; differs?: Record<string, string> };
function cases<I, E>(file: URL): Case<I, E>[] {
  const all = (JSON.parse(readFileSync(file, 'utf8')) as { cases: Case<I, E>[] }).cases.filter((c) => !c.differs?.web);
  assert.ok(all.length > 0);
  return all;
}

// The cases the Mac and the iPhone app run too.
test('a change reads as the shared phrases', () => {
  for (const c of cases<string, unknown[]>(new URL('../../shared/cases/task-activity-phrases.json', import.meta.url))) {
    assert.deepEqual(phrases(c.input), c.expect, c.name);
  }
});

test('an entry names the shared actor', () => {
  type In = { by: string; provider?: string; model?: string };
  for (const c of cases<In, string>(new URL('../../shared/cases/task-activity-actor.json', import.meta.url))) {
    assert.equal(actor(c.input.by, c.input.provider, c.input.model), c.expect, c.name);
  }
});

test('a change and the comment written with it are one row, as the shared turns', () => {
  type Row = [string, string, string, string | null];
  for (const c of cases<Row[], [boolean, boolean][]>(new URL('../../shared/cases/task-activity-turns.json', import.meta.url))) {
    const items = c.input.map(([kind, by, createdAt, threadId]) => ({ kind, by, createdAt, ...(threadId ? { threadId } : {}) }));
    assert.deepEqual(turns(items).map((t) => [!!t.change, !!t.comment]), c.expect, c.name);
  }
});

test("a change's mark on the rail is what it touched first", () => {
  assert.equal(changeMark('created', 'Created X'), 'plus');
  assert.equal(changeMark('updated', 'To do → Waiting · Linked thread'), undefined);
  assert.equal(changeMark('updated', 'priority low → high'), 'flag');
  assert.equal(changeMark('updated', 'due none → 2026-01-05'), 'calendar');
  assert.equal(changeMark('updated', 'Unlinked thread'), 'link');
  assert.equal(changeMark('updated', 'Changed tags'), 'tag');
  assert.equal(changeMark('updated', 'Owner Done → Waiting'), 'pencil');
});

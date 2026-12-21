// The done card's Tasks strip on the website, in the Mac's words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeKey, doneTaskRows, type DoneTasks } from './done-tasks.ts';

const strip: DoneTasks = { closes: [{ taskId: 't1', number: 5, title: 'Relay keys', on: false }] };

test('closes read as on the Mac', () => {
  assert.deepEqual(doneTaskRows(strip).map((c) => [c.words, c.state, c.on]), [['Close #5 Relay keys', "Agent says it's finished", false]]);
  assert.deepEqual(doneTaskRows(undefined), []);
});

test('a tick on its way shows at once', () => {
  const [ticking] = doneTaskRows(strip, { key: closeKey('t1'), on: true });
  assert.deepEqual([ticking!.on, ticking!.state, ticking!.tip], [true, 'Closed', 'Closed. Untick to open it again']);
});

test("an older runner's offers are read past", () => {
  const old = { ...strip, offers: [{ text: 'Track: Check the bank', number: 3 }] } as DoneTasks;
  assert.deepEqual(doneTaskRows(old).map((c) => c.taskId), ['t1']);
});

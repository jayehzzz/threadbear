// Another lab's review on the website, worded as the Mac's row says it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingDetail, reviewHeading, reviewSeq, type LabReviewLedger } from './lab-review.ts';
import { fold, type TurnMessage } from './turns.ts';

const ledger: LabReviewLedger = {
  reviewer: 'Codex (codex-1)',
  independent: true,
  rounds: 1,
  threadId: 'r1',
  passed: false,
  findings: [
    { id: 1, round: 1, severity: 'high', claim: 'Drops the session on refresh.', where: 'src/app.ts:3', outcome: 'fixed' },
    { id: 2, round: 1, severity: 'low', claim: 'Logs the token.', outcome: 'disputed', note: 'It logs a hash.' },
  ],
};

test('the heading says who reviewed and how it came out, without the login', () => {
  assert.equal(reviewHeading(ledger), 'Reviewed by Codex: all answered');
  assert.equal(reviewHeading({ ...ledger, rounds: 2, findings: [{ ...ledger.findings[0]!, outcome: undefined }] }), 'Reviewed by Codex, 2 rounds: 1 open');
  assert.equal(reviewHeading({ ...ledger, passed: true, findings: [] }), 'Reviewed by Codex: nothing found');
  assert.equal(reviewHeading({ ...ledger, unstructured: true, findings: [] }), 'Not reviewed · No verdict received');
  assert.equal(reviewHeading({ ...ledger, unstructured: true }), 'Review incomplete · Missing verdict');
});

test("a finding's line says what was done, the note, how serious and where", () => {
  assert.equal(findingDetail(ledger.findings[0]!), 'Fixed · serious · src/app.ts:3');
  assert.equal(findingDetail(ledger.findings[1]!), 'Disputed: It logs a hash.');
  assert.equal(findingDetail({ ...ledger.findings[1]!, outcome: 'parked', note: 'Old.' }), 'Set aside: Old.');
  assert.equal(findingDetail({ id: 3, round: 1, severity: 'medium', claim: 'x' }), 'No answer');
});

test("it goes over its own turn's reply, and nowhere without one", () => {
  const messages = [
    { seq: 1, role: 'user', turn: 'aaaa1111' },
    { seq: 3, role: 'assistant', turn: 'aaaa1111' },
    { seq: 5, role: 'assistant', turn: 'aaaa1111' },
    { seq: 7, role: 'user', turn: 'bbbb2222' },
  ];
  assert.equal(reviewSeq(messages, 'aaaa1111'), 5);
  assert.equal(reviewSeq(messages, 'bbbb2222'), undefined, 'its reply not here yet');
  assert.equal(reviewSeq(messages, undefined), undefined, "an older runner's row");
});

test('when a quiet review round folds into Worked, the review row sits over the initial reply', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 9, 0, s)).toISOString();
  const rows: TurnMessage[] = [
    { seq: 1, role: 'user', text: 'Fix it', turn: 't1', at: at(0) },
    { seq: 2, role: 'tool', text: 'Edit a.ts', turn: 't1', at: at(5) },
    { seq: 3, role: 'assistant', text: 'Fixed and landed.', turn: 't1', at: at(60) },
    { seq: 4, role: 'note', text: 'Hibernating until "Review: Fix it" finishes, or tomorrow at the latest.', at: at(61) },
    { seq: 5, role: 'user', origin: 'runner', text: 'Codex reviewed the change you just made (thread 8fe27872). Its findings, numbered:\n\n#1 [high] a.ts:1: Bug.', turn: 't2', at: at(420) },
    { seq: 6, role: 'tool', text: 'Edit a.ts', turn: 't2', at: at(450) },
    { seq: 7, role: 'assistant', text: 'Fixed #1.', turn: 't2', at: at(600) },
  ];
  const folded = fold(rows, false);
  assert.equal(reviewSeq(rows, 't2', folded), 3);
  const kept = fold(rows, false, 't2');
  assert.equal(reviewSeq(rows, 't2', kept), 7);

  // When a non-review continuation turn replied before the quiet review,
  // the review badge attaches to that latest preceding reply, not the first.
  const multi: TurnMessage[] = [
    { seq: 1, role: 'user', text: 'Ship it', turn: 't1', at: at(0) },
    { seq: 2, role: 'assistant', text: 'Landed; checking restart.', turn: 't1', at: at(30) },
    { seq: 3, role: 'user', origin: 'runner', text: 'The app restarted.', turn: 't2', at: at(100) },
    { seq: 4, role: 'assistant', text: 'Verified live.', turn: 't2', at: at(120) },
    { seq: 5, role: 'user', origin: 'runner', text: 'Codex reviewed the change you just made (thread 8fe27872). Its findings, numbered:\n\n#1 [high] a.ts:1: Bug.', turn: 't3', at: at(200) },
    { seq: 6, role: 'assistant', text: 'Fixed #1.', turn: 't3', at: at(250) },
  ];
  const multiFolded = fold(multi, false);
  assert.equal(reviewSeq(multi, 't3', multiFolded), 4);

  // A historical review round whose asks card Mike answered in the next
  // stretch keeps its reply visible.
  const answered: TurnMessage[] = [
    ...rows,
    { seq: 8, role: 'user', text: 'Approve?\nYes', answers: [{ action: 'Approve?', answer: 'Yes' }], turn: 't3', at: at(700) },
    { seq: 9, role: 'assistant', text: 'Done.', turn: 't3', at: at(710) },
  ];
  const answeredFolded = fold(answered, false);
  assert.ok(answeredFolded.some((i) => i.kind === 'message' && i.m.seq === 7));
});

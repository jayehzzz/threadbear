// Another lab's review of a turn's change (docs/protocol/needs-you.md, "Review by
// another lab"): the thread row's `review` (backend API 76), for the turn its
// `cardTurn` names. Worded as the Mac's row says it (desktop/core
// LabReview::heading and rows/lab_review.rs finding_detail), so the three
// read the same.

export type ReviewFinding = { id: number; round: number; severity: string; claim: string; where?: string; case?: string; outcome?: string; note?: string };
export type LabReviewLedger = { reviewer: string; independent: boolean; rounds: number; threadId: string; passed: boolean; unstructured?: boolean; unchecked?: boolean; findings: ReviewFinding[] };

/** "Reviewed by Codex: all answered". The login ("Codex (codex-1)") is left off. */
export function reviewHeading(r: LabReviewLedger): string {
  const name = r.reviewer.split(' (')[0] || r.reviewer;
  const who = r.independent ? `Reviewed by ${name}` : `Reviewed by a fresh ${name} session`;
  const rounds = r.rounds > 1 ? `, ${r.rounds} rounds` : '';
  const open = r.findings.filter((f) => !f.outcome || f.outcome === 'left').length;
  if (r.unstructured) {
    if (!r.findings.length) return 'Not reviewed · No verdict received';
    return 'Review incomplete · Missing verdict' + (open ? ` · ${open} open` : '');
  }
  const result = r.unchecked
    ? 'last fixes not re-reviewed'
    : r.passed
      ? r.findings.length
        ? 'passed'
        : 'nothing found'
      : open > 0
        ? `${open} open`
        : 'all answered';
  return `${who}${rounds}: ${result}`;
}

export type Outcome = 'fixed' | 'disputed' | 'left' | 'parked' | 'none';

/** What was done about a finding, as its mark and word. */
export function outcomeOf(f: ReviewFinding): { kind: Outcome; word: string } {
  switch (f.outcome) {
    case 'fixed':
      return { kind: 'fixed', word: 'Fixed' };
    case 'disputed':
      return { kind: 'disputed', word: 'Disputed' };
    case 'left':
      return { kind: 'left', word: 'Left for you' };
    case 'parked':
      return { kind: 'parked', word: 'Set aside' };
    default:
      return { kind: 'none', word: 'No answer' };
  }
}

/** The line under a finding: what was done, the agent's note, how serious, and where. */
export function findingDetail(f: ReviewFinding): string {
  let detail = outcomeOf(f).word;
  if (f.note) detail += `: ${f.note}`;
  if (f.severity === 'high') detail += ' · serious';
  if (f.where) detail += ` · ${f.where}`;
  return detail;
}

type ReviewMessage = { seq: number; role: string; origin?: string; turn?: string; plan?: boolean };
type ReviewItem =
  | { kind: 'message'; m: ReviewMessage }
  | { kind: 'worked'; items: ReviewItem[] }
  | { kind: 'tools'; items: { seq: number; turn?: string }[] }
  | { kind: 'gap' }
  | { kind: 'note' }
  | { kind: 'reply' };

function maxTurnSeq(item: ReviewItem, cardTurn: string): number | undefined {
  if (item.kind === 'message') return item.m.turn === cardTurn ? item.m.seq : undefined;
  if (item.kind === 'tools') {
    let best: number | undefined;
    for (const m of item.items) if (m.turn === cardTurn && (best === undefined || m.seq > best)) best = m.seq;
    return best;
  }
  if (item.kind === 'worked') {
    let best: number | undefined;
    for (const child of item.items) {
      const s = maxTurnSeq(child, cardTurn);
      if (s !== undefined && (best === undefined || s > best)) best = s;
    }
    return best;
  }
  return undefined;
}

/**
 * The seq of the reply the review goes over: the last visible assistant
 * message of `cardTurn`, or (when `items` is given and `cardTurn` was a quiet
 * review round folded into `Worked for …`) the last visible reply in that
 * stretch preceding `cardTurn` (else the first visible reply in that stretch).
 * None when that turn isn't loaded, or the row is an older runner's with no
 * turn: not shown, rather than on the wrong reply.
 */
export function reviewSeq(messages: ReviewMessage[], cardTurn: string | undefined, items?: ReviewItem[]): number | undefined {
  if (!cardTurn) return undefined;
  if (items) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind === 'message' && item.m.role === 'assistant' && !item.m.plan && item.m.turn === cardTurn) {
        return item.m.seq;
      }
    }
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind !== 'worked') continue;
      const cardSeq = maxTurnSeq(item, cardTurn);
      if (cardSeq === undefined) continue;
      let before: number | undefined;
      let first: number | undefined;
      for (let j = i + 1; j < items.length; j++) {
        const next = items[j]!;
        if (next.kind === 'message' && next.m.role === 'user' && next.m.origin !== 'runner') break;
        if (next.kind === 'message' && next.m.role === 'assistant' && !next.m.plan) {
          if (first === undefined) first = next.m.seq;
          if (next.m.seq < cardSeq) before = next.m.seq;
        }
      }
      return before ?? first;
    }
    return undefined;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && !m.plan && m.turn === cardTurn) return m.seq;
  }
  return undefined;
}

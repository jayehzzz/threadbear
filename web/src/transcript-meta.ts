// Pure transcript layout metadata shared by TranscriptRows (transcript-rows.tsx)
// and tested without React: turn anchor ids (#turn-1, #turn-2, ...) and per-turn
// duration + surfaced work-picture tracking.
import { startsTurn, type Item, type TurnMessage } from './turns.ts';

function collectSeqs<M extends TurnMessage>(item: Item<M>): number[] {
  if (item.kind === 'message' || item.kind === 'note' || item.kind === 'reply') return [item.m.seq];
  if (item.kind === 'tools') return item.items.map((m) => m.seq);
  if (item.kind === 'gap') return [];
  return item.items.flatMap(collectSeqs);
}

// Maps each top-level turn's opening item index to its legacy `#turn-N` anchor
// id (matching splitTurns 1-based numbering so existing /s/<slug>#turn-3 links
// keep jumping to the right turn).
export function mapTurnAnchorIds<M extends TurnMessage>(items: readonly Item<M>[]): Map<number, string> {
  const anchors = new Map<number, string>();
  let turnNumber = 0;
  items.forEach((item, index) => {
    const isStarter = item.kind === 'message' && startsTurn(item.m);
    if (isStarter || turnNumber === 0) {
      turnNumber += 1;
      anchors.set(index, `turn-${turnNumber}`);
    }
  });
  return anchors;
}

// Maps each turn's final assistant message seq to its duration in ms, plus any
// unreferenced pictures from that turn's folded work (for public shares), and
// tracks which inner seqs had their pictures surfaced so opening the fold does
// not show the same picture twice.
export function mapTurnMeta<M extends TurnMessage, P>(
  items: readonly Item<M>[],
  after: ReadonlyMap<number, P[]>,
): { durations: Map<number, number>; workPics: Map<number, P[]>; surfacedSeqs: Set<number> } {
  const durations = new Map<number, number>();
  const workPics = new Map<number, P[]>();
  const surfacedSeqs = new Set<number>();
  let starterAt: number | undefined;
  let lastReplySeq: number | undefined;
  let lastReplyAt: number | undefined;
  let pendingPics: P[] = [];
  let pendingSeqs: number[] = [];

  const flush = () => {
    if (lastReplySeq !== undefined) {
      if (starterAt !== undefined && lastReplyAt !== undefined) {
        const ms = lastReplyAt - starterAt;
        if (Number.isFinite(ms) && ms >= 1000) durations.set(lastReplySeq, ms);
      }
      if (pendingPics.length) {
        workPics.set(lastReplySeq, pendingPics);
        for (const seq of pendingSeqs) surfacedSeqs.add(seq);
      }
    }
    starterAt = undefined;
    lastReplySeq = undefined;
    lastReplyAt = undefined;
    pendingPics = [];
    pendingSeqs = [];
  };

  for (const item of items) {
    if (item.kind === 'message' && startsTurn(item.m)) {
      flush();
      const parsed = Date.parse(item.m.at);
      starterAt = Number.isFinite(parsed) ? parsed : undefined;
      continue;
    }
    if (item.kind === 'worked') {
      for (const seq of collectSeqs(item)) {
        const pics = after.get(seq);
        if (pics?.length) {
          pendingPics.push(...pics);
          pendingSeqs.push(seq);
        }
      }
      continue;
    }
    if (item.kind === 'message' && item.m.role === 'assistant') {
      lastReplySeq = item.m.seq;
      const parsed = Date.parse(item.m.at);
      lastReplyAt = Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  flush();
  return { durations, workPics, surfacedSeqs };
}

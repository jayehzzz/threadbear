// What projects.ts and the librarian read and change through the Runner: thread records, gists and edits.
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { PersistedEvent, ThreadSummary } from '../protocol.ts';
import { ErrorCode, RpcError, sentByAgent } from '../protocol.ts';
import type { ThreadRecord } from '../store.ts';
import { cutOut } from '../store.ts';

// What the librarian reads of an event: Mike's messages (from the phone is
// still Mike talking) and its agent's words, nothing else.
function gistOf(e: PersistedEvent): { who: 'user' | 'assistant'; text: string; images?: number } | undefined {
  if (e.type === 'user.message' && (e.origin === undefined || e.origin === 'phone') && !e.notOwner) return { who: 'user', text: e.text, ...(e.images?.length ? { images: e.images.length } : {}) };
  if (e.type === 'assistant.text' && e.text.trim()) return { who: 'assistant', text: e.text };
  return undefined;
}

// What a wait on a thread for something in particular goes by (hibernation.ts,
// waitMet; the librarian's waited-on look): what gistOf reads, less another
// thread's message to it, which asks for the work rather than shows it.
function workSaid(e: PersistedEvent): ReturnType<typeof gistOf> {
  const said = gistOf(e);
  return said && !(said.who === 'user' && sentByAgent(said.text)) ? said : undefined;
}

export const projectsHostPart = {
  // Every thread's record, put away ones included. Read only.
  threadRecords(this: Runner): ThreadRecord[] {
    return [...this.threads.values()].filter((t) => !t.rt.deleted).map((t) => t.rec);
  },

  // A thread id from a full id or unique prefix; -32004 otherwise.
  resolveThread(this: Runner, idOrPrefix: string): string {
    const t = typeof idOrPrefix === 'string' && idOrPrefix ? this.findThread(idOrPrefix) : undefined;
    if (!t) throw new RpcError(ErrorCode.threadNotFound, `Thread not found: ${idOrPrefix}`);
    return t.id;
  },

  // Changes a thread's record for projects.ts, saves it and sends its
  // summary; `note` goes in the transcript. The agent hears about a new
  // project with its next message (projectNews).
  editThread(this: Runner, threadId: string, edit: (rec: ThreadRecord) => void, say: { note?: string } = {}): ThreadSummary {
    const st = this.mustGet(threadId);
    edit(st.rec);
    if (say.note) this.emit(st, { type: 'system.note', text: say.note }, st.rt.turn?.turnId);
    this.markDirty(st);
    return this.summary(st);
  },

  // Sends these threads' summaries again; their patches are read again on
  // the way, since a project's folders may have changed.
  touchThreads(this: Runner, threadIds: string[]): void {
    this.forgetFolders();
    for (const id of threadIds) {
      const st = this.threads.get(id);
      if (!st) continue;
      if (st.rt.patches) st.rt.patches.at = -Infinity;
      this.markDirty(st);
    }
  },

  // The first user message and the last few messages of a thread, as plain
  // text, for the librarian.
  // `images` counts what a message had attached: the librarian only gets the
  // words, so it has to know when they're pointing at a picture.
  threadGist(this: Runner, threadId: string, opts: { recent?: number; chars?: number } = {}): { first?: string; firstImages?: number; recent: { who: 'user' | 'assistant'; text: string; images?: number }[] } {
    const st = this.mustGet(threadId);
    const chars = opts.chars ?? 600;
    const cut = (t: string) => (t.length > chars ? t.slice(0, chars) + '…' : t);
    const opening = this.opening(st.rec.id, st.rec);
    const first = opening.text;
    const log = this.store.log(st.rec.id);
    const recent: { who: 'user' | 'assistant'; text: string; images?: number }[] = [];
    const want = opts.recent ?? 6;
    // Back from the end a page at a time until there are enough.
    for (let to = log.lastSeq; to >= 1 && recent.length < want; to -= 200) {
      const page = log.read(Math.max(1, to - 199), to);
      for (const e of page.reverse()) {
        if (recent.length >= want) break;
        const said = cutOut(st.rec, e.seq) ? undefined : gistOf(e);
        if (said) recent.unshift({ ...said, text: cut(said.text) });
      }
    }
    return { first: first ? cut(first) : undefined, ...(opening.images ? { firstImages: opening.images } : {}), recent };
  },

  // Mike's latest message in a thread (rec.lastMikeSeq), what its agent
  // last said before it (the question he was answering) and what it has
  // said since, each cut to `chars`: what the librarian goes by when it
  // checks whether he has already settled another thread's ask here
  // (cross-thread.ts, "Asks settled elsewhere"). Read from his message
  // itself, not the gist's last few: a long turn's progress notes push it out.
  // `seqs`: earlier messages of his the same check covers (two sent within
  // its few seconds), read with it, oldest first, the room shared between
  // them so the latest is never the one cut off. Nothing for a message
  // since cut out by an edit, one that reads as another thread's, or the
  // opening message of a thread something else started (a tool's or the
  // runner's prompt, which he never wrote), and nothing while what he said
  // doesn't stand (ownerStands).
  ownerSaid(this: Runner, threadId: string, opts: { chars?: number; seqs?: number[] } = {}): { seq: number; at: string; from: number; said: string; before?: string; after?: string } | undefined {
    const st = this.threads.get(threadId);
    const seq = st?.rec.lastMikeSeq;
    if (!st || st.rt.deleted || !seq || !this.ownerStands(threadId, seq)) return undefined;
    const chars = opts.chars ?? 1500;
    // Its start and its end, as a take-back comes last ("…actually, wait").
    const cut = (t: string, max = chars) => (t.length > max ? `${t.slice(0, Math.ceil(max * 0.6))} … ${t.slice(-Math.floor(max * 0.4))}` : t);
    const log = this.store.log(st.rec.id);
    if (seq > log.lastSeq) return undefined;
    // The message the thread opened with, when something other than him
    // started it: by its place in the log, so one he sends before its agent
    // has said anything, or an edit of it, is still his.
    const opened = st.rec.startedBy ? log.read(1, Math.min(log.lastSeq, 50)).find((e) => e.type === 'user.message')?.seq : undefined;
    const his = (at: number) => {
      const e = at === opened || cutOut(st.rec, at) ? undefined : log.read(at, at)[0];
      const g = e && gistOf(e);
      return e && g?.who === 'user' && g.text.trim() && !sentByAgent(g.text) ? { seq: at, text: g.text, ts: e.ts } : undefined;
    };
    const last = his(seq);
    if (!last) return undefined;
    const earlier = [...new Set(opts.seqs ?? [])]
      .filter((x) => Number.isInteger(x) && x >= 1 && x < seq)
      .sort((x, y) => x - y)
      .slice(-2)
      .flatMap((x) => his(x) ?? []);
    const first = earlier[0]?.seq ?? seq;
    // The nearest of its agent's words in a range, read back from its end.
    const agentIn = (from: number, to: number): { text?: string } => {
      for (let end = to; end >= from; end -= 200) {
        for (const e of log.read(Math.max(from, end - 199), end).reverse()) {
          const g = cutOut(st.rec, e.seq) ? undefined : gistOf(e);
          if (g?.who === 'assistant') return { text: cut(g.text) };
        }
      }
      return {};
    };
    // Back and forward no further than 400 events: a long turn's tool calls
    // aren't all read for one line.
    const before = agentIn(Math.max(1, first - 400), first - 1).text;
    const after = agentIn(Math.max(seq + 1, log.lastSeq - 399), log.lastSeq).text;
    const each = Math.floor(chars / (earlier.length + 1));
    const said = [...earlier, last].map((m) => cut(m.text, each)).join('\n');
    return { seq, at: last.ts, from: first, said, ...(before ? { before } : {}), ...(after ? { after } : {}) };
  },

  // Only the last words from this turn, never a report from before
  // a retry or a deleted message. No tools or other agents' notes.
  latestTaskReport(this: Runner, threadId: string): { seq: number; at: string; said: string } | undefined {
    const st = this.mustGet(threadId);
    const log = this.store.log(threadId);
    for (const e of log.read(Math.max(1, log.lastSeq - 79), log.lastSeq).reverse()) {
      if (e.type === 'turn.started' || e.type === 'user.message') return undefined;
      if (e.type === 'assistant.text' && !cutOut(st.rec, e.seq) && e.text.trim()) {
        return { seq: e.seq, at: e.ts, said: e.text.slice(-2000) };
      }
    }
    return undefined;
  },

  // What a thread has said after `seq` that a wait on it for something in
  // particular goes by (workSaid): the last `n` of it, oldest first, each
  // cut to `chars`; with `agent`, only its agent's words. A wait has nothing
  // to go by until there's some (hibernation.ts, saidSince). Read back from
  // the end, never past `seq`, and picked before it's counted: taking the
  // gist's last six and then leaving out other threads' messages let six of
  // them hide a report (Codex's and Gemini's reviews, 3 Dec 2026).
  saidAfter(this: Runner, threadId: string, seq: number, opts: { n?: number; chars?: number; agent?: true } = {}): { who: 'user' | 'assistant'; text: string; images?: number; seq: number }[] {
    const st = this.mustGet(threadId);
    const log = this.store.log(st.rec.id);
    const n = opts.n ?? 6;
    const chars = opts.chars ?? 600;
    const out: { who: 'user' | 'assistant'; text: string; images?: number; seq: number }[] = [];
    for (let to = log.lastSeq; to > seq && out.length < n; to -= 200) {
      for (const e of log.read(Math.max(seq + 1, to - 199), to).reverse()) {
        const said = cutOut(st.rec, e.seq) ? undefined : workSaid(e);
        if (!said || (opts.agent && said.who !== 'assistant')) continue;
        out.unshift({ ...said, text: said.text.length > chars ? said.text.slice(0, chars) + '…' : said.text, seq: e.seq });
        if (out.length >= n) break;
      }
    }
    return out;
  },

  // The seq ranges edits cut out of the thread (docs/protocol/threads.md, "Editing
  // a message").
  cuts(this: Runner, threadId: string): { from: number; to: number }[] {
    return [...(this.mustGet(threadId).rec.rewinds ?? [])];
  },

  // What a thread has said since `seq`: how much of Mike's and the
  // agent's text, and whether any of it has a link. The librarian skips a
  // catch-up look when there's little.
  threadSince(this: Runner, threadId: string, seq: number): { chars: number; links: boolean } {
    const st = this.mustGet(threadId);
    const log = this.store.log(st.rec.id);
    let chars = 0;
    let links = false;
    for (let from = seq + 1; from <= log.lastSeq; from += 500) {
      for (const e of log.read(from, Math.min(log.lastSeq, from + 499))) {
        if (cutOut(st.rec, e.seq)) continue;
        const text = e.type === 'user.message' && (e.origin === undefined || e.origin === 'phone') && !e.notOwner ? e.text : e.type === 'assistant.text' ? e.text : '';
        chars += text.trim().length;
        if (!links && /https?:\/\//.test(text)) links = true;
      }
    }
    return { chars, links };
  },
};

export type ProjectsHostPart = RunnerPart<typeof projectsHostPart>;

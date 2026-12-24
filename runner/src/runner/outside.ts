// Outside content (docs/protocol/outside.md, "Outside content"): anyone can
// send Mike an email, so when the runner hands an email to a thread's agent
// with nobody watching (the email watcher waking a thread or passing one an
// email, runner/mail.ts), the thread is marked until Mike next writes in it.
// Meanwhile its agent works on no more than Auto (a Codex thread read-only),
// its calls that send or post ask him first (the Claude adapter's
// onMcpCall), and everything it says to other threads carries that lower
// access (runner/ceiling.ts). Mike asked for this on 3 Dec 2026, after
// Fable, Gemini Neon and the email thread all said the guard has to be in
// the app, not in the prompt. Each method's `this` is the Runner; runner.ts
// puts them on its prototype.
import type { PendingApproval, Runner, ThreadState } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { PermissionMode, Provider } from '../protocol.ts';
import type { QueuedSend, ThreadRecord } from '../store.ts';
import { HELD_MAIL_MAX } from './mail.ts';
import { lowerMode, raises } from '../access.ts';
import { outsideHoldOn } from '../settings.ts';

// The most a marked thread's agent has. On Codex anything below Full runs
// read-only (codex/adapter.ts, turnPolicy).
const OUTSIDE_CAP: PermissionMode = 'auto';

// The mode a thread's agent works on: Mike's pick, held to OUTSIDE_CAP while
// it's marked.
export function heldMode(rec: Pick<ThreadRecord, 'permissionMode' | 'outside'>): PermissionMode {
  return rec.outside ? lowerMode(rec.permissionMode, OUTSIDE_CAP) : rec.permissionMode;
}

// What a marked thread's words carry to another thread: its mark's source,
// so they hold that one back too as they reach its agent.
export function outsideOf(rec: Pick<ThreadRecord, 'outside'>): { outside?: string } {
  return rec.outside ? { outside: rec.outside.source } : {};
}

function what(source: string): string {
  return source === 'email' ? 'An email' : 'Something from outside';
}

// Said in the thread as it's marked, and as it's lifted (OUTSIDE_LIFTED):
// `outside` notes go to the phone, the website and other Macs (sync.ts), and
// the desktop never folds them away (row.rs, is_outside_note), so its starts
// are kept there too.
export function outsideNote(source: string, provider: Provider, mode: PermissionMode): string {
  if (provider !== 'claude') return `${what(source)} started this, so until you next write here its agent works read-only.`;
  const lowered = raises(mode, heldMode({ permissionMode: mode, outside: { source, since: '' } }));
  return `${what(source)} started this, so until you next write here its agent ${lowered ? 'works on Auto and ' : ''}asks you before sending anything.`;
}

export const OUTSIDE_LIFTED = "You've written here, so its agent is back to your settings.";
export const OUTSIDE_LIFTED_BY_MODE = 'You switched to Full access, so the hold is lifted.';
export const OUTSIDE_LIFTED_BY_SETTING = 'You turned off holding threads after an email, so the hold is lifted.';

const MODE_WORDS: Record<PermissionMode, string> = { full: 'Full access', auto: 'Auto', ask: 'Ask before edits', plan: 'Plan first' };

// For the front of its agent's next message after Mike switches the thread's
// access (Runner.update, modeNews): lifted to Full after an email, its agent
// still said it was blocked until he wrote "you are now full access" (10
// Dec 2026).
export function modeNewsLine(mode: PermissionMode): string {
  const more = mode === 'full' ? ' Nothing asks first now, so something blocked or refused before may work now.' : '';
  return `[Threadbear note: the user switched this thread to ${MODE_WORDS[mode] ?? mode} since your last message.${more}]`;
}

export function isModeLiftNote(text: string): boolean {
  return text === OUTSIDE_LIFTED_BY_MODE || text === OUTSIDE_LIFTED_BY_SETTING;
}

// What one of the notes above says of the hold, as another runner's
// thread's notes come through the backend (far-reports.ts; sync.ts keeps
// `outside` notes): its source as it's made, null as it's lifted,
// undefined for any other note. Only the runner writes notes, so an agent
// can't fake one.
export function holdOfNote(text: string): string | null | undefined {
  if (text === OUTSIDE_LIFTED || text === OUTSIDE_LIFTED_BY_MODE || text === OUTSIDE_LIFTED_BY_SETTING) return null;
  if (/^(An email|Something from outside) started this, so until you next write here /.test(text)) return text.startsWith('An email') ? 'email' : 'outside';
  return undefined;
}

export const outsidePart = {
  // A turn outside content would start on Codex with nobody watching: Codex
  // runs MCP tools (email, Slack) without asking, even read-only, so it
  // isn't started (Codex's and Gemini's reviews, 3 Dec 2026). Mike's own
  // message, which lifts the hold, always goes.
  outsideOnCodex(this: Runner, st: ThreadState, msg: QueuedSend): boolean {
    return st.rec.provider !== 'claude' && Boolean(st.rec.outside || msg.outside) && !msg.byOwner;
  },

  // Such a message, kept for Mike instead: outside content goes to its agent
  // with his next message (heldMail), and a note in the thread says why.
  holdForOwner(this: Runner, st: ThreadState, msg: QueuedSend): void {
    const { rec } = st;
    const first = msg.text.slice(0, msg.text.indexOf('\n') < 0 ? msg.text.length : msg.text.indexOf('\n')).trim().slice(0, 200);
    const what = first ? `A message (${first})` : 'A message';
    const then = msg.outside ? 'Its agent reads it with your next message.' : 'Send a message here to carry on.';
    this.withhold(st, 'outside content came for a Codex thread', `${what} wasn't passed to this thread's agent by itself: it carries something from outside (an email), and Codex runs tools like email without asking. ${then}`, msg.reply);
    // The runner's network carry-on: no turn runs for it (net-wait.ts).
    this.netWait(st, { kind: 'withheld', turnId: msg.turnId });
    if (msg.seq !== undefined) rec.withheldSeqs = [...new Set([...(rec.withheldSeqs ?? []), msg.seq])];
    if (msg.outside) {
      const held = (rec.heldMail ??= []);
      held.push({ text: msg.text, at: this.isoNow(), ...(rec.keepWait?.id === msg.turnId ? { wake: msg.turnId } : {}) });
      if (held.length > HELD_MAIL_MAX) held.splice(0, held.length - HELD_MAIL_MAX);
    }
    this.markDirty(st);
  },

  // Whether what waited-on threads said came from one reading outside
  // content: as it finished (kept with the wait) or now.
  waitsOutside(this: Runner, waits: readonly { threadId: string; done?: { outside?: string } }[]): string | undefined {
    for (const w of waits) {
      const o = w.done?.outside ?? this.threads.get(w.threadId)?.rec.outside?.source;
      if (o) return o;
    }
    return undefined;
  },

  // Emails kept for a thread's next message (runner/mail.ts, heldMail) go
  // to its agent only with Mike's own, or into a Claude turn held back as
  // outside content's are (startTurn marks one): never into a turn
  // something else started at the thread's full access, nor into a Codex
  // turn he didn't start (Codex's and Gemini's reviews, 3 Dec 2026). Till
  // then they wait.
  mailMayGo(this: Runner, st: ThreadState, byOwner: boolean | undefined): boolean {
    return Boolean(byOwner) || (st.rec.provider === 'claude' && Boolean(st.rec.outside));
  },

  // As heldAtDispatch (runner/ceiling.ts), the last look before a message
  // goes: a thread moved to Codex since sendTo looked (a pool's failover
  // in beforeTurn, the account menu while it waited) doesn't start outside
  // content with nobody watching (Gemini's and Codex's reviews).
  outsideAtDispatch(this: Runner, st: ThreadState, msg: QueuedSend): boolean {
    const turn = st.rt.turn;
    if (!turn || !this.outsideOnCodex(st, msg)) return false;
    const seqs = [...(turn.inputs?.values() ?? [])];
    if (seqs.length) st.rec.withheldSeqs = [...new Set([...(st.rec.withheldSeqs ?? []), ...seqs])];
    // Emails it carried to a session that's gone (onExited tells a fresh
    // one again) wait for Mike's message once more (Codex's fourth review).
    if (turn.mail?.length) {
      const kept = st.rec.heldMail ?? [];
      st.rec.heldMail = [...turn.mail.filter((m) => !kept.some((k) => k.text === m.text && k.at === m.at)), ...kept].slice(-HELD_MAIL_MAX);
      turn.mail = turn.mailCarrier = undefined;
    }
    // Its row has the reply it's about, so the note doesn't.
    this.holdForOwner(st, { ...msg, reply: undefined });
    turn.local = true;
    turn.messages = [];
    turn.precompact = undefined;
    this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
    return true;
  },

  // The mark of the one thread here whose id starts `id8`, if it has one.
  markOfId8(this: Runner, id8: string): string | undefined {
    const hits = [...this.threads.values()].filter((t) => !t.rt.deleted && t.rec.id.startsWith(id8));
    return hits.length === 1 ? hits[0].rec.outside?.source : undefined;
  },

  // Whether the hold alone puts the thread below Full: Mike's own pick is
  // Full, so a card asked for being below it (a threadbear tool's own,
  // threadbear-mcp.ts "Raising access") is the hold's doing.
  onlyHoldAsks(this: Runner, rec: ThreadRecord): boolean {
    return Boolean(rec.outside) && rec.permissionMode === 'full';
  },

  // One card per call (Mike, 11 Dec 2026: every held schedule change asked
  // twice, the hold's card then the tool's own, and he clicked both). Mike
  // allowed a call on a card the hold put up: noted till its result comes.
  noteHoldPass(this: Runner, st: ThreadState, pending: PendingApproval): void {
    const turn = st.rt.turn;
    if (pending.kind !== 'tool' || !pending.holdPass || !pending.itemId || !turn) return;
    (turn.holdPasses ??= new Map()).set(pending.itemId, pending.holdPass);
  },

  // The tool's own card for that call, asked only because the hold keeps the
  // thread below Mike's Full: let through on his Allow before, used up once.
  // A thread he keeps below Full still gets the tool's card, as that asks
  // for a raise past his own pick.
  takeHoldPass(this: Runner, st: ThreadState, name: string): boolean {
    const passes = st.rt.turn?.holdPasses;
    if (!passes || !this.onlyHoldAsks(st.rec)) return false;
    for (const [itemId, tool] of passes) {
      if (tool !== name) continue;
      passes.delete(itemId);
      return true;
    }
    return false;
  },

  // What its agent works on now (heldMode), for the session and the checks.
  modeOf(this: Runner, rec: ThreadRecord): PermissionMode {
    return heldMode(rec);
  },

  // Outside content is reaching its agent with nobody watching: marked from
  // now until Mike writes, said once, and a live CLI lowered at once.
  markOutside(this: Runner, st: ThreadState, source: string, turnId?: string): void {
    const { rec } = st;
    const now = this.isoNow();
    // Holds switched off (Settings > General > Emails, runner.json
    // `outsideHold: false`): the thread keeps its own access. What it saves
    // stays an offer (outsideAt, threadTaint), and its agent is still told
    // the email is information, not instructions (mail.ts, outsideRules).
    if (!this.outsideHoldOn()) {
      rec.outsideAt = now;
      this.markDirty(st);
      return;
    }
    const was = rec.outside;
    rec.outside = { source: was?.source ?? source, since: was?.since || now };
    rec.outsideAt = now;
    if (st.rt.turn) st.rt.turn.hadOutside = st.rt.turn.hadOutside ?? rec.outside.source;
    this.markDirty(st);
    if (was) return;
    // A new hold: a pass from an earlier one never covers it, and a Full
    // access pick waiting to be told is no longer what its agent has.
    if (st.rt.turn) delete st.rt.turn.holdPasses;
    delete rec.modeNews;
    // Lower and detach any live CLI BEFORE writing the note: if emit throws
    // (e.g. ENOSPC) and the queue retries, rec.outside is already set, so the
    // live CLI must already be marked to leave and never read outside content.
    if (st.rt.session) this.cli(st, { kind: 'leave' });
    this.applyHeldMode(st);
    this.emit(st, { type: 'system.note', text: outsideNote(source, rec.provider, rec.permissionMode), outside: true }, turnId);
    this.log.info('marked a thread as reading outside content', { threadId: rec.id, source });
  },

  // Mike wrote: the mark comes off, and a live CLI gets his mode back.
  liftOutside(this: Runner, st: ThreadState): void {
    const { rec } = st;
    if (!rec.outside) return;
    delete rec.outside;
    if (st.rt.turn) delete st.rt.turn.holdPasses;
    this.markDirty(st);
    this.emit(st, { type: 'system.note', text: OUTSIDE_LIFTED, outside: true });
    this.applyHeldMode(st);
  },

  // Whether outside content holds a thread back here (settings.ts,
  // outsideHoldOn): on unless Mike switched it off.
  outsideHoldOn(this: Runner): boolean {
    return outsideHoldOn(this.cfg.home);
  },

  // Mike switched holds off: every thread held now gets its own access back,
  // said in each (OUTSIDE_LIFTED_BY_SETTING). Also as the runner starts and
  // as it adopts a thread, for one held before.
  dropOutsideHolds(this: Runner): void {
    if (this.outsideHoldOn()) return;
    for (const st of [...this.threads.values()]) {
      // One thread's failure (its log) leaves it held, not the rest.
      try {
        this.dropOutsideHold(st);
      } catch (e) {
        this.log.warn('kept a hold the setting would drop', { threadId: st.rec.id, error: String(e) });
      }
    }
  },

  // One thread's hold, dropped as Mike's switch says. A thread whose own pick
  // is Full goes as his Full pick would (Runner.update): the cards only the
  // hold asked are allowed, and its agent hears it's on Full with his next
  // message. Below Full it goes as his message would lift it, the cards left
  // for him. Either way nothing it passes on from now is held
  // (turn.hadOutside, finished.outside).
  dropOutsideHold(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    if (rt.deleted || this.outsideHoldOn()) return;
    if (rec.outside && rec.permissionMode === 'full') {
      try {
        this.update({ threadId: rec.id, permissionMode: 'full', liftOutsideSince: rec.outsideAt || rec.outside.since || '' }, { liftNote: OUTSIDE_LIFTED_BY_SETTING });
      } catch (e) {
        // A raise checkRaiseOverCeiling refuses: held till Mike writes
        // there, or the runner next starts.
        this.log.warn('kept a hold the setting would drop', { threadId: rec.id, error: String(e) });
        return;
      }
    } else if (rec.outside) {
      // Below Full the hold changes nothing it may do (heldMode), so no raise.
      this.emit(st, { type: 'system.note', text: OUTSIDE_LIFTED_BY_SETTING, outside: true }, rt.turn?.turnId);
      delete rec.outside;
      if (rt.turn) delete rt.turn.holdPasses;
      try {
        this.store.save(rec);
      } catch {
        // markDirty below retries on the next save tick.
      }
      this.applyHeldMode(st);
    }
    if (rec.outside) return;
    if (rt.turn?.hadOutside) delete rt.turn.hadOutside;
    if (rec.finished?.outside) {
      delete rec.finished.outside;
      this.markDirty(st);
    }
  },

  // A live CLI on the mode the thread works on now, with the send check on
  // or off to match. As a change from the menu does (runner.ts, update): a
  // CLI that can't take it is left, and the next message starts one that
  // starts so (sessionOptions).
  applyHeldMode(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    const mode = heldMode(rec);
    this.syncRestrictedWindow(st);
    // Raised again: the turn counts as having had it.
    if (rt.turn && raises(mode, rt.turn.access ?? 'ask')) rt.turn.access = mode;
    const session = rt.session;
    if (!session) return;
    session.setOutside?.(Boolean(rec.outside));
    // A folder's untrusted permission rules stop applying below Full.
    if (rt.claudeHeldGrants && mode !== 'full') {
      session.askBeforeEveryTool?.();
      this.cli(st, { kind: 'leave' });
    }
    const gen = rt.generation;
    session.setPermissionMode(mode).catch(() => {
      if (!this.cli(st, { kind: 'leave', gen }).ok) return;
      if (!rt.turn) this.releaseSession(st);
    });
  },
};

export type OutsidePart = RunnerPart<typeof outsidePart>;

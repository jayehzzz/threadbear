// The "Add this rule" card (experiments/memoryVault.md). Each rule a
// thread's agent proposed with propose_rule during a turn becomes an ask on
// the card that turn ends with, written here from the stored proposal (a
// signed append: its file and its exact line, AppendProposal in
// memory-vault.ts), never from the agent's words, and drawn literally on the
// Mac, phone and web (literal). Mike's Add approves exactly that proposal
// and Skip dismisses it, by the same path as Librarian > Memory's buttons,
// and only once the proposal's signed line and file are what the card
// showed (settleRuleAsk), so nothing in thread.json can swap what Add does.
// Only his answer from his own apps counts: the runner matches it to the ask
// it put up (Runner.settleRuleAnswers), and a thread's key never sends
// answers (rpc-gate.ts), so an agent can neither answer the card nor forge one.
import crypto from 'node:crypto';
import type { Ask } from './protocol.ts';
import type { AppendProposal, MemoryVault, RuleProposalNote } from './memory-vault.ts';

// Cards a turn's rules get at most; the rest wait in Librarian, as the last card says.
export const MAX_RULE_CARDS = 3;
export const RULE_ADD = 'Add';
export const RULE_SKIP = 'Skip';
// Under needs.ts's MAX_ACTION (500), with room for the last card's note. A
// rule that can't be shown whole gets no card: Librarian shows it.
const MAX_QUESTION = 420;

// What the runner needs of the vault (main.ts, from MemoryVault and its RPC methods).
export type RuleProposalHost = {
  // The memoryVault experiment is on: while it's off, cards are left as they are.
  on?(): boolean;
  // A pending append proposal, its signature checked, or undefined once it's gone.
  change(id: string): AppendProposal | undefined;
  // Mike's Add or Skip: memoryVault.approveProposal or dismissProposal, as Librarian's.
  settle(id: string, add: boolean): { ok: boolean; error?: string };
  // A vault file's approved text now.
  read(rel: string): string | undefined;
  // An HMAC with the runner's token, for a card's binding (ruleBinding).
  // Without one, no rule ask can be settled from its card.
  sign?(text: string): string;
};

/**
 * The host as main.ts makes it, and the tests too: proposals only while the
 * experiment is on, and Add or Skip through the vault's own RPC methods
 * (memoryVaultMethods: Librarian's approve and dismiss, which also write
 * the approved rules out and tell the apps).
 */
export function ruleProposalHost(o: { on: () => boolean; vault: Pick<MemoryVault, 'appendProposal' | 'read' | 'signRuleCard'>; methods: () => Record<string, ((p: Record<string, unknown>) => unknown) | undefined> }): RuleProposalHost {
  return {
    sign: (text) => o.vault.signRuleCard(text),
    on: o.on,
    change: (id) => (o.on() ? o.vault.appendProposal(id) : undefined),
    settle: (id, add) => {
      try {
        const m = o.methods()[add ? 'memoryVault.approveProposal' : 'memoryVault.dismissProposal'];
        if (!m) return { ok: false, error: 'the memory vault is not set up' };
        m({ id });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e as Error)?.message ?? e) };
      }
    },
    read: (rel) => o.vault.read(rel),
  };
}

// One rule ask on a thread's open card: which ask (its index and words),
// which proposal, its file and exact lines, and what else went into its
// words (the project's title, how many more waited), so they can be made
// again from the signed proposal and checked before Add does anything.
// `sig` signs which thread's card, which ask on it, which proposal and its
// file, the project, and the words shown (ruleBinding), as thread.json isn't
// signed: two projects can share a title, so the words alone don't say which.
export type RuleAsk = { index: number; id: string; question: string; rel: string; where: string; lines: string[]; project?: RuleProject; more?: number; sig?: string };
// A crew rule's project, as the card names it: `folder` (its first folder,
// else its id) when another live project has the same title, so a card for
// one can't read as one for the other (Runner.noteRuleProposal).
export type RuleProject = { id: string; title: string; folder?: string };

/** What a rule ask's signature covers. */
export function ruleBinding(threadId: string, seq: number, h: RuleAsk): string {
  return JSON.stringify([threadId, seq, h.index, h.id, h.rel, h.project?.id ?? null, h.question]);
}

/** Its signature holds for this thread's card of `seq`. */
export function ruleBindingHolds(host: RuleProposalHost, threadId: string, seq: number, h: RuleAsk): boolean {
  if (!host.sign || typeof h.sig !== 'string') return false;
  const want = Buffer.from(host.sign(ruleBinding(threadId, seq, h)), 'utf8');
  const got = Buffer.from(h.sig, 'utf8');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// How the phone, the website or another Mac saw the asks an answer of theirs
// names (sync.ts realAskAnswers): `partial`, asks whose words the scrubbing
// on the way changed, so the rule there wasn't shown whole; `unclear`, asks
// an answer could have meant, as several read the same there.
export type AskViews = { partial?: string[]; unclear?: string[] };

/**
 * Text drawn as itself by the Markdown the Mac, the phone and the website
 * show asks with: each character that could start a link, a picture,
 * emphasis, code, a strikethrough or HTML (a comment included) escaped with
 * a backslash, which CommonMark reads as that character alone. A rule's
 * words are on one line in the middle of a sentence, so a line's own
 * markers (a list's dash, a heading's #) need nothing.
 */
export function literal(text: string): string {
  return text.replace(/[\\`*_[\]()<>!&~{}|]/g, '\\$&');
}

function targetLabel(rel: string, project?: RuleProject): string | undefined {
  if (rel === 'global/RULES.md') return 'your global rules';
  const topic = /^global\/rules\/(.+)\.md$/.exec(rel)?.[1];
  if (topic) return `your rule topic "${topic}"`;
  const crew = /^projects\/([^/]+)\/CREW\.md$/.exec(rel)?.[1];
  if (crew) return project?.id === crew ? `the "${project.title}" project's crew rules${project.folder ? ` (${project.folder})` : ''}` : `the "${crew}" project's crew rules`;
  return undefined;
}

const quoted = (lines: string[]) => lines.map((l) => `"${l}"`).join(' and ');

/**
 * The ask's words for a proposal: where it goes (and how many more wait in
 * Librarian, on the last card), then its exact lines, last and literal, so
 * nothing in a rule can change what comes before or hide any of itself.
 */
export function ruleQuestion(p: Pick<AppendProposal, 'targetPath' | 'lines'>, project?: RuleProject, more = 0): { question: string; where: string } | undefined {
  const where = targetLabel(p.targetPath, project);
  if (!where || !p.lines.length) return undefined;
  const rest = more ? ` (${more} more ${more === 1 ? 'waits' : 'wait'} in Librarian > Memory)` : '';
  const question = `Add ${p.lines.length > 1 ? 'these rules' : 'this rule'} to ${literal(where)}${rest}: ${quoted(p.lines.map(literal))}`;
  return question.length <= MAX_QUESTION + rest.length ? { question, where } : undefined;
}

const words = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The rule asks for a turn's proposals, in the order made: each still
 * waiting to add something, once (by its words, as answers are matched),
 * as many as `room` (at most MAX_RULE_CARDS), the last saying how many more
 * wait in Librarian. Indexes count from `from`, the card's asks before
 * them. `left`: how many wait in Librarian with no card at all.
 */
export function ruleAsks(notes: RuleProposalNote[], host: RuleProposalHost, from: number, room = MAX_RULE_CARDS): { asks: Ask[]; held: RuleAsk[]; left: string[] } {
  const held: (RuleAsk & { change: AppendProposal })[] = [];
  const seen = new Set<string>();
  const left: string[] = [];
  let rest = 0;
  for (const n of notes) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    const change = host.change(n.id);
    // Gone, or in the file already: nothing waits.
    if (!change?.waiting.length) continue;
    const q = ruleQuestion(change, n.project);
    if (!q || held.length >= Math.min(room, MAX_RULE_CARDS) || held.some((h) => words(h.question) === words(q.question))) {
      rest++;
      left.push(n.id);
      continue;
    }
    held.push({ index: from + held.length, id: n.id, question: q.question, rel: change.targetPath, where: q.where, lines: change.lines, ...(n.project ? { project: n.project } : {}), change });
  }
  const last = held.at(-1);
  if (last && rest) {
    const q = ruleQuestion(last.change, last.project, rest);
    if (q) {
      last.question = q.question;
      last.more = rest;
    }
  }
  const out = held.map(({ change: _c, ...h }) => h);
  return { asks: out.map((h) => ({ action: h.question, options: [RULE_ADD, RULE_SKIP] })), held: out, left: last ? [] : left };
}

/** Whether a proposal noted now will have a card (propose_rule's answer to the agent). */
export function ruleCarded(notes: RuleProposalNote[], host: RuleProposalHost, id: string): boolean {
  return ruleAsks(notes, host, 0).held.some((h) => h.id === id);
}

/** Mike's pick on a rule ask: Add, Skip, or his own words (undefined), which leave it waiting. */
export function rulePick(answer: string): 'add' | 'skip' | undefined {
  const a = words(answer).toLowerCase();
  return a === 'add' ? 'add' : a === 'skip' ? 'skip' : undefined;
}

export function sameAsk(held: RuleAsk, action: string): boolean {
  return words(held.question) === words(action);
}

/** A note for an Add from somewhere that didn't show the rule whole: refused, as he hasn't seen what it adds. */
export function partialNote(held: RuleAsk): string {
  return `The user picked Add on the rule ${quoted(held.lines)} from the phone or the website, which didn't show all of it (part was hidden as a possible secret), so it wasn't added: it can only be added from the Mac app's card or Librarian > Memory. Tell the user.`;
}

/** A note for an answer from the phone or website that could have meant any of these rule asks: none is settled. */
export function unclearNote(held: RuleAsk[]): string {
  return `The user answered one of the rule cards for ${held.map((h) => quoted(h.lines)).join(', ')} from the phone or the website, where they read the same (part was hidden as a possible secret), so none was changed: they can answer them in Librarian > Memory. Tell the user.`;
}

// What the card showed, made again from the signed proposal: its file and
// lines must be the ask's, and its words the same.
function showsProposal(held: RuleAsk, p: AppendProposal, shown: string): boolean {
  if (p.targetPath !== held.rel || p.lines.length !== held.lines.length || p.lines.some((l, i) => l !== held.lines[i])) return false;
  const q = ruleQuestion(p, held.project, held.more ?? 0)?.question;
  return q !== undefined && words(q) === words(held.question) && words(q) === words(shown);
}

// Its lines all in the file now: approved (here, in Librarian or by another card).
function inFile(held: RuleAsk, host: RuleProposalHost): boolean {
  const have = new Set((host.read(held.rel) ?? '').split('\n').map((l) => l.trim()));
  return held.lines.every((l) => have.has(l.trim()));
}

/**
 * Settles one rule ask Mike answered (`shown`, the ask as the card has it):
 * the note his agent gets with its next message, and whether the ask is
 * done with. `refused` when the proposal isn't what the card showed: nothing
 * is changed, and it stays for Librarian.
 */
export function settleRuleAsk(held: RuleAsk, pick: 'add' | 'skip', host: RuleProposalHost, shown: string): { note: string; resolved: boolean; refused?: true } {
  const rule = quoted(held.lines);
  const p = host.change(held.id);
  if (!p) return { note: goneNote(held, host), resolved: true };
  if (!showsProposal(held, p, shown)) {
    return { note: `The user picked ${pick === 'add' ? 'Add' : 'Skip'} on the card for the rule ${rule}, but the proposal behind it isn't what the card showed, so nothing was changed and it waits in Librarian > Memory. Tell the user.`, resolved: false, refused: true };
  }
  // In the file already: nothing to add, so nothing was skipped either.
  if (!p.waiting.length) {
    host.settle(held.id, pick === 'add');
    return { note: alreadyNote(held), resolved: true };
  }
  const res = host.settle(held.id, pick === 'add');
  if (res.ok) {
    return { note: pick === 'add' ? `The user added the rule ${rule} to ${held.where} from its card.` : `The user skipped the rule ${rule} on its card, so it was dismissed and not added to ${held.where}.`, resolved: true };
  }
  if (!host.change(held.id)) return { note: goneNote(held, host), resolved: true };
  return { note: `The user picked ${pick === 'add' ? 'Add' : 'Skip'} on the rule ${rule}, but it couldn't be done (${res.error ?? 'unknown error'}), so it still waits in Librarian > Memory.`, resolved: false };
}

export function alreadyNote(held: RuleAsk): string {
  return `The rule ${quoted(held.lines)} you proposed is in ${held.where} already.`;
}

/** The note for a rule ask whose proposal went some other way (Librarian, another thread's card). */
export function goneNote(held: RuleAsk, host: RuleProposalHost): string {
  const rule = quoted(held.lines);
  return inFile(held, host) ? `The rule ${rule} you proposed was approved outside this thread (in Librarian > Memory), so it's in ${held.where} now.` : `The rule ${rule} you proposed was dismissed outside this thread (in Librarian > Memory), so it isn't in ${held.where}.`;
}

/** What a rule ask's proposal has come to, when it's no longer waiting for him: a note for the agent, or undefined while it waits. */
export function ruleAskSettled(held: RuleAsk, host: RuleProposalHost): string | undefined {
  const p = host.change(held.id);
  if (!p) return goneNote(held, host);
  return p.waiting.length ? undefined : alreadyNote(held);
}

/** The notes as one line for the front of the agent's next message. */
export function ruleNewsLine(notes: string[]): string {
  return `[Threadbear note on the rules you proposed: ${notes.join(' ')}]`;
}

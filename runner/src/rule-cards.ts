// The rule card (experiments/memoryVault.md). Each rule change a thread's
// agent proposed with propose_rule during a turn becomes an ask on the card
// that turn ends with, written here from the stored proposal (a signed
// change: its file, its exact line and the lines it replaces, if any,
// LineProposal in memory-vault.ts), never from the agent's words, and drawn
// literally on the Mac, phone and web (literal). The ask's words say all of
// it; `rule` says it again in parts (AskRule), for an app that draws the
// change in a block of its own. Mike's Add, Replace or Remove approves
// exactly that proposal and Skip dismisses it, by the same path as
// Librarian > Memory's buttons, and only once the proposal's signed lines
// and file are what the card showed (settleRuleAsk), so nothing in
// thread.json can swap what his click does.
// Only his answer from his own apps counts: the runner matches it to the ask
// it put up (Runner.settleRuleAnswers), and a thread's key never sends
// answers (rpc-gate.ts), so an agent can neither answer the card nor forge one.
import crypto from 'node:crypto';
import type { Ask, AskRule } from './protocol.ts';
import type { LineProposal, MemoryVault, RuleProposalNote } from './memory-vault.ts';

// Cards a turn's rules get at most; the rest wait in Librarian, as the last card says.
const MAX_RULE_CARDS = 3;
// What a rule ask does, and its button: lines added, one line swapped for
// them, or one line taken out.
type Verb = 'add' | 'replace' | 'remove';
const BUTTON: Record<Verb, string> = { add: 'Add', replace: 'Replace', remove: 'Remove' };
const RULE_SKIP = 'Skip';
// A rule and the line it replaces, whole: propose_rule's rule is 2,000
// characters at most, and an answer names its ask by these words (rpc.ts
// MAX_ANSWER_ACTION is over this, with room for the last card's note). Three
// of them still fit a message for the phone (sync.ts MESSAGE_CHARS). A
// change that can't be shown whole gets no card: Librarian shows it.
const MAX_QUESTION = 1500;
// All a turn's rule asks together: the thread's row for the phone and the
// website is 8 KB at most (convex/sync.ts fitThread drops the whole card of
// one over that), with the agent's own asks beside them. The rest wait in Librarian.
const MAX_CARD_WORDS = 3000; // bytes

// What the runner needs of the vault (main.ts, from MemoryVault and its RPC methods).
export type RuleProposalHost = {
  // The memoryVault experiment is on: while it's off, cards are left as they are.
  on?(): boolean;
  // A pending line proposal, its signature checked, or undefined once it's gone.
  change(id: string): LineProposal | undefined;
  // Mike's Add (or Replace, or Remove) or Skip: memoryVault.approveProposal or dismissProposal, as Librarian's.
  settle(id: string, add: boolean): { ok: boolean; error?: string };
  // A vault file's approved text now.
  read(rel: string): string | undefined;
  // Whether a line change is in the approved rules now, or undefined when they can't be read (MemoryVault.lineChangeMade).
  made?(rel: string, lines: string[], replaces?: string[]): boolean | undefined;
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
export function ruleProposalHost(o: { on: () => boolean; vault: Pick<MemoryVault, 'lineProposal' | 'read' | 'signRuleCard' | 'lineChangeMade'>; methods: () => Record<string, ((p: Record<string, unknown>) => unknown) | undefined> }): RuleProposalHost {
  return {
    sign: (text) => o.vault.signRuleCard(text),
    on: o.on,
    change: (id) => (o.on() ? o.vault.lineProposal(id) : undefined),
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
    made: (rel, lines, replaces) => o.vault.lineChangeMade(rel, lines, replaces),
  };
}

// One rule ask on a thread's open card: which ask (its index and words),
// which proposal, its file, exact lines and the lines it replaces, and what
// else went into its words (the project's title, how many more waited), so
// they can be made again from the signed proposal and checked before his
// click does anything. `show`: the change in parts, as the ask's `rule`
// has it (none on a card from before 18 Dec 2026).
// `sig` signs which thread's card, which ask on it, which proposal and its
// file, the project, and the words and parts shown (ruleBinding), as
// thread.json isn't signed: two projects can share a title, so the words
// alone don't say which.
export type RuleAsk = { index: number; id: string; question: string; rel: string; where: string; lines: string[]; replaces?: string[]; show?: AskRule; project?: RuleProject; more?: number; sig?: string };
// A crew rule's project, as the card names it: `folder` (its first folder,
// else its id) when another live project has the same title, so a card for
// one can't read as one for the other (Runner.noteRuleProposal).
type RuleProject = { id: string; title: string; folder?: string };

/** What a rule ask's signature covers. */
export function ruleBinding(threadId: string, seq: number, h: RuleAsk): string {
  // A card from before asks had `rule` is signed as it was then.
  return JSON.stringify([threadId, seq, h.index, h.id, h.rel, h.project?.id ?? null, h.question, ...(h.show ? [h.replaces ?? null, showKey(h.show)] : [])]);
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

type Change = Pick<LineProposal, 'lines' | 'replaces'>;
const verbOf = (c: Change): Verb => (!c.replaces?.length ? 'add' : c.lines.length ? 'replace' : 'remove');
const rules = (n: number) => (n > 1 ? 'these rules' : 'this rule');
const theRules = (c: Change) => ((c.replaces?.length ?? 0) > 1 ? 'the rules' : 'the rule');
// A replacement's card from 18 Dec 2026, before cards had parts (no `show`),
// was an Add card naming the old lines in its words (earlyQuestion).
const buttonOf = (c: Change & { show?: AskRule }): string => (!c.show && verbOf(c) === 'replace' ? BUTTON.add : BUTTON[verbOf(c)]);

// A change in an agent's note: the rule added, or what was swapped or taken out.
function changeWords(c: Change): string {
  const verb = verbOf(c);
  const old = quoted(c.replaces ?? []);
  return verb === 'add' ? `the rule ${quoted(c.lines)}` : verb === 'replace' ? `the rule ${quoted(c.lines)} in place of ${old}` : `taking out ${theRules(c)} ${old}`;
}

/** An ask's `rule` as read from disk (thread.json isn't signed): its title and its lines when they're text, or undefined. */
export function askRuleOf(v: unknown): AskRule | undefined {
  const r = (v && typeof v === 'object' ? v : {}) as { title?: unknown; remove?: unknown; add?: unknown };
  const list = (x: unknown) => (Array.isArray(x) && x.length && x.every((l) => typeof l === 'string') ? [...(x as string[])] : undefined);
  const remove = list(r.remove);
  const add = list(r.add);
  // As the Mac reads one (AskRule::decode): a question and at least one line.
  if (typeof r.title !== 'string' || !r.title.trim() || (r.remove !== undefined && !remove) || (r.add !== undefined && !add) || (!remove && !add)) return undefined;
  return { title: r.title, ...(remove ? { remove } : {}), ...(add ? { add } : {}) };
}

/** `literal` undone: a rule ask's words as plain text. */
export function unliteral(text: string): string {
  return text.replace(/\\([\\`*_[\]()<>!&~{}|])/g, '$1');
}

// An ask's `rule` as one string, whatever was read from disk: its title, the lines out and the lines in.
function showKey(v: unknown): string {
  const r = (v && typeof v === 'object' ? v : {}) as { title?: unknown; remove?: unknown; add?: unknown };
  const list = (x: unknown) => (Array.isArray(x) ? x.map(String) : null);
  return JSON.stringify([typeof r.title === 'string' ? r.title : null, list(r.remove), list(r.add)]);
}

/**
 * The ask's words for a proposal: what it does and where (and how many more
 * wait in Librarian, on the last card), then its exact lines, last and
 * literal, so nothing in a rule can change what comes before or hide any of
 * itself. `show` is the same in parts, each drawn as plain text: the
 * question, the line taken out and the lines put in.
 */
function ruleQuestion(p: Pick<LineProposal, 'targetPath' | 'lines' | 'replaces' | 'hidden'>, project?: RuleProject, more = 0): { question: string; where: string; show: AskRule } | undefined {
  const where = targetLabel(p.targetPath, project);
  const verb = verbOf(p);
  // No card for one holding a character that draws as nothing (signed before those were refused).
  if (!where || p.hidden || (verb === 'add' && !p.lines.length)) return undefined;
  const rest = more ? ` (${more} more ${more === 1 ? 'waits' : 'wait'} in Librarian > Memory)` : '';
  const olds = p.replaces ?? [];
  const lead = verb === 'add' ? `Add ${rules(p.lines.length)} to` : verb === 'replace' ? `Replace ${rules(olds.length)} in` : `Remove ${rules(olds.length)} from`;
  const lines = quoted(p.lines.map(literal));
  const old = quoted(olds.map(literal));
  const body = verb === 'add' ? lines : verb === 'replace' ? `${old} with: ${lines}` : old;
  const question = `${lead} ${literal(where)}${rest}: ${body}`;
  if (question.length > MAX_QUESTION + rest.length) return undefined;
  const show: AskRule = { title: `${lead} ${where}?${rest}`, ...(olds.length ? { remove: olds } : {}), ...(p.lines.length ? { add: p.lines } : {}) };
  return { question, where, show };
}

// The words of a replacement's card from before it had parts.
function earlyQuestion(p: Change, where: string, more: number): string {
  const rest = more ? ` (${more} more ${more === 1 ? 'waits' : 'wait'} in Librarian > Memory)` : '';
  return `Add ${rules(p.lines.length)} to ${literal(where)}, in place of ${quoted((p.replaces ?? []).map(literal))}${rest}: ${quoted(p.lines.map(literal))}`;
}

const words = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The rule asks for a turn's proposals, in the order made: each still
 * waiting to add something, once (by its words, as answers are matched),
 * as many as `room` (at most MAX_RULE_CARDS), the last saying how many more
 * wait in Librarian. Indexes count from `from`, the card's asks before
 * them. `left`: how many wait in Librarian with no card at all.
 */
export function ruleAsks(notes: RuleProposalNote[], host: RuleProposalHost, from: number, room = MAX_RULE_CARDS): { asks: Ask[]; held: RuleAsk[]; left: string[]; over: { id: string; note: string }[] } {
  const held: (RuleAsk & { change: LineProposal })[] = [];
  const seen = new Set<string>();
  const left: string[] = [];
  const over: { id: string; note: string }[] = [];
  let rest = 0;
  for (const n of notes) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    const change = host.change(n.id);
    // Made already, or no longer possible as proposed (the rules changed
    // during the turn): no card, and the caller dismisses it and tells its
    // agent, rather than leaving a proposal of no change in Librarian.
    if (change && !change.pending) {
      const was = { lines: change.lines, replaces: change.replaces, where: targetLabel(change.targetPath, n.project) ?? change.targetPath };
      over.push({ id: n.id, note: change.stale ? staleNote(was) : alreadyNote(was) });
    }
    // Gone, in the file already, or no longer possible: nothing waits.
    if (!change?.pending) continue;
    const q = ruleQuestion(change, n.project);
    const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
    const used = held.reduce((n, h) => n + bytes(h.question), 0);
    if (!q || held.length >= Math.min(room, MAX_RULE_CARDS) || (held.length > 0 && used + bytes(q.question) > MAX_CARD_WORDS) || held.some((h) => words(h.question) === words(q.question))) {
      rest++;
      left.push(n.id);
      continue;
    }
    held.push({ index: from + held.length, id: n.id, question: q.question, rel: change.targetPath, where: q.where, lines: change.lines, ...(change.replaces?.length ? { replaces: change.replaces } : {}), show: q.show, ...(n.project ? { project: n.project } : {}), change });
  }
  const last = held.at(-1);
  if (last && rest) {
    const q = ruleQuestion(last.change, last.project, rest);
    if (q) {
      last.question = q.question;
      last.show = q.show;
      last.more = rest;
    }
  }
  const out = held.map(({ change: _c, ...h }) => h);
  return { asks: out.map((h) => ({ action: h.question, options: [BUTTON[verbOf(h)], RULE_SKIP], ...(h.show ? { rule: h.show } : {}) })), held: out, left: last ? [] : left, over };
}

/** Whether a proposal noted now will have a card (propose_rule's answer to the agent). */
export function ruleCarded(notes: RuleProposalNote[], host: RuleProposalHost, id: string): boolean {
  return ruleAsks(notes, host, 0).held.some((h) => h.id === id);
}

/** Mike's pick on a rule ask: its own button (Add, Replace or Remove), Skip, or his own words (undefined), which leave it waiting. */
export function rulePick(answer: string, held: RuleAsk): 'apply' | 'skip' | undefined {
  const a = words(answer).toLowerCase();
  return a === buttonOf(held).toLowerCase() ? 'apply' : a === 'skip' ? 'skip' : undefined;
}

/** The button a pick on a rule ask stands for, for a note to its agent. */
export function pickButton(pick: 'apply' | 'skip', held: RuleAsk): string {
  return pick === 'apply' ? buttonOf(held) : RULE_SKIP;
}

export function sameAsk(held: RuleAsk, action: string): boolean {
  return words(held.question) === words(action);
}

/** A note for an Add from somewhere that didn't show the rule whole: refused, as he hasn't seen what it adds. */
export function partialNote(held: RuleAsk): string {
  if (verbOf(held) !== 'add') return `The user picked ${buttonOf(held)} on the card for ${changeWords(held)} from the phone or the website, which didn't show all of it (part was hidden as a possible secret), so nothing was changed: it can only be approved from the Mac app's card or Librarian > Memory. Tell the user.`;
  return `The user picked Add on the rule ${quoted(held.lines)} from the phone or the website, which didn't show all of it (part was hidden as a possible secret), so it wasn't added: it can only be added from the Mac app's card or Librarian > Memory. Tell the user.`;
}

/** A note for an answer from the phone or website that could have meant any of these rule asks: none is settled. */
export function unclearNote(held: RuleAsk[]): string {
  return `The user answered one of the rule cards for ${held.map((h) => (verbOf(h) === 'add' ? quoted(h.lines) : changeWords(h))).join(', ')} from the phone or the website, where they read the same (part was hidden as a possible secret), so none was changed: they can answer them in Librarian > Memory. Tell the user.`;
}

// What the card showed, made again from the signed proposal: its file, its
// lines and the line it replaces must be the ask's, its words the same, and
// its parts (`rule`) the ones the card's ask has, for a card that drew them.
// And nothing beside them: an ask of the runner's has its words, its two
// buttons and its parts, so a note under a button, a reason or a link was
// put there by something else. `drawn`: what the app says it drew (the Mac
// reads a card from the thread's events, which aren't the card's record):
// its parts must be the proposal's too, and it drew nothing beside them, or
// the words, and the buttons. A card from before the parts (no `show`)
// keeps a rule signed before hidden characters were refused.
// `action`: the answer's own words for the ask, which must be the runner's
// to the character (matched loosely, a line break put in them would draw a
// rule's words as something else). `options`: the buttons the app drew.
type DrawnAsk = { action?: string; options?: string[]; rule?: unknown; extras?: true };
function showsProposal(held: RuleAsk, p: LineProposal, shown: Ask, drawn: DrawnAsk = {}): boolean {
  const same = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((l, i) => l === b[i]);
  if (p.targetPath !== held.rel || !same(p.replaces, held.replaces) || !same(p.lines, held.lines)) return false;
  const { hidden: _hidden, ...old } = p;
  const made = ruleQuestion(held.show ? p : old, held.project, held.more ?? 0);
  const q = made && !held.show && verbOf(p) === 'replace' ? { ...made, question: earlyQuestion(p, made.where, held.more ?? 0) } : made;
  if (!q || q.question !== held.question || q.question !== shown.action || (drawn.action !== undefined && drawn.action !== q.question)) return false;
  const buttons = [buttonOf({ ...p, show: held.show }), RULE_SKIP];
  const theirs = (options: string[] | undefined) => options?.length === buttons.length && options.every((o, i) => o === buttons[i]);
  if (!theirs(shown.options) || (drawn.options !== undefined && !theirs(drawn.options))) return false;
  if (Object.entries(shown).some(([k, v]) => v !== undefined && !['action', 'options', 'rule', 'ticked'].includes(k))) return false;
  if (drawn.extras || (drawn.rule !== undefined && showKey(drawn.rule) !== showKey(q.show))) return false;
  if (!held.show) return shown.rule === undefined;
  return showKey(q.show) === showKey(held.show) && showKey(q.show) === showKey(shown.rule);
}

// Its change in the file now: approved (here, in Librarian or by another
// card). Its lines all there, and the line it replaces not.
function inFile(held: RuleAsk, host: RuleProposalHost): boolean | undefined {
  if (host.made) return host.made(held.rel, held.lines, held.replaces);
  const have = new Set((host.read(held.rel) ?? '').split('\n').map((l) => l.trim()));
  return held.lines.every((l) => have.has(l.trim())) && !(held.replaces ?? []).some((l) => have.has(l.trim()));
}

/**
 * Settles one rule ask Mike answered (`shown`, the ask as the card has it):
 * the note his agent gets with its next message, and whether the ask is
 * done with. `refused` when the proposal isn't what the card showed: nothing
 * is changed, and it stays for Librarian.
 */
export function settleRuleAsk(held: RuleAsk, pick: 'apply' | 'skip', host: RuleProposalHost, shown: Ask, drawn?: DrawnAsk): { note: string; resolved: boolean; refused?: true } {
  const rule = quoted(held.lines);
  const verb = verbOf(held);
  const what = verb === 'add' ? `the rule ${rule}` : changeWords(held);
  const button = pickButton(pick, held);
  const p = host.change(held.id);
  if (!p) return { note: goneNote(held, host), resolved: true };
  if (!showsProposal(held, p, shown, drawn)) {
    return { note: `The user picked ${button} on the card for ${what}, but the proposal behind it isn't what the card showed, so nothing was changed and it waits in Librarian > Memory. Tell the user.`, resolved: false, refused: true };
  }
  // The line it replaces has changed, gone or doubled since: his click
  // can't do what the card showed, so it does nothing and the proposal goes.
  if (p.stale) {
    host.settle(held.id, false);
    return { note: pick === 'skip' ? skippedNote(held) : staleNote(held), resolved: true };
  }
  // In the file already: nothing to change, so nothing was skipped either.
  if (!p.pending) {
    host.settle(held.id, pick === 'apply');
    return { note: alreadyNote(held), resolved: true };
  }
  const res = host.settle(held.id, pick === 'apply');
  if (res.ok) {
    if (pick === 'skip') return { note: skippedNote(held), resolved: true };
    return { note: verb === 'add' ? `The user added the rule ${rule} to ${held.where} from its card.` : verb === 'replace' ? `The user replaced ${theRules(held)} ${quoted(held.replaces ?? [])} with ${rule} in ${held.where} from its card.` : `The user removed ${theRules(held)} ${quoted(held.replaces ?? [])} from ${held.where} from its card.`, resolved: true };
  }
  if (!host.change(held.id)) return { note: goneNote(held, host), resolved: true };
  return { note: `The user picked ${button} on ${what}, but it couldn't be done (${res.error ?? 'unknown error'}), so it still waits in Librarian > Memory.`, resolved: false };
}

function skippedNote(held: RuleAsk): string {
  return verbOf(held) === 'add' ? `The user skipped the rule ${quoted(held.lines)} on its card, so it was dismissed and not added to ${held.where}.` : `The user skipped ${changeWords(held)} on its card, so it was dismissed and nothing in ${held.where} changed.`;
}

function alreadyNote(held: Pick<RuleAsk, 'lines' | 'replaces' | 'where'>): string {
  if (verbOf(held) !== 'add') return `The change you proposed (${changeWords(held)}) is made in ${held.where} already.`;
  return `The rule ${quoted(held.lines)} you proposed is in ${held.where} already.`;
}

// A replacement that can't be made as its card showed it any more.
function staleNote(held: Pick<RuleAsk, 'lines' | 'replaces' | 'where'>): string {
  return `The change you proposed (${changeWords(held)}) can't be made any more: a line it replaces in ${held.where} has changed, gone, is there twice or has lines that go with it now, or the new rule is there already. Nothing was changed and the proposal was dismissed. Read the rules as they are now and propose it again if it's still wanted. Tell the user.`;
}

/** The note for a rule ask whose proposal went some other way (Librarian, another thread's card). */
function goneNote(held: RuleAsk, host: RuleProposalHost): string {
  // Its proposal went in Librarian or from another thread's card, which
  // also dismisses one that can't be made any more: said as the file shows.
  const made = inFile(held, host);
  if (made === undefined) return `What you proposed (${changeWords(held)}) is no longer waiting: it was settled or dismissed outside this thread (in Librarian > Memory or from another thread's card), and ${held.where} can't be read as approved right now to say which. Read it before proposing again.`;
  if (verbOf(held) !== 'add') return made ? `The change you proposed (${changeWords(held)}) was settled outside this thread (in Librarian > Memory or from another thread's card), and ${held.where} has it now.` : `The change you proposed (${changeWords(held)}) was dismissed outside this thread (in Librarian > Memory, or from another thread's card because it couldn't be made any more), so it wasn't made. Read ${held.where} as it is now before proposing it again.`;
  const rule = quoted(held.lines);
  return made ? `The rule ${rule} you proposed was approved outside this thread (in Librarian > Memory), so it's in ${held.where} now.` : `The rule ${rule} you proposed was dismissed outside this thread (in Librarian > Memory), so it isn't in ${held.where}.`;
}

/**
 * What a rule ask's proposal has come to, when it's no longer waiting for
 * him: a note for the agent, or undefined while it waits. `dismiss`: it can't
 * be made as the card showed it any more, so the caller dismisses it.
 */
export function ruleAskSettled(held: RuleAsk, host: RuleProposalHost): { note: string; dismiss?: true } | undefined {
  const p = host.change(held.id);
  if (!p) return { note: goneNote(held, host) };
  if (p.stale) return { note: staleNote(held), dismiss: true };
  // Made some other way: a proposal of no change is nothing to keep in Librarian.
  return p.pending ? undefined : { note: alreadyNote(held), dismiss: true };
}

/** The notes as one line for the front of the agent's next message. */
export function ruleNewsLine(notes: string[]): string {
  return `[Threadbear note on the rules you proposed: ${notes.join(' ')}]`;
}

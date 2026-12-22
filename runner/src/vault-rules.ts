// The vault's global/RULES.md as the one place the user's global rules live
// (docs/protocol/settings.md, "Memory vault"). Claude Code loads ~/.claude/CLAUDE.md by
// itself, every extra Claude login's CLAUDE.md links to it, Codex's
// ~/.codex/AGENTS.md often does too, OpenCode reads it, and so does every CLI
// run outside Threadbear. So on the main Mac that file is written from
// RULES.md, which changes only when the user approves:
//
// - Taken over only when the user says so: with no RULES.md in the vault, the
//   current CLAUDE.md is offered once as a Tier-1 proposal for it, and nothing
//   is written until a RULES.md is approved. Whatever is on disk is never
//   trusted by itself (an agent may have put it there).
// - From then on CLAUDE.md is written from RULES.md, with a first line saying
//   so, atomically to the file's real path, so links to it stay links. Rule
//   topics, global/rules/<name>.md, go to ~/.claude/rule-topics/<name>.md the
//   same way (read when the rules point an agent there; Claude Code loads
//   ~/.claude/rules/ whole at startup, so a topic there would always be on),
//   and come out only when the vault's is emptied by an approval.
// - An edit to a written file (an agent's or the user's) becomes a Tier-1
//   proposal for its vault file, and the file goes back to the approved rules.
//   One too big for a proposal is moved aside into vault-rules-kept/. Looked
//   at when the runner starts, before each session's brief, after a proposal
//   is approved or dismissed, and once a minute.
// - A vault file tampered with or deleted is healed from git HEAD first; one
//   that can't be leaves its file at the last rules written (a signed copy in
//   vault-rules.json), never at whatever is in it now. Without that copy (or
//   a verified RULES.md) nothing is taken to be approved: CLAUDE.md is left
//   alone and offered again.
// - ~/.claude/rules and ~/.claude/rule-topics are Threadbear's own. Nothing
//   approved goes in rules/ (it's always on), so anything there Claude Code
//   would load is moved into vault-rules-kept/ (a topic's text proposed), and
//   topics this once wrote there are cleared (until 1 Dec 2026 they went
//   there). In rule-topics/, anything but an approved topic goes the same way.
//   A linked ~/.claude is never touched, and the rules go in every brief.
// - A thread whose CLI loads the written file itself isn't also handed
//   RULES.md in its brief (rulesLoadedNatively). Grok, Cursor and Antigravity
//   load none, so their threads still are. Codex and those three get every
//   approved topic whole in the brief too (inlinesRuleTopics): Codex seldom
//   opens one (7 of 24 in a rules eval), and the other three never see the
//   rules that point at them.
//
// Only the main Mac's own runner writes (writesGlobalRules): another runner
// gets CLAUDE.md from it through shared memory (memory-sync.ts), which puts
// up what this would write (globalForSync), never the file as it is.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import { mailPins } from './mail-pins.ts';
import type { Logger } from './log.ts';
import { MAX_MEMORY_FILE } from './memory-sync.ts';
import { MAX_RULES_BODY, ruleTopicBlocks, type MemoryVault, type VaultBriefOpts } from './memory-vault.ts';

export const RULES_PATH = 'global/RULES.md';
export const RULE_TOPICS = 'global/rules';
// Where approved topics are written, under ~/.claude: not a folder Claude Code loads by itself.
export const RULE_TOPICS_FOLDER = 'rule-topics';
export const VAULT_RULES_FILE = 'vault-rules.json';
export const VAULT_RULES_KEPT = 'vault-rules-kept';
const VAULT_RULES_TICK_MS = 60_000;
// A rule topic's file name, as the vault's path rule takes it: one approved
// before 1 Dec 2026 may have capitals or dots (new ones are lowercase slugs,
// memory-vault.ts RULE_TOPIC_SLUG).
const TOPIC_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
// A path the rules named topics by before they moved to rule-topics/.
const OLD_TOPIC_PATH = /~\/\.claude\/rules\/([A-Za-z0-9][A-Za-z0-9._-]*\.md)/g;
// How many earlier written texts of a file are remembered (Written history).
const MAX_HISTORY = 20;
const PROPOSAL_ID = /^[0-9a-f]{12}-[A-Za-z0-9._-]+\.md$/;
// A topic's `paths:` frontmatter must stay at the very top for Claude Code.
// RULES.md has none: a leading `---` there is a rule line.
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/;
// The first line, as written or as someone has reworded it.
const GENERATED = /^<!-- Written by Threadbear\b[^\n]*-->[ \t]*(?:\r?\n(?:[ \t]*\r?\n)?|$)/;

function isTopic(rel: string): boolean {
  return rel.startsWith(`${RULE_TOPICS}/`);
}

// It tells agents how to add or change a rule, as they read it first: an
// agent that edits the file instead leaves a proposal with no card, for
// Librarian alone. Still starting "Written by Threadbear", so GENERATED reads
// a file with any earlier line as written, and it's written again with this
// one rather than proposed.
export function generatedLine(rel: string): string {
  return `<!-- Written by Threadbear from its memory vault's ${rel}. To add, change or remove a rule, use the propose_rule tool. An edit here becomes a proposal to approve in Threadbear, and this file goes back to the approved rules. -->`;
}
// The lines before: 1 Dec 2026's, and 18 Dec 2026's (when propose_rule could
// only add). A file written with either is still its own.
function earlierLines(rel: string): string[] {
  return [
    `<!-- Written by Threadbear from its memory vault's ${rel}. An edit here becomes a proposal to approve in Threadbear, and this file goes back to the approved rules. -->`,
    `<!-- Written by Threadbear from its memory vault's ${rel}. To add a rule, use the propose_rule tool. An edit here becomes a proposal to approve in Threadbear, and this file goes back to the approved rules. -->`,
  ];
}

export function renderRules(rel: string, body: string, line = generatedLine(rel)): string {
  const fm = isTopic(rel) ? (FRONTMATTER.exec(body)?.[0] ?? '') : '';
  return `${fm}${line}\n\n${body.slice(fm.length)}`;
}

// Whether `text` is `body` as this wrote it, with today's first line or an earlier one.
function renderedFrom(rel: string, body: string, text: string): boolean {
  return text === renderRules(rel, body) || earlierLines(rel).some((line) => text === renderRules(rel, body, line));
}

export function stripGenerated(rel: string, text: string): string {
  const fm = isTopic(rel) ? (FRONTMATTER.exec(text)?.[0] ?? '') : '';
  const m = GENERATED.exec(text.slice(fm.length));
  return m ? fm + text.slice(fm.length + m[0].length) : text;
}

// Two names for one folder: real paths, and case aside where the disk
// ignores it (Windows, and a Mac's usual disk).
function sameDir(a: string, b: string): boolean {
  const canon = (p: string) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const [x, y] = [canon(a), canon(b)];
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Whether this runner writes ~/.claude from the vault: the main Mac's own
 * runner, on the real data dir. Never a second runner (a runner key), a box, a
 * dev runner on a data dir of its own or a copy of the real one: they all
 * share the real ~/.claude.
 */
export function writesGlobalRules(o: { dataDir: string; realDataDir: string; box: boolean; copyOfReal: boolean; secondRunner: boolean }): boolean {
  return !o.box && !o.copyOfReal && !o.secondRunner && sameDir(o.dataDir, o.realDataDir);
}

export type NativeRulesOpts = {
  home: string;
  // The thread's login: CLAUDE_CONFIG_DIR or CODEX_HOME.
  configDir?: string;
  // What the CLI runs with (OpenCode's switches).
  env?: NodeJS.ProcessEnv;
};

function envSet(v: string | undefined): boolean {
  return Boolean(v) && v !== '0' && v!.toLowerCase() !== 'false';
}

/**
 * The file a provider's CLI reads global rules from by itself, when it's one
 * this module writes: Claude Code its login's CLAUDE.md, Codex its login's
 * AGENTS.md (unless an AGENTS.override.md there wins), OpenCode
 * ~/.claude/CLAUDE.md (unless an AGENTS.md of its own comes first or it's
 * told not to). A login's own file only: one not there yet (linked in as the
 * CLI starts) doesn't count. Grok, Cursor and Antigravity read none.
 */
export function nativeRulesFile(provider: string, o: NativeRulesOpts): string | undefined {
  const env = o.env ?? process.env;
  if (provider === 'claude') return path.join(o.configDir ?? path.join(o.home, '.claude'), 'CLAUDE.md');
  if (provider === 'codex') {
    const dir = o.configDir ?? path.join(o.home, '.codex');
    return lstatOr(path.join(dir, 'AGENTS.override.md')) ? undefined : path.join(dir, 'AGENTS.md');
  }
  if (provider === 'opencode') {
    if (envSet(env.OPENCODE_DISABLE_CLAUDE_CODE) || envSet(env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)) return undefined;
    const own = [path.join(env.XDG_CONFIG_HOME || path.join(o.home, '.config'), 'opencode', 'AGENTS.md')];
    if (env.OPENCODE_CONFIG_DIR) own.push(path.join(env.OPENCODE_CONFIG_DIR, 'AGENTS.md'));
    return own.some((f) => lstatOr(f)) ? undefined : path.join(o.home, '.claude', 'CLAUDE.md');
  }
  return undefined;
}

/**
 * Whether a thread's CLI loads RULES.md by itself: the file it reads holds
 * exactly what this module writes from the vault's rules (given healed, as
 * MemoryVault.heal returns them). Covers a second runner too, whose
 * CLAUDE.md shared memory (memory-sync.ts) writes from the main Mac's.
 * Anything else (an edit not yet put back, a login's own file, a runner not
 * switched on for memory, the vault not taken over yet) leaves the rules to
 * the brief.
 */
export function rulesLoadedNatively(provider: string, o: NativeRulesOpts, rules: string | undefined): boolean {
  return nativeRules(provider, o, rules).core;
}

/**
 * What a thread's CLI loads of the global rules by itself: the core (the file
 * it reads is what this writes from RULES.md), and the topics too when that
 * file is the full rules another runner gets from the main Mac through
 * shared memory (renderFullRules: the core, then every approved topic).
 */
export function nativeRules(provider: string, o: NativeRulesOpts, rules: string | undefined, full?: string): { core: boolean; topics: boolean } {
  const none = { core: false, topics: false };
  const file = nativeRulesFile(provider, o);
  // A linked ~/.claude isn't written (claudeLinked): what's there is nobody's approval.
  if (!file || rules === undefined || claudeLinked(o.home)) return none;
  const seen = look(file);
  if (seen.state !== 'text') return none;
  if (seen.text === renderRules(RULES_PATH, rules)) return { core: true, topics: false };
  // Only exactly the full rules known here (parseFullRules), never a file that just looks like them (Neon, 1 Dec).
  return full !== undefined && seen.text === full ? { core: true, topics: true } : none;
}

/**
 * The topics in the full rules another runner has from the main Mac
 * (renderFullRules), if that text is exactly the full rules for this vault's
 * RULES.md and those topics; else undefined.
 */
function parseFullRules(text: string, rules: string): RuleTopic[] | undefined {
  const core = renderRules(RULES_PATH, rules);
  if (text === core) return [];
  const head = `${core.trimEnd()}\n\n`;
  if (!text.startsWith(head)) return undefined;
  const topics: RuleTopic[] = [];
  for (const block of text.slice(head.length).replace(/\n$/, '').split(/\n\n(?=## Rule Topic: )/)) {
    const m = /^## Rule Topic: ([^\n]+)\n([\s\S]*)$/.exec(block);
    if (!m) return undefined;
    topics.push({ title: m[1]!, body: m[2]! });
  }
  return renderFullRules(rules, topics) === text ? topics : undefined;
}

/**
 * The full rules as the main Mac puts them up for other runners (memory-sync.ts):
 * the core as written here, then every approved topic whole, as Codex's brief
 * has them, so a runner with no topic files loads them all natively.
 */
export function renderFullRules(rules: string, topics: RuleTopic[]): string {
  const blocks = ruleTopicBlocks(topics);
  const core = renderRules(RULES_PATH, rules);
  return blocks.length ? `${core.trimEnd()}\n\n${blocks.join('\n\n')}\n` : core;
}

/**
 * Whether a thread is given every approved rule topic whole in its brief
 * when its CLI doesn't load them itself: not Claude Code or OpenCode, which
 * read one from ~/.claude/rule-topics/ when the rules point there, but Codex
 * (which loads the rules natively yet seldom opens a topic) and the
 * providers whose brief carries the rules.
 */
export function inlinesRuleTopics(provider: string): boolean {
  return provider !== 'claude' && provider !== 'opencode';
}

export type RuleTopic = { title: string; body: string };

/** Every approved rule topic in a vault, verified (healed), by name: where no VaultRules here can say. */
function vaultRuleTopics(vault: Pick<MemoryVault, 'dir' | 'heal'>): RuleTopic[] {
  const out: RuleTopic[] = [];
  for (const name of topicNames(path.join(vault.dir, ...RULE_TOPICS.split('/'))).sort()) {
    const body = vault.heal(`${RULE_TOPICS}/${name}`);
    if (body?.trim()) out.push({ title: `~/.claude/${RULE_TOPICS_FOLDER}/${name}`, body });
  }
  return out;
}

/**
 * How a thread gets the global rules, for runnerVaultHooks' `rules` (main.ts):
 * on the main Mac an edit to a written file is put back first (a pass). Then
 * RULES.md, healed or as last approved, is left out of the brief when the
 * thread's CLI loads it itself, and the approved topics go in whole unless it
 * loads them itself too (exactly the full rules on another runner) or reads
 * them by path (Claude Code and OpenCode loading the core here, where
 * VaultRules writes ~/.claude/rule-topics/). Asked for a fresh brief and a
 * whole one re-sent mid-session alike, so either way each comes by exactly
 * one route. A runner not writing ~/.claude (another runner, a box, a dev
 * runner) takes the topics from the main Mac's full rules synced to it
 * (`syncedFull`, MemorySync.syncedGlobal) when they hold its RULES.md, else
 * from its own vault; a main runner handing over still gives them.
 */
export function rulesForThread(o: {
  vaultRules?: VaultRules;
  vault: Pick<MemoryVault, 'dir' | 'heal'>;
  home: string;
  provider: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  syncedFull?: string;
}): Pick<VaultBriefOpts, 'rulesLoadedNatively' | 'rulesFallback' | 'ruleTopics'> {
  o.vaultRules?.syncSafely();
  const writes = o.vaultRules?.writesHere() === true;
  const rules = (writes ? o.vaultRules!.approvedRules() : undefined) ?? o.vault.heal(RULES_PATH);
  const synced = !writes && rules !== undefined && o.syncedFull !== undefined ? parseFullRules(o.syncedFull, rules) : undefined;
  const topics = writes ? o.vaultRules!.approvedTopics() : (synced ?? vaultRuleTopics(o.vault));
  const native = nativeRules(o.provider, { home: o.home, ...(o.configDir ? { configDir: o.configDir } : {}), ...(o.env ? { env: o.env } : {}) }, rules, synced ? o.syncedFull : undefined);
  const byPath = writes && !inlinesRuleTopics(o.provider) && native.core;
  const give = native.topics || byPath ? [] : topics;
  return {
    rulesLoadedNatively: native.core,
    ...(rules !== undefined ? { rulesFallback: rules } : {}),
    ...(give.length ? { ruleTopics: give } : {}),
  };
}

export type VaultRulesDeps = {
  vault: Pick<MemoryVault, 'dir' | 'proposalsDir' | 'heal' | 'write' | 'dismissProposal'>;
  // The runner's data dir: vault-rules.json and vault-rules-kept/.
  dataDir: string;
  // The user's home folder: ~/.claude.
  home: string;
  // writesGlobalRules, asked each pass.
  on: () => boolean;
  // HMAC keyed by the runner's token: vault-rules.json is checked with it, so
  // a forged copy, takeover flag or link target is never acted on.
  sign: (text: string) => string;
  log: Pick<Logger, 'info' | 'warn'>;
  // A proposal was made: the Memory panel looks again.
  onChange?: () => void;
  // Each Claude login's config dir (~/.claude's included): a login's rules/
  // is loaded at startup too, so it's kept a link to ~/.claude/rules.
  claudeLogins?: () => string[];
};

export type VaultRulesPass = { wrote: string[]; proposed: string[]; removed: string[]; kept: string[] };
// How long the full rules other runners get may be: what a memory file holds.
const MAX_FULL_RULES = MAX_MEMORY_FILE;

// What this wrote last, by vault path: the written text's hash (an edit since
// is told from a change to the rules), the real file it went to (a link is
// followed only there), and the vault text (the last rules, if the vault's go).
type Written = { hash: string; real: string; body: string };
// CLAUDE.md offered as RULES.md: the proposal, and where it was read from
// (trusted only once that very proposal is approved).
type Adopt = { hash: string; id: string; real: string };
type State = {
  takeover?: true;
  // By vault path: the text last proposed with ~/.claude/rules/ paths moved
  // to rule-topics/, so each is offered once.
  pathFixes: Record<string, string>;
  // By vault path: hashes of texts written before the current one, so a file
  // this wrote earlier is still known as its own (moving topics out of rules/).
  history: Record<string, string[]>;
  adopt?: Adopt;
  // The text of an offer dismissed, so it isn't offered again.
  declined?: string;
  written: Record<string, Written>;
  proposed: Record<string, { hash: string; id: string }>;
};

type Seen =
  | { state: 'missing' }
  | { state: 'odd'; link: boolean; real?: string }
  | { state: 'big'; link: boolean; real: string; mode: number }
  | { state: 'text'; link: boolean; real: string; text: string; hash: string; mode: number };

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function lstatOr(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// A file as it is now, links followed: missing, there but not a readable text
// file (a folder, a FIFO, a link to nowhere), over MAX_MEMORY_FILE, or its
// text. Opened non-blocking, so a FIFO can't hang the runner.
function look(file: string): Seen {
  let link: boolean;
  try {
    link = fs.lstatSync(file).isSymbolicLink();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'odd', link: false };
  }
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    let to: string | undefined;
    try {
      if (link) to = path.resolve(path.dirname(file), fs.readlinkSync(file));
    } catch {
      to = undefined;
    }
    return { state: 'odd', link, ...(to ? { real: to } : {}) };
  }
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return { state: 'odd', link, real };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { state: 'odd', link, real };
    if (st.size > MAX_MEMORY_FILE) return { state: 'big', link, real, mode: st.mode & 0o777 };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString('utf8');
    return { state: 'text', link, real, text, hash: sha256(text), mode: st.mode & 0o777 };
  } catch {
    return { state: 'odd', link, real };
  } finally {
    fs.closeSync(fd);
  }
}

function same(a: Seen, b: Seen): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'missing') return true;
  const x = a as Exclude<Seen, { state: 'missing' }>;
  const y = b as Exclude<Seen, { state: 'missing' }>;
  if (x.link !== y.link || x.real !== y.real) return false;
  return x.state !== 'text' || y.state !== 'text' || x.hash === y.hash;
}

function claudeLinked(home: string): boolean {
  const st = lstatOr(path.join(home, '.claude'));
  return Boolean(st && (st.isSymbolicLink() || !st.isDirectory()));
}

/**
 * Moves `src` (a file, folder or link, a link to nowhere included) to `dest`.
 * Across disks, where a rename can't, it's copied and then removed: done
 * only once `src` is gone, as a copy alone leaves it loading (Codex, 1 Dec).
 */
export function moveAside(src: string, dest: string, rename: (from: string, to: string) => void = fs.renameSync): void {
  try {
    rename(src, dest);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    fs.unlinkSync(src);
  } else if (st.isDirectory()) {
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    fs.rmSync(src, { recursive: true, force: true });
  } else {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.rmSync(src, { force: true });
  }
  if (lstatOr(src)) throw new Error(`${src} is still there after copying it aside`);
}

// The same file under another name: on a disk that ignores case,
// typescript.md and TypeScript.md are one.
// Exact ids: Windows file ids are 64-bit, and as numbers two files made one
// after the other can round to the same one.
function fileId(p: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch {
    return undefined;
  }
}

function sameFile(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean {
  return Boolean(a && b && a.ino === b.ino && a.dev === b.dev);
}

function topicNames(dir: string): string[] {
  const st = lstatOr(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  try {
    return fs.readdirSync(dir).filter((n) => TOPIC_NAME.test(n));
  } catch {
    return [];
  }
}

export class VaultRules {
  private d: VaultRulesDeps;
  private file: string;
  private state: State = { written: {}, proposed: {}, pathFixes: {}, history: {} };
  private dirty = false;
  private running = false;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  // What was last said about each file, so a pass a minute doesn't repeat it.
  private said = new Map<string, string>();

  constructor(deps: VaultRulesDeps) {
    this.d = deps;
    this.file = path.join(deps.dataDir, VAULT_RULES_FILE);
  }

  /** A pass now, then one a minute. */
  start(): void {
    if (this.timer || this.stopped) return;
    this.syncSafely();
    this.timer = setInterval(() => this.syncSafely(), VAULT_RULES_TICK_MS);
    this.timer.unref?.();
  }

  /** A runner stopping or handing over writes nothing more, so two never take turns at the files. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  syncSafely(): void {
    try {
      this.sync();
    } catch (e) {
      this.warnOnce('*', 'memory vault: writing the global rules failed', { error: String((e as Error)?.message ?? e) });
    }
  }

  /** One pass: hand edits saved as proposals, then every rules file made to match the vault. */
  sync(): VaultRulesPass {
    const pass: VaultRulesPass = { wrote: [], proposed: [], removed: [], kept: [] };
    if (this.running || this.stopped || !this.d.on()) return pass;
    this.running = true;
    try {
      this.state = this.readState();
      this.dirty = false;
      for (const [rel, p] of Object.entries(this.state.proposed)) {
        // Approved, dismissed or gone: the same edit is news again.
        if (!this.pending(p.id)) this.forget(() => delete this.state.proposed[rel]);
      }
      const entry = path.join(this.d.home, '.claude', 'CLAUDE.md');
      const rules = this.d.vault.heal(RULES_PATH);
      const offer = this.state.adopt;
      if (offer && !this.pending(offer.id) && !this.adopted(rules)) {
        // Dismissed, or another RULES.md approved: where it was read from is trusted no more.
        this.forget(() => {
          this.state.declined = offer.hash;
          delete this.state.adopt;
        });
      }
      if (this.takeoverOn(rules)) {
        this.syncRules(entry, rules, pass);
        this.syncTopics(pass);
      } else {
        this.offerAdoption(entry, pass);
      }
    } finally {
      this.running = false;
      if (this.dirty) this.save();
    }
    if (pass.proposed.length) this.d.onChange?.();
    return pass;
  }

  /**
   * RULES.md as last approved: the vault's, healed, else the signed copy of
   * what was last written from it. Undefined before a takeover. What the
   * main Mac's shared memory puts up and briefs fall back on (main.ts).
   */
  approvedRules(): string | undefined {
    // Still read while handing over (stopped): only writing stops.
    if (!this.d.on()) return undefined;
    const rules = this.d.vault.heal(RULES_PATH);
    if (rules !== undefined) return rules;
    const state = this.readState();
    return state.takeover ? state.written[RULES_PATH]?.body : undefined;
  }

  /**
   * Every approved rule topic, by name, as the brief gives them whole
   * (inlinesRuleTopics): the vault's, healed, else the last written. None
   * before a takeover.
   */
  approvedTopics(): RuleTopic[] {
    if (!this.d.on()) return [];
    const state = this.readState();
    if (!state.takeover && this.d.vault.heal(RULES_PATH) === undefined) return [];
    const names = new Set(topicNames(path.join(this.d.vault.dir, ...RULE_TOPICS.split('/'))));
    for (const rel of Object.keys(state.written)) {
      const name = isTopic(rel) ? rel.slice(RULE_TOPICS.length + 1) : '';
      if (TOPIC_NAME.test(name)) names.add(name);
    }
    const out: RuleTopic[] = [];
    for (const name of [...names].sort()) {
      const rel = `${RULE_TOPICS}/${name}`;
      const body = this.d.vault.heal(rel) ?? state.written[rel]?.body;
      if (body?.trim()) out.push({ title: `~/.claude/${RULE_TOPICS_FOLDER}/${name}`, body });
    }
    return out;
  }

  /** Whether this runner writes ~/.claude from the vault (writesGlobalRules), handing over or not. */
  writesHere(): boolean {
    return this.d.on();
  }

  /**
   * The global CLAUDE.md the main Mac's shared memory puts up: the full rules
   * (renderFullRules), so another runner loads every topic natively with no
   * topic files; the core alone if they'd pass what a memory file holds.
   * Undefined before a takeover: the file as it is.
   */
  globalForSync(): string | undefined {
    const rules = this.approvedRules();
    if (rules === undefined) return undefined;
    const full = renderFullRules(rules, this.approvedTopics());
    if (Buffer.byteLength(full, 'utf8') <= MAX_FULL_RULES) return full;
    this.warnOnce('full', `memory vault: the rules with every topic pass ${MAX_FULL_RULES} bytes, so other runners get the core alone`);
    return renderRules(RULES_PATH, rules);
  }

  // vault-rules.json, if its HMAC holds: anything else is a fresh start.
  private readState(): State {
    const raw = readJsonSync<{ mac?: unknown; state?: unknown }>(this.file);
    const fresh: State = { written: {}, proposed: {}, pathFixes: {}, history: {} };
    if (!raw) return fresh;
    const s = raw.state as Partial<State> | undefined;
    const want = Buffer.from(this.d.sign(`vault-rules-v1\n${JSON.stringify(s ?? null)}`), 'utf8');
    const got = Buffer.from(typeof raw.mac === 'string' ? raw.mac : '', 'utf8');
    if (!s || typeof s !== 'object' || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      this.warnOnce('state', 'memory vault: vault-rules.json failed its check; starting from the vault alone');
      return fresh;
    }
    this.said.delete('state');
    const obj = <T>(x: unknown): Record<string, T> => (x && typeof x === 'object' && !Array.isArray(x) ? { ...(x as Record<string, T>) } : {});
    const written: Record<string, Written> = {};
    for (const [rel, w] of Object.entries(obj<Partial<Written>>(s.written))) {
      if (typeof w?.hash === 'string' && typeof w.real === 'string' && typeof w.body === 'string') written[rel] = { hash: w.hash, real: w.real, body: w.body };
    }
    const proposed: State['proposed'] = {};
    for (const [rel, p] of Object.entries(obj<Partial<{ hash: string; id: string }>>(s.proposed))) {
      if (typeof p?.hash === 'string' && typeof p.id === 'string') proposed[rel] = { hash: p.hash, id: p.id };
    }
    const pathFixes: Record<string, string> = {};
    for (const [rel, h] of Object.entries(obj<unknown>(s.pathFixes))) if (typeof h === 'string') pathFixes[rel] = h;
    const history: Record<string, string[]> = {};
    for (const [rel, hs] of Object.entries(obj<unknown>(s.history))) {
      if (Array.isArray(hs)) history[rel] = hs.filter((h): h is string => typeof h === 'string').slice(-MAX_HISTORY);
    }
    const a = s.adopt;
    const adopt = a && typeof a.hash === 'string' && typeof a.id === 'string' && typeof a.real === 'string' ? { hash: a.hash, id: a.id, real: a.real } : undefined;
    return {
      ...(s.takeover === true ? { takeover: true as const } : {}),
      ...(adopt ? { adopt } : {}),
      ...(typeof s.declined === 'string' ? { declined: s.declined } : {}),
      written,
      proposed,
      pathFixes,
      history,
    };
  }

  private save(): void {
    const body = JSON.stringify(this.state);
    atomicWriteFileSync(this.file, `{"mac":${JSON.stringify(this.d.sign(`vault-rules-v1\n${body}`))},"state":${body}}\n`, 0o600);
    this.dirty = false;
  }

  private forget(change: () => void): void {
    change();
    this.dirty = true;
  }

  private warnOnce(key: string, msg: string, extra: Record<string, unknown> = {}): void {
    if (this.said.get(key) === msg) return;
    this.said.set(key, msg);
    this.d.log.warn(msg, extra);
  }

  // One file's work; a failure is said once and leaves the others to go on.
  private guard(rel: string, run: () => void): void {
    try {
      run();
    } catch (e) {
      this.warnOnce(rel, 'memory vault: a global rules file could not be written', { path: rel, error: String((e as Error)?.message ?? e) });
    }
  }

  private pending(id: string): boolean {
    return PROPOSAL_ID.test(id) && Boolean(lstatOr(path.join(this.d.vault.proposalsDir, id))?.isFile());
  }

  // ~/.claude and ~/.claude/rules must be real folders: through a link there
  // a write lands somewhere else (~/.claude/rules -> ~/.claude had a topic
  // overwrite CLAUDE.md, Codex, 1 Dec). Made so above; this holds if one is
  // swapped in between.
  // `base`: where the check starts (a Claude login's real folder for its rules/).
  private parentsReal(file: string, base = this.d.home): boolean {
    let cur = base;
    for (const seg of path.relative(base, path.dirname(file)).split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = lstatOr(cur);
      if (!st) return true;
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    return true;
  }

  // Taken over once a RULES.md is approved: only an approval (or the user's
  // own write) makes a signed one, and the signed state remembers it if it
  // goes. Never guessed from anything else on disk (git history included,
  // which anyone can commit to).
  private takeoverOn(rules: string | undefined): boolean {
    if (rules === undefined && !this.state.takeover) return false;
    if (!this.state.takeover) {
      this.forget(() => (this.state.takeover = true));
      this.d.log.info('memory vault: global/RULES.md is approved, so ~/.claude/CLAUDE.md is written from it from now on');
    }
    return true;
  }

  // The offer waiting was the RULES.md approved: that very text.
  private adopted(rules: string | undefined): boolean {
    const a = this.state.adopt;
    return Boolean(a && rules !== undefined && !this.pending(a.id) && sha256(rules) === a.hash);
  }

  private claudeLinkedSaid(): boolean {
    if (!claudeLinked(this.d.home)) return false;
    this.warnOnce(RULES_PATH, 'memory vault: ~/.claude is a link (or not a folder), so the vault leaves it alone and every brief carries global/RULES.md');
    return true;
  }

  // No RULES.md yet: CLAUDE.md offered as one, once per text. A newer text
  // replaces the offer still waiting; one answered isn't asked again.
  private offerAdoption(entry: string, pass: VaultRulesPass): void {
    if (this.claudeLinkedSaid()) return;
    const seen = look(entry);
    if (seen.state === 'missing') return;
    if (seen.state !== 'text') {
      this.warnOnce(RULES_PATH, 'memory vault: ~/.claude/CLAUDE.md is not a text file it can read, so it is not offered as global/RULES.md', { file: entry });
      return;
    }
    const text = stripGenerated(RULES_PATH, seen.text).replace(/\r\n/g, '\n');
    if (!text.trim()) return;
    if (Buffer.byteLength(text, 'utf8') > MAX_RULES_BODY) {
      this.warnOnce(RULES_PATH, `memory vault: ~/.claude/CLAUDE.md is over ${MAX_RULES_BODY} bytes, too big for global/RULES.md`, { file: entry });
      return;
    }
    const hash = sha256(text);
    const had = this.state.adopt;
    if (had?.hash === hash || this.state.declined === hash) return;
    if (had && this.pending(had.id)) this.d.vault.dismissProposal(had.id);
    const res = this.d.vault.write(RULES_PATH, text, { author: 'adopt' });
    if (res.outcome !== 'proposed_tier1') {
      this.warnOnce(RULES_PATH, 'memory vault: could not offer ~/.claude/CLAUDE.md as global/RULES.md', { reason: res.reason });
      return;
    }
    const id = path.basename(res.path);
    this.forget(() => (this.state.adopt = { hash, id, real: seen.real }));
    pass.proposed.push(res.path);
    this.d.log.info('memory vault: offered ~/.claude/CLAUDE.md as global/RULES.md; once a RULES.md is approved, the vault writes CLAUDE.md', { proposal: id });
  }

  private syncRules(entry: string, rules: string | undefined, pass: VaultRulesPass): void {
    if (this.claudeLinkedSaid()) return;
    let body = rules;
    if (body === undefined) {
      // Gone from the vault, and git couldn't put it back: CLAUDE.md goes
      // back to the last rules written, never stays at whatever is in it.
      // With no copy, nothing approved is known: it's left as it is.
      body = this.state.written[RULES_PATH]?.body;
      this.warnOnce(
        `${RULES_PATH}:gone`,
        body === undefined
          ? 'memory vault: global/RULES.md has gone from the vault and no approved copy is left; CLAUDE.md left as it is'
          : 'memory vault: global/RULES.md has gone from the vault; CLAUDE.md is kept at the last rules written',
      );
      if (body === undefined) return;
    } else {
      this.said.delete(`${RULES_PATH}:gone`);
    }
    const b = body;
    this.guard(RULES_PATH, () => this.reconcile(RULES_PATH, entry, b, pass));
  }

  private syncTopics(pass: VaultRulesPass): void {
    if (claudeLinked(this.d.home)) return;
    const rulesDir = path.join(this.d.home, '.claude', 'rules');
    const dir = path.join(this.d.home, '.claude', RULE_TOPICS_FOLDER);
    // Threadbear's own folders, each on its own, so trouble with one never
    // leaves the other unguarded. rules/ is made even empty, so every Claude
    // login gets its link to it (claude-home-share.ts).
    const rulesOk = this.realFolder(rulesDir, pass, true);
    const topicsOk = this.realFolder(dir, pass, false);
    const names = new Set(topicNames(path.join(this.d.vault.dir, ...RULE_TOPICS.split('/'))));
    for (const rel of Object.keys(this.state.written)) {
      if (rel === RULES_PATH) continue;
      const name = isTopic(rel) ? rel.slice(RULE_TOPICS.length + 1) : '';
      if (TOPIC_NAME.test(name)) names.add(name);
      else this.forget(() => delete this.state.written[rel]);
    }
    const approved = new Map<string, string>();
    const emptied: string[] = [];
    for (const name of [...names].sort()) {
      const rel = `${RULE_TOPICS}/${name}`;
      let body = this.d.vault.heal(rel);
      // Emptied by an approval: its file comes out (below, once rules/ has been
      // cleared of what this wrote there while it still knows what that was).
      if (body === '') {
        if (this.state.written[rel]) emptied.push(name);
        continue;
      }
      if (body === undefined) {
        // Gone from the vault without an approval: never taken out for that.
        body = this.state.written[rel]?.body;
        if (body === undefined) continue;
        this.warnOnce(`${rel}:gone`, 'memory vault: a rule topic has gone from the vault; its file is kept at the last rules written', { path: rel });
      }
      approved.set(name, body);
    }
    // Written (and recorded) in rule-topics/ first: a topic written in rules/
    // before 1 Dec 2026 is cleared from there only once its new file is.
    if (topicsOk) {
      for (const [name, body] of approved) {
        const rel = `${RULE_TOPICS}/${name}`;
        this.guard(rel, () => this.reconcile(rel, path.join(dir, name), body, pass));
      }
    }
    if (rulesOk) this.guard('rules', () => this.clearRulesFolder(rulesDir, dir, approved, pass));
    if (topicsOk) {
      for (const name of emptied) {
        const rel = `${RULE_TOPICS}/${name}`;
        this.guard(rel, () => this.retire(rel, path.join(dir, name), pass));
      }
      // Anything else there that's a .md file, a folder or a link is no
      // approved topic: moved aside, a topic's text proposed.
      this.guard('rule-topics', () => {
        if (!lstatOr(dir)) return;
        const ours = [...approved.keys()].map((n) => fileId(path.join(dir, n)));
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (approved.has(e.name) || (e.isFile() && !e.name.endsWith('.md'))) continue;
          // An approved topic under another case of its name (a disk that ignores case): the same file.
          if (e.isFile() && ours.some((o) => sameFile(o, fileId(path.join(dir, e.name))))) continue;
          this.guard(`${RULE_TOPICS}/${e.name}`, () => this.evict(dir, e.name, pass, true, approved));
        }
      });
    }
    if (rulesOk) this.guardLogins(rulesDir, approved, pass);
    this.guard(RULES_PATH, () => this.offerPathFix(pass));
  }

  // One of Threadbear's own folders as a real folder: a link or a file in its
  // place is moved aside for one (`make`: made even when missing). False
  // when it can't be.
  private realFolder(d: string, pass: VaultRulesPass, make: boolean): boolean {
    let ok = false;
    this.guard(d, () => {
      const st = lstatOr(d);
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        ok = true;
        return;
      }
      if (st && !this.keep(RULE_TOPICS, d, { file: d }, pass, 'was not a folder')) return;
      if (!st && !make) {
        ok = true;
        return;
      }
      if (!this.parentsReal(path.join(d, 'x'))) return;
      fs.mkdirSync(d, { recursive: true });
      ok = true;
    });
    return ok;
  }

  // ~/.claude/rules: Claude Code loads every .md file there (in folders too)
  // at startup, so nothing approved goes there. A topic this wrote there
  // before, still as written, is cleared once its rule-topics/ file is
  // written and recorded; anything else it would load is moved aside, a
  // topic's text proposed unless it's the approved text already.
  private clearRulesFolder(rulesDir: string, topicsDir: string, approved: Map<string, string>, pass: VaultRulesPass): void {
    for (const e of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.md')) continue;
      const file = path.join(rulesDir, e.name);
      const rel = TOPIC_NAME.test(e.name) ? `${RULE_TOPICS}/${e.name}` : undefined;
      if (rel && e.isFile()) {
        const seen = look(file);
        const now = approved.get(e.name);
        const was = [now, this.state.written[rel]?.body].filter((b): b is string => b !== undefined);
        // Any text this wrote there, the current or an earlier one (a topic updated before its move, Neon, 1 Dec).
        const ours = seen.state === 'text' && !seen.link && (was.some((b) => renderedFrom(rel, b, seen.text)) || (this.state.history[rel] ?? []).includes(seen.hash));
        if (ours) {
          // Still approved: not until its new file is written and recorded.
          const moved = now === undefined || path.dirname(this.state.written[rel]?.real ?? '') === realOr(topicsDir);
          if (!moved) continue;
          this.guard(rel, () => {
            if (!this.parentsReal(file) || !same(seen, look(file))) return;
            fs.rmSync(file, { force: true });
            pass.removed.push(file);
            this.d.log.info('memory vault: a rule topic moved from ~/.claude/rules to ~/.claude/rule-topics, where it is read only when needed', { file });
          });
          continue;
        }
      }
      this.guard(`${RULE_TOPICS}/${e.name}`, () => this.evict(rulesDir, e.name, pass, false, approved));
    }
  }

  // Every other Claude login's rules/ is loaded at its startup too: kept a
  // link to ~/.claude/rules (as claude-home-share.ts makes it). One of the
  // login's own is guarded like rules/ (what it would load moved aside, a
  // topic's text proposed), then, once empty, replaced by the link.
  private guardLogins(rulesDir: string, approved: Map<string, string>, pass: VaultRulesPass): void {
    const main = realOr(path.join(this.d.home, '.claude'));
    for (const login of this.d.claudeLogins?.() ?? []) {
      // By the login's real folder: a link above it is fine; only rules/ itself mustn't be one.
      const base = realOr(login);
      if (base === main) continue;
      const at = path.join(base, 'rules');
      this.guard(at, () => {
        const st = lstatOr(at);
        // None yet: claude-home-share.ts links it before the login's next session.
        if (!st || (st.isSymbolicLink() && realOr(at) === realOr(rulesDir))) return;
        if (st.isDirectory() && !st.isSymbolicLink()) {
          for (const e of fs.readdirSync(at, { withFileTypes: true })) {
            if (e.isFile() && !e.name.endsWith('.md')) continue;
            this.guard(`${at}/${e.name}`, () => this.evict(at, e.name, pass, false, approved, base));
          }
          if (fs.readdirSync(at).length) {
            if (fs.readdirSync(at, { withFileTypes: true }).some((e) => !e.isFile() || e.name.endsWith('.md'))) {
              this.warnOnce(at, "memory vault: a Claude login's own rules/ still holds what Claude Code loads and could not be guarded", { folder: at });
            }
            return;
          }
          fs.rmdirSync(at);
        } else if (!this.keep(RULE_TOPICS, at, { file: at }, pass, 'was not a link to ~/.claude/rules')) {
          return;
        }
        fs.symlinkSync(rulesDir, at, process.platform === 'win32' ? 'junction' : undefined);
        this.d.log.info("memory vault: a Claude login's rules/ is a link to ~/.claude/rules again", { login });
      });
    }
  }

  // An approved RULES.md or topic still naming topics at
  // ~/.claude/rules/<name>.md (where they went until 1 Dec 2026, and where
  // nothing approved goes now) is offered once with those paths moved to
  // rule-topics/: never rewritten unasked, as it's approved text.
  private offerPathFix(pass: VaultRulesPass): void {
    const rels = [RULES_PATH, ...topicNames(path.join(this.d.vault.dir, ...RULE_TOPICS.split('/'))).sort().map((n) => `${RULE_TOPICS}/${n}`)];
    for (const rel of rels) {
      const body = this.d.vault.heal(rel);
      if (!body) continue;
      const fixed = body.replace(OLD_TOPIC_PATH, `~/.claude/${RULE_TOPICS_FOLDER}/$1`);
      if (fixed === body) continue;
      const hash = sha256(fixed);
      if (this.state.pathFixes[rel] === hash) continue;
      const res = this.d.vault.write(rel, fixed, { author: 'rule-topics' });
      if (res.outcome !== 'proposed_tier1') continue;
      this.forget(() => (this.state.pathFixes[rel] = hash));
      pass.proposed.push(res.path);
      this.d.log.info('memory vault: proposed rules with their topic paths moved from ~/.claude/rules/ to ~/.claude/rule-topics/', { path: rel, proposal: path.basename(res.path) });
    }
  }

  // `forget`: no record of the name is kept (it's no approved topic).
  // `approved`: the topic's approved text, which isn't proposed again.
  // Proposed under its own name, or an approved topic's that differs only in
  // case (a Mac's disk takes them for one file), never as a second topic.
  private evict(dir: string, name: string, pass: VaultRulesPass, forget: boolean, approved: Map<string, string>, base?: string): void {
    const file = path.join(dir, name);
    if (!this.parentsReal(file, base)) {
      this.warnOnce(file, 'memory vault: a folder on the way to a rules file is a link, so it could not be guarded', { file });
      return;
    }
    const own = TOPIC_NAME.test(name) ? name : undefined;
    const as = own && ([...approved.keys()].find((n) => n.toLowerCase() === own.toLowerCase()) ?? own);
    const rel = as ? `${RULE_TOPICS}/${as}` : undefined;
    const seen = look(file);
    const text = rel && seen.state === 'text' && !seen.link ? stripGenerated(rel, seen.text).replace(/\r\n/g, '\n') : undefined;
    if (!this.keep(rel ?? RULE_TOPICS, file, { file }, pass, 'is no approved rule topic')) return;
    if (rel && text !== undefined && Buffer.byteLength(text, 'utf8') <= MAX_RULES_BODY) this.propose(rel, file, text, approved.get(as!) ?? '', pass);
    const ownRel = own ? `${RULE_TOPICS}/${own}` : undefined;
    if (forget && ownRel && !approved.has(own!) && this.state.written[ownRel]) this.forget(() => delete this.state.written[ownRel]);
  }

  // Makes `entry` hold the vault's `body`, an edit there saved first.
  private reconcile(rel: string, entry: string, body: string, pass: VaultRulesPass): void {
    if (!this.parentsReal(entry)) return;
    const want = renderRules(rel, body);
    const prev = this.state.written[rel];
    // A link is followed only to where it led when this last wrote, or when
    // CLAUDE.md was offered (someone's dotfiles). One leading anywhere else is
    // replaced by the file: where it led is never read, written or removed.
    const known = prev?.real ?? (rel === RULES_PATH && this.adopted(body) ? this.state.adopt?.real : undefined);
    const seen = look(entry);
    const linked = seen.state !== 'missing' && seen.link;
    const ours = linked && known !== undefined && seen.real === known;
    let dest = entry;
    let mode = 0o644;
    let keep: (() => boolean) | undefined;
    if (linked && !ours) {
      this.d.log.warn('memory vault: a global rules file is a link to somewhere else now; the link is replaced', { file: entry, to: seen.real });
    } else if (seen.state === 'text') {
      if (seen.text === want) {
        this.record(rel, body, seen.hash, seen.real);
        return;
      }
      if ((!prev || seen.hash !== prev.hash) && !this.propose(rel, entry, seen.text, body, pass)) return;
      dest = seen.real;
      mode = seen.mode;
    } else if (seen.state === 'big') {
      dest = seen.real;
      mode = seen.mode;
      keep = () => this.keep(rel, entry, { file: seen.real }, pass, `was over ${MAX_MEMORY_FILE} bytes`);
    } else if (seen.state === 'odd' && isTopic(rel) && !linked) {
      // In Threadbear's own folder: whatever it is goes aside.
      keep = () => this.keep(rel, entry, { file: entry }, pass, 'was not a text file it could read');
    } else if (seen.state === 'odd') {
      // A folder, a FIFO, a file it can't open, or our link whose file is out
      // of reach for now: nothing in it can be saved, so nothing is written.
      this.warnOnce(rel, 'memory vault: a global rules file is not a text file it can read; left as it is', { file: entry });
      return;
    } else if (prev) {
      this.d.log.info('memory vault: a global rules file was deleted; written again', { file: entry });
    }
    // Something written since it was read waits for the next pass, which saves it.
    if (!same(seen, look(entry))) return;
    if (keep && !keep()) return;
    atomicWriteFileSync(dest, want, mode);
    // The email watcher may read it as standing decisions: its own write.
    mailPins()?.vouch(dest, want);
    this.record(rel, body, sha256(want), realOr(dest));
    pass.wrote.push(entry);
  }

  // A topic emptied by an approval: its file goes too, an edit there saved first.
  private retire(rel: string, entry: string, pass: VaultRulesPass): void {
    if (!this.parentsReal(entry)) return;
    const prev = this.state.written[rel]!;
    const seen = look(entry);
    // Where it really is, for the email watcher, which may read it as
    // standing decisions: the removal is the vault's own (mail-pins.ts).
    const real = realOr(entry);
    if (seen.state !== 'missing' && seen.link) {
      fs.unlinkSync(entry);
      mailPins()?.vouch(real, null);
      pass.removed.push(entry);
    } else if (seen.state === 'text' || seen.state === 'big') {
      if (seen.state === 'text' && seen.hash !== prev.hash && !this.propose(rel, entry, seen.text, '', pass)) return;
      if (!same(seen, look(entry))) return;
      if (seen.state === 'big' && !this.keep(rel, entry, { file: seen.real }, pass, `was over ${MAX_MEMORY_FILE} bytes`)) return;
      fs.rmSync(entry, { force: true });
      mailPins()?.vouch(real, null);
      pass.removed.push(entry);
    } else if (seen.state === 'odd') {
      if (!this.keep(rel, entry, { file: entry }, pass, 'was not a text file it could read')) return;
      mailPins()?.vouch(real, null);
      pass.removed.push(entry);
    }
    this.forget(() => {
      delete this.state.written[rel];
      delete this.state.proposed[rel];
    });
    this.said.delete(rel);
  }

  // An edit to a written file, as a Tier-1 proposal for its vault file (one
  // too big for that is kept aside whole). False when it couldn't be saved,
  // so the file is left as it is.
  private propose(rel: string, entry: string, text: string, body: string, pass: VaultRulesPass): boolean {
    const edit = stripGenerated(rel, text).replace(/\r\n/g, '\n');
    // Emptied, or only the first line touched: there's nothing to keep.
    if (!edit.trim() || edit === body) return true;
    if (Buffer.byteLength(edit, 'utf8') > MAX_RULES_BODY) return this.keep(rel, entry, { text: edit }, pass, `was over ${MAX_RULES_BODY} bytes, too big for a proposal`);
    const hash = sha256(edit);
    const had = this.state.proposed[rel];
    if (had?.hash === hash && this.pending(had.id)) return true;
    const res = this.d.vault.write(rel, edit, { author: 'hand-edit' });
    if (res.outcome !== 'proposed_tier1') {
      this.warnOnce(rel, 'memory vault: an edit to a global rules file could not be saved as a proposal; left as it is', { file: entry, reason: res.reason });
      return false;
    }
    const id = path.basename(res.path);
    this.forget(() => (this.state.proposed[rel] = { hash, id }));
    this.d.log.info('memory vault: an edit to a global rules file is now a proposal to approve', { file: entry, proposal: id });
    pass.proposed.push(res.path);
    return true;
  }

  // What can't be a proposal (too big, not text, not a rule topic), moved (or
  // written) aside whole into vault-rules-kept/ before the file is written again.
  private keep(rel: string, entry: string, what: { file: string } | { text: string }, pass: VaultRulesPass, why: string): boolean {
    const dir = path.join(this.d.dataDir, VAULT_RULES_KEPT);
    const dest = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${rel.replace(/\//g, '__')}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ('text' in what) atomicWriteFileSync(dest, what.text, 0o600);
      else moveAside(what.file, dest);
    } catch (e) {
      this.warnOnce(rel, `memory vault: a global rules file that ${why} could not be moved aside; left as it is`, { file: entry, error: String((e as Error)?.message ?? e) });
      return false;
    }
    this.d.log.warn(`memory vault: a global rules file that ${why} was moved aside whole`, { file: entry, kept: dest });
    pass.kept.push(dest);
    return true;
  }

  private record(rel: string, body: string, hash: string, real: string): void {
    // Right again: a later trouble with it is said again.
    this.said.delete(rel);
    const prev = this.state.written[rel];
    if (prev?.hash === hash && prev.real === real && prev.body === body && !(rel === RULES_PATH && this.state.adopt)) return;
    this.forget(() => {
      if (prev && prev.hash !== hash) this.state.history[rel] = [...(this.state.history[rel] ?? []).filter((h) => h !== prev.hash), prev.hash].slice(-MAX_HISTORY);
      this.state.written[rel] = { hash, real, body };
      if (rel === RULES_PATH) delete this.state.adopt;
    });
  }
}

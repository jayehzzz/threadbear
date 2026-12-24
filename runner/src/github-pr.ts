// A GitHub pull request read and acted on through the gh CLI, for the app's
// PR view: a PR link clicked in a reply opens as a tab in the side pane
// (docs/protocol/panels.md, "Pull requests"). Mike asked
// for it on 18 Nov after trying Capy, which opens PRs beside the chat rather
// than sending you to the browser.
//
// Every gh call names the repo (with -R, or as a GraphQL variable) and runs
// from the temp folder, never a checkout, so no repo's own git config or
// hooks run under it (as loose-ends.ts's githubPr). What's sent to GitHub is only what the person
// clicked: a merge, a close, a review, or the comment they typed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gh as realGh, ghWithin, type Gh } from './land-gate.ts';
import { extForMediaType, readImageInfo } from './media.ts';
import { untrustedGitRunSync } from './safe-git.ts';
import { parseHunks } from './adapters/codex/normalize.ts';
import type { Hunk } from './protocol.ts';
import { fetchLineComments, reactionsOf, REACTIONS, type GhReactions, type PrCode } from './pr-line-comments.ts';

export type PrRef = { owner: string; repo: string; number: number };
export type PrState = 'open' | 'draft' | 'merged' | 'closed';
type CheckState = 'passed' | 'failed' | 'running' | 'pending' | 'skipped';
type MergeMethod = 'rebase' | 'squash' | 'merge';
export type PrFile = { path: string; from?: string; additions: number; deletions: number; hunks: Hunk[]; binary?: boolean };
type PrCheck = { name: string; state: CheckState; url?: string; seconds?: number };
export type PrReaction = { content: string; count: number; /** The signed-in account is one of them. */ mine: boolean };
export type PrActivity = {
  /** `line` is a comment on a line of code (pr-line-comments.ts). */
  kind: 'comment' | 'review' | 'line';
  author: string;
  body: string;
  at: string;
  review?: 'approved' | 'changes' | 'commented' | 'dismissed';
  /** Written by a GitHub App or bot account, so the app folds it to a line. */
  bot?: boolean;
  /** The author's picture on avatars.githubusercontent.com. */
  avatar?: string;
  /** GitHub's node id, which an edit or a reaction names. */
  id?: string;
  /** The entry's own address on github.com. */
  url?: string;
  /** Written by the signed-in gh account. */
  mine?: boolean;
  reactions?: PrReaction[];
  /** Where on the code it is, on a `line` entry that isn't a reply. */
  code?: PrCode;
  /** What's been said under a `line` entry, the oldest first. */
  replies?: PrActivity[];
};
export type PrView = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  state: PrState;
  head: string;
  base: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  body: string;
  createdAt: string;
  mergedAt?: string;
  closedAt?: string;
  mergedBy?: string;
  /** GitHub's review decision: approved, changes (requested), required, or "". */
  review: string;
  /** Whether it merges cleanly: yes, conflicts, or unknown (GitHub still working it out). */
  mergeable: 'yes' | 'conflicts' | 'unknown';
  /** The signed-in gh account can merge and close it (write access or more). */
  canMerge: boolean;
  /** The merge methods the repo allows, in the order the Merge menu lists them. */
  mergeMethods: MergeMethod[];
  checks: PrCheck[];
  activity: PrActivity[];
  files: PrFile[];
  /** Why files is empty when it shouldn't be (the diff couldn't be read). */
  filesError?: string;
  /** Lines left out of a very large diff. */
  filesCut?: number;
  /** Asked for without its files: they come from `fetchPrFiles`. */
  filesLater?: boolean;
  /** Whether this gh can put pictures in a comment (2.99.0 or later). */
  attach?: boolean;
  /** Why no comment on a line of code is in activity when some may be. */
  linesError?: string;
  /** Threads on lines of code left out, past the newest 100. */
  linesCut?: number;
};

export type PrFiles = Pick<PrView, 'files' | 'filesError' | 'filesCut'>;

// A name gh takes as a repo: GitHub's own rules, and never starting with a
// "-" that gh would read as a flag.
const NAME = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const PR_URL = /^https:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/(\d+)(?:[/?#]|$)/i;

export function parsePrUrl(url: string): PrRef | undefined {
  const m = PR_URL.exec(url.trim());
  if (!m || !NAME.test(m[1]) || !NAME.test(m[2])) return undefined;
  const number = Number(m[3]);
  return number > 0 && Number.isSafeInteger(number) ? { owner: m[1], repo: m[2], number } : undefined;
}

const repoArg = (r: { owner: string; repo: string }) => `${r.owner}/${r.repo}`;
// No gh on this Mac is a stranger's likeliest failure: say what to do about it.
const failed = (stderr: string) =>
  /\bENOENT\b/.test(stderr) ? 'Opening PRs here needs the gh command line tool: install it and run gh auth login.' : stderr.trim().split('\n').filter(Boolean).slice(-2).join(' ') || 'gh failed';
// gh from the temp folder (see the top).
const run = (gh: Gh, args: string[]) => gh(args, os.tmpdir());

// A very large PR's diff is cut here: the pane draws every line it's given.
const MAX_DIFF_LINES = 20_000;

/** A whole-PR patch (`gh pr diff`) as files with their hunks. */
export function splitPatch(patch: string): PrFile[] {
  const files: PrFile[] = [];
  const parts = patch.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '));
  for (const part of parts) {
    const head = part.slice(0, part.indexOf('\n') === -1 ? undefined : part.indexOf('\n'));
    // "diff --git a/x b/y": the paths can hold spaces, so the rename lines
    // and +++ say it better when they're there.
    const m = /^diff --git a\/(.*) b\/(.*)$/.exec(head);
    const renameFrom = /^rename from (.*)$/m.exec(part)?.[1];
    const renameTo = /^rename to (.*)$/m.exec(part)?.[1];
    const plus = /^\+\+\+ b\/(.*)$/m.exec(part)?.[1];
    const minus = /^--- a\/(.*)$/m.exec(part)?.[1];
    const path = renameTo ?? plus ?? m?.[2] ?? minus ?? '';
    if (!path) continue;
    const hunks = parseHunks(part);
    let additions = 0;
    let deletions = 0;
    for (const h of hunks)
      for (const l of h.lines) {
        if (l.startsWith('+')) additions++;
        else if (l.startsWith('-')) deletions++;
      }
    const file: PrFile = { path, additions, deletions, hunks };
    if (renameFrom && renameFrom !== path) file.from = renameFrom;
    if (/^Binary files /m.test(part)) file.binary = true;
    files.push(file);
  }
  return files;
}

function cutFiles(files: PrFile[]): { files: PrFile[]; cut: number } {
  let left = MAX_DIFF_LINES;
  let cut = 0;
  for (const f of files)
    for (const h of f.hunks) {
      if (h.lines.length <= left) left -= h.lines.length;
      else {
        cut += h.lines.length - left;
        h.lines = h.lines.slice(0, left);
        left = 0;
      }
    }
  for (const f of files) f.hunks = f.hunks.filter((h) => h.lines.length);
  return { files, cut };
}

function checkState(c: any): CheckState {
  const s = String(c.status ?? '').toUpperCase();
  const v = String(c.conclusion || c.state || '').toUpperCase();
  if (c.__typename === 'CheckRun' && s && s !== 'COMPLETED') return s === 'IN_PROGRESS' ? 'running' : 'pending';
  if (v === 'SUCCESS' || v === 'NEUTRAL') return 'passed';
  if (v === 'SKIPPED' || v === 'CANCELLED' || v === 'STALE') return 'skipped';
  if (v === 'PENDING' || v === 'EXPECTED') return 'pending';
  if (!v) return 'pending';
  return 'failed';
}

const CHECK_ORDER: CheckState[] = ['failed', 'running', 'pending', 'passed', 'skipped'];

function checks(rollup: any[]): PrCheck[] {
  const out = rollup.map((c): PrCheck => {
    const check: PrCheck = { name: String(c.name || c.context || 'Check'), state: checkState(c) };
    const url = c.detailsUrl || c.targetUrl;
    if (typeof url === 'string' && url.startsWith('https://')) check.url = url;
    const from = Date.parse(c.startedAt);
    const to = Date.parse(c.completedAt);
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) check.seconds = Math.round((to - from) / 1000);
    return check;
  });
  // Failed first: that's what decides whether to merge. Stable within a state.
  return out.map((c, i) => [c, i] as const).sort((a, b) => CHECK_ORDER.indexOf(a[0].state) - CHECK_ORDER.indexOf(b[0].state) || a[1] - b[1]).map(([c]) => c);
}

const REVIEW: Record<string, PrActivity['review']> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', COMMENTED: 'commented', DISMISSED: 'dismissed' };

const nodeId = (n: { id?: unknown }): { id?: string } => (typeof n.id === 'string' && n.id ? { id: n.id } : {});

function activity(comments: any[], reviews: any[]): PrActivity[] {
  const out: PrActivity[] = [];
  for (const c of comments ?? []) out.push({ kind: 'comment', author: String(c.author?.login ?? 'ghost'), body: String(c.body ?? ''), at: String(c.createdAt ?? ''), ...nodeId(c) });
  for (const r of reviews ?? []) {
    const review = REVIEW[String(r.state ?? '')];
    if (!review || review === 'dismissed' || (review === 'commented' && !String(r.body ?? '').trim())) continue;
    out.push({ kind: 'review', author: String(r.author?.login ?? 'ghost'), body: String(r.body ?? ''), at: String(r.submittedAt ?? ''), review, ...nodeId(r) });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Oldest first. A review and the lines sent with it are the same time: the
 *  review goes first, then the resolved ones, so the app folds those as one. */
function inOrder(list: PrActivity[]): PrActivity[] {
  const rank = (a: PrActivity) => (a.kind !== 'line' ? 0 : a.code?.resolved ? 1 : 2);
  return list.sort((a, b) => a.at.localeCompare(b.at) || rank(a) - rank(b));
}

function prState(v: any): PrState {
  const s = String(v.state ?? '').toUpperCase();
  if (s === 'MERGED') return 'merged';
  if (s === 'CLOSED') return 'closed';
  return v.isDraft ? 'draft' : 'open';
}

// What `gh pr view` doesn't say about a comment: its author's picture and
// whether that's a bot, whether the signed-in account wrote it, and which
// reactions are theirs. From one GraphQL read that also has
// the repo's merge settings (as `gh repo view` gave them). The first and
// last 100 of each, as a long PR's middle is mostly the same few authors.
const AUTHOR = 'id url viewerDidAuthor author{login avatarUrl(size:64) __typename} reactionGroups{content viewerHasReacted reactors{totalCount}}';
const REPO_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){viewerPermission rebaseMergeAllowed squashMergeAllowed mergeCommitAllowed pullRequest(number:$number){comments(last:100){nodes{${AUTHOR}}} firstComments:comments(first:100){nodes{${AUTHOR}}} reviews(last:100){nodes{${AUTHOR}}} firstReviews:reviews(first:100){nodes{${AUTHOR}}}}}}`;
type GhAuthorNode = {
  id?: string;
  url?: string;
  viewerDidAuthor?: boolean;
  author?: { login?: string; avatarUrl?: string; __typename?: string } | null;
  reactionGroups?: GhReactions;
} | null;
type GhAuthors = { nodes?: GhAuthorNode[] } | null;
type GhRepo = {
  viewerPermission?: string;
  rebaseMergeAllowed?: boolean;
  squashMergeAllowed?: boolean;
  mergeCommitAllowed?: boolean;
  pullRequest?: { comments?: GhAuthors; firstComments?: GhAuthors; reviews?: GhAuthors; firstReviews?: GhAuthors } | null;
};
type Author = { bot: boolean; avatar?: string };
type Entry = Pick<PrActivity, 'url' | 'mine' | 'reactions'>;

/** The repo part of the GraphQL answer, or nothing when it can't be read.
 *  A part GitHub couldn't give (the PR, say) makes gh exit non-zero with
 *  the rest still there, so what's there is used. */
function readRepo(out: { stdout: string }): GhRepo | undefined {
  try {
    const repo = (JSON.parse(out.stdout) as { data?: { repository?: GhRepo | null } })?.data?.repository;
    return repo && typeof repo === 'object' ? repo : undefined;
  } catch {
    return undefined;
  }
}

function nodesOf(repo: GhRepo | undefined): GhAuthorNode[] {
  const pr = repo?.pullRequest;
  return [pr?.comments, pr?.firstComments, pr?.reviews, pr?.firstReviews].flatMap((list) => (Array.isArray(list?.nodes) ? list.nodes : []));
}

/** Each author login the read saw, with its picture and whether it's a bot. */
function authorsOf(repo: GhRepo | undefined): Map<string, Author> {
  const out = new Map<string, Author>();
  for (const n of nodesOf(repo)) {
    const a = n?.author;
    if (!a || typeof a.login !== 'string' || !a.login) continue;
    const author: Author = { bot: a.__typename === 'Bot' };
    if (typeof a.avatarUrl === 'string' && a.avatarUrl.startsWith('https://')) author.avatar = a.avatarUrl;
    out.set(a.login, author);
  }
  return out;
}

/** What each entry's own node says of it, by its id. */
function entriesOf(repo: GhRepo | undefined): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const n of nodesOf(repo)) {
    if (!n || typeof n.id !== 'string' || !n.id) continue;
    const reactions = reactionsOf(n.reactionGroups);
    out.set(n.id, {
      ...(typeof n.url === 'string' && n.url.startsWith('https://github.com/') ? { url: n.url } : {}),
      ...(n.viewerDidAuthor === true ? { mine: true } : {}),
      ...(reactions.length ? { reactions } : {}),
    });
  }
  return out;
}

/** The entries with their author's picture and bot mark, by login: the two
 *  reads can differ by a comment made between them, so never by position. */
function withAuthors(list: PrActivity[], repo: GhRepo | undefined): PrActivity[] {
  const [authors, entries] = [authorsOf(repo), entriesOf(repo)];
  return list.map((a) => {
    const who = authors.get(a.author);
    return { ...a, ...(who ? { bot: who.bot, ...(who.avatar ? { avatar: who.avatar } : {}) } : {}), ...(a.id ? entries.get(a.id) : {}) };
  });
}

/** From this one on, `gh pr comment` takes --attach (1 Sept 2026). */
const ATTACH_FROM = [2, 99];
const VERSION_TTL_MS = 60_000;
let attachRead: { at: number; can: Promise<boolean | undefined> } | undefined;

export function canAttach(version: string): boolean | undefined {
  const m = /\bgh version (\d+)\.(\d+)/.exec(version);
  if (!m) return undefined;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > ATTACH_FROM[0] || (major === ATTACH_FROM[0] && minor >= ATTACH_FROM[1]);
}

/** Kept a minute, so updating gh shows without a restart. */
function readAttach(gh: Gh): Promise<boolean | undefined> {
  const ask = async () => canAttach((await run(gh, ['--version'])).stdout);
  if (gh !== realGh) return ask();
  if (!attachRead || Date.now() - attachRead.at > VERSION_TTL_MS) attachRead = { at: Date.now(), can: ask() };
  return attachRead.can;
}

const VIEW_FIELDS = 'number,title,url,state,isDraft,author,headRefName,baseRefName,additions,deletions,changedFiles,body,createdAt,mergedAt,closedAt,mergedBy,reviewDecision,mergeable,statusCheckRollup,comments,reviews';

/** A PR's files, from its whole diff. A big PR's diff is the slowest of
 *  the reads (two seconds for 600 KB, 19 Nov), so the app asks for it
 *  apart and shows the rest first. */
export async function fetchPrFiles(ref: PrRef, gh: Gh = realGh): Promise<PrFiles> {
  return prFiles(await run(gh, ['pr', 'diff', String(ref.number), '-R', repoArg(ref)]));
}

function prFiles(diffOut: { ok: boolean; stdout: string; stderr: string }): PrFiles {
  if (!diffOut.ok) return { files: [], filesError: failed(diffOut.stderr) };
  const { files, cut } = cutFiles(splitPatch(diffOut.stdout));
  return cut ? { files, filesCut: cut } : { files };
}

/** The PR. With `files: false`, without its files (`filesLater`). */
export async function fetchPr(ref: PrRef, gh: Gh = realGh, opts: { files?: boolean } = {}): Promise<PrView> {
  const R = repoArg(ref);
  const n = String(ref.number);
  const withFiles = opts.files !== false;
  const [viewOut, repoOut, lines, files, attach] = await Promise.all([
    run(gh, ['pr', 'view', n, '-R', R, '--json', VIEW_FIELDS]),
    // Variables rather than names in the query's text: parsePrUrl allows
    // only GitHub's name characters anyway.
    run(gh, ['api', 'graphql', '-f', `query=${REPO_QUERY}`, '-f', `owner=${ref.owner}`, '-f', `name=${ref.repo}`, '-F', `number=${n}`]),
    fetchLineComments(ref, (args) => run(gh, args)),
    withFiles ? fetchPrFiles(ref, gh) : undefined,
    readAttach(gh),
  ]);
  if (!viewOut.ok) throw new Error(failed(viewOut.stderr));
  const v = JSON.parse(viewOut.stdout);
  // Unreadable: no merge methods and no Merge, the rest still shows.
  const repo = readRepo(repoOut);
  const methods: MergeMethod[] = [];
  if (repo?.rebaseMergeAllowed) methods.push('rebase');
  if (repo?.squashMergeAllowed) methods.push('squash');
  if (repo?.mergeCommitAllowed) methods.push('merge');
  const state = prState(v);
  const pr: PrView = {
    url: String(v.url || `https://github.com/${R}/pull/${n}`),
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
    title: String(v.title ?? ''),
    author: String(v.author?.login ?? 'ghost'),
    state,
    head: String(v.headRefName ?? ''),
    base: String(v.baseRefName ?? ''),
    additions: Number(v.additions) || 0,
    deletions: Number(v.deletions) || 0,
    changedFiles: Number(v.changedFiles) || 0,
    body: String(v.body ?? ''),
    createdAt: String(v.createdAt ?? ''),
    review: ({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' } as Record<string, string>)[String(v.reviewDecision ?? '')] ?? '',
    mergeable: v.mergeable === 'MERGEABLE' ? 'yes' : v.mergeable === 'CONFLICTING' ? 'conflicts' : 'unknown',
    canMerge: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(String(repo?.viewerPermission ?? '')) && (state === 'open' || state === 'draft'),
    mergeMethods: methods,
    checks: checks(Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup : []),
    activity: inOrder([...withAuthors(activity(v.comments, v.reviews), repo), ...lines.entries]),
    ...(files ?? { files: [], filesLater: true }),
  };
  if (v.mergedAt) pr.mergedAt = String(v.mergedAt);
  if (v.closedAt) pr.closedAt = String(v.closedAt);
  if (attach !== undefined) pr.attach = attach;
  if (lines.error) pr.linesError = lines.error;
  if (lines.cut) pr.linesCut = lines.cut;
  if (v.mergedBy?.login) pr.mergedBy = String(v.mergedBy.login);
  return pr;
}

export type PrAction =
  | { action: 'merge'; method: MergeMethod }
  | { action: 'close' }
  | { action: 'reopen' }
  // images: files media.import made, in `inbox` below.
  | { action: 'comment'; body?: string; images?: string[] }
  | { action: 'edit'; id: string; body: string }
  | { action: 'react'; id: string; content: string; on: boolean }
  // thread: a `line` entry's code.thread.
  | { action: 'reply'; thread: string; body: string }
  | { action: 'resolve'; thread: string; on: boolean }
  | { action: 'approve'; body?: string }
  | { action: 'requestChanges'; body?: string }
  | { action: 'ready' };

// A comment's, a review's or a line comment's node id, as GitHub writes them,
// and a thread's on a line of code.
const NODE_ID = /^(IC|PRR|PRRC)_[A-Za-z0-9_-]{4,200}$/;
const THREAD_ID = /^PRRT_[A-Za-z0-9_-]{4,200}$/;
const MAX_PICTURES = 20;
// Uploading can take far longer than any other call, and one stopped half
// way may have posted already.
const UPLOAD_TIMEOUT_MS = 180_000;

function mutation(input: string, name: string, vars: Record<string, string>, answer = 'clientMutationId'): string[] {
  const fields = Object.keys(vars);
  const query = `mutation(${fields.map((f) => `$${f}:${f === 'content' ? 'ReactionContent' : f === 'body' ? 'String' : 'ID'}!`).join(',')}){${name}(input:{${input}}){${answer}}}`;
  return ['api', 'graphql', '-f', `query=${query}`, ...fields.flatMap((f) => ['-f', `${f}=${vars[f]}`])];
}

/** The pictures copied into a folder of their own under plain names, as gh
 *  reads a "#" in a path as the start of its alt text. Only ones
 *  media.import put in `inbox`: a comment is never a way to publish some
 *  other file. */
function stagePictures(images: string[], inbox: string | undefined): { dir: string; args: string[] } {
  if (images.length > MAX_PICTURES) throw new Error(`a comment takes up to ${MAX_PICTURES} pictures`);
  if (!inbox) throw new Error("pictures can't be sent from here");
  const root = fs.realpathSync(inbox);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threadbear-pr-'));
  try {
    const args = images.map((file, i) => {
      const real = fs.lstatSync(file).isSymbolicLink() ? '' : fs.realpathSync(file);
      const info = real.startsWith(root + path.sep) ? readImageInfo(real) : null;
      if (!info) throw new Error(`not a picture that can be sent: ${path.basename(file)}`);
      const copy = path.join(dir, `picture-${i + 1}.${extForMediaType(info.mediaType)}`);
      fs.copyFileSync(real, copy);
      return `--attach=${copy}#Picture ${i + 1}`;
    });
    return { dir, args };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** Does what was clicked, and throws gh's own words when GitHub says no. */
export async function prAct(ref: PrRef, a: PrAction, gh: Gh = realGh, inbox?: string): Promise<{ pending?: boolean }> {
  const base = [String(ref.number), '-R', repoArg(ref)];
  const body = 'body' in a && typeof a.body === 'string' ? a.body.trim() : '';
  let args: string[];
  switch (a.action) {
    case 'merge':
      if (!['rebase', 'squash', 'merge'].includes(a.method)) throw new Error(`unknown merge method ${String(a.method)}`);
      args = ['pr', 'merge', ...base, `--${a.method}`];
      break;
    case 'close':
      args = ['pr', 'close', ...base];
      break;
    case 'reopen':
      args = ['pr', 'reopen', ...base];
      break;
    // A draft marked ready for review, as it can't be merged until it is.
    case 'ready':
      args = ['pr', 'ready', ...base];
      break;
    case 'comment': {
      const images = a.images ?? [];
      if (!body && !images.length) throw new Error('the comment is empty');
      // --body=<text> in one argument, so words starting with "-" can't
      // be read as a flag of gh's.
      args = ['pr', 'comment', ...base, ...(body ? [`--body=${body}`] : [])];
      if (!images.length) break;
      if ((await readAttach(gh)) === false) throw new Error('Pictures need gh 2.99.0 or newer: run brew upgrade gh, then try again.');
      const staged = stagePictures(images, inbox);
      try {
        const out = await run(gh === realGh ? ghWithin(UPLOAD_TIMEOUT_MS) : gh, [...args, ...staged.args]);
        if (!out.ok) throw new Error(failed(out.stderr));
      } finally {
        fs.rmSync(staged.dir, { recursive: true, force: true });
      }
      return {};
    }
    case 'edit':
      if (!NODE_ID.test(String(a.id))) throw new Error("that comment can't be edited here");
      if (!body) throw new Error('the comment is empty');
      if (a.id.startsWith('PRRC_')) args = mutation('pullRequestReviewCommentId:$id,body:$body', 'updatePullRequestReviewComment', { id: a.id, body });
      else if (a.id.startsWith('PRR_')) args = mutation('pullRequestReviewId:$id,body:$body', 'updatePullRequestReview', { id: a.id, body });
      else args = mutation('id:$id,body:$body', 'updateIssueComment', { id: a.id, body });
      break;
    case 'react':
      if (!NODE_ID.test(String(a.id)) || !REACTIONS.has(String(a.content))) throw new Error("that can't be reacted to here");
      args = mutation('subjectId:$id,content:$content', a.on === false ? 'removeReaction' : 'addReaction', { id: a.id, content: a.content });
      break;
    case 'reply': {
      if (!THREAD_ID.test(String(a.thread))) throw new Error("that can't be replied to here");
      if (!body) throw new Error('the reply is empty');
      const said = await run(gh, mutation('pullRequestReviewThreadId:$id,body:$body', 'addPullRequestReviewThreadReply', { id: a.thread, body }, 'comment{state}'));
      if (!said.ok) throw new Error(failed(said.stderr));
      // With a review of theirs begun on GitHub and not submitted, GitHub
      // puts the reply in that, where nobody else sees it yet.
      return /"state"\s*:\s*"PENDING"/.test(said.stdout) ? { pending: true } : {};
    }
    case 'resolve':
      if (!THREAD_ID.test(String(a.thread))) throw new Error("that can't be resolved here");
      args = mutation('threadId:$id', a.on === false ? 'unresolveReviewThread' : 'resolveReviewThread', { id: a.thread });
      break;
    case 'approve':
      args = ['pr', 'review', ...base, '--approve', ...(body ? [`--body=${body}`] : [])];
      break;
    case 'requestChanges':
      if (!body) throw new Error('say what to change in the comment box first');
      args = ['pr', 'review', ...base, '--request-changes', `--body=${body}`];
      break;
    default:
      throw new Error(`unknown action ${String((a as { action?: unknown }).action)}`);
  }
  const out = await run(gh, args);
  if (!out.ok) throw new Error(failed(out.stderr));
  return {};
}

// Each repo's PR states and titles, for the PR pills and marks in replies. One
// `gh pr list` a repo covers its latest few hundred PRs; one older than
// that just has no colour. Kept a minute, so a transcript full of links
// costs one call a repo.
const STATES_TTL_MS = 60_000;
type PrBrief = { state: PrState; title: string };
const stateCache = new Map<string, { at: number; prs: Promise<Map<number, PrBrief> | undefined> }>();

export async function prStates(urls: string[], gh: Gh = realGh, now = Date.now()): Promise<{ states: Record<string, PrState>; titles: Record<string, string> }> {
  const byRepo = new Map<string, { url: string; ref: PrRef }[]>();
  for (const url of urls.slice(0, 500)) {
    const ref = parsePrUrl(url);
    if (!ref) continue;
    const k = repoArg(ref).toLowerCase();
    byRepo.set(k, [...(byRepo.get(k) ?? []), { url, ref }]);
  }
  const states: Record<string, PrState> = {};
  const titles: Record<string, string> = {};
  await Promise.all(
    [...byRepo.entries()].slice(0, 20).map(async ([k, refs]) => {
      let hit = stateCache.get(k);
      if (!hit || now - hit.at >= STATES_TTL_MS) {
        const prs = run(gh, ['pr', 'list', '-R', repoArg(refs[0].ref), '--state', 'all', '--limit', '300', '--json', 'number,state,isDraft,title']).then((r) => {
          if (!r.ok) return undefined;
          try {
            return new Map<number, PrBrief>((JSON.parse(r.stdout) as any[]).map((p) => [Number(p.number), { state: prState(p), title: String(p.title ?? '') }]));
          } catch {
            return undefined;
          }
        });
        hit = { at: now, prs };
        stateCache.set(k, hit);
      }
      const prs = await hit.prs;
      for (const { url, ref } of refs) {
        const pr = prs?.get(ref.number);
        if (!pr) continue;
        states[url] = pr.state;
        if (pr.title) titles[url] = pr.title;
      }
    }),
  );
  return { states, titles };
}

/** After a merge or close, the next read of that repo's states asks again. */
export function forgetStates(ref: PrRef): void {
  const key = repoArg(ref).toLowerCase();
  stateCache.delete(key);
  statusCache.delete(`${key}#${ref.number}`);
  repoPrsCache.delete(`${key}:open`);
  repoPrsCache.delete(`${key}:all`);
}

// ---- Status for Highlights' Pull requests ----
// Each PR a thread has linked, made or pinned, with what decides whether it
// can merge: CI, the review decision, a merge conflict and review threads
// still open. One `gh api graphql` call asks for every PR at once, and an
// answer is kept 30 seconds, so the app can ask each time Highlights draws.

type PrCi = 'passed' | 'failed' | 'pending' | '';
/** A pull request as `gh api graphql` gives it (PR_FIELDS here, pr-watch.ts's
 *  FIELDS): GitHub can leave any field out. */
type GhAuthor = { login?: string; __typename?: string } | null;
export type GhGraphPr = {
  title?: string;
  state?: string;
  isDraft?: boolean;
  mergeable?: string;
  reviewDecision?: string;
  updatedAt?: string;
  headRefOid?: string;
  commits?: { nodes?: ({ commit?: { statusCheckRollup?: { state?: string } | null } } | null)[] };
  // `comments` and each `authorAssociation` only where pr-watch.ts asks.
  reviewThreads?: { nodes?: ({ id?: string; isResolved?: boolean; comments?: { nodes?: ({ author?: GhAuthor; authorAssociation?: string } | null)[] } } | null)[] };
  reviews?: { nodes?: ({ id?: string; state?: string; body?: string; author?: GhAuthor; authorAssociation?: string } | null)[] };
  comments?: { nodes?: ({ id?: string; author?: GhAuthor; authorAssociation?: string } | null)[] };
};
/** `gh api graphql`'s data, with the PRs asked for as `p<i>` parts. */
export type GhGraphData = { viewer?: { login?: string }; [part: string]: { pullRequest?: GhGraphPr | null } | { login?: string } | null | undefined };
/** The PR in part `p<i>` of an answer, if GitHub gave it. */
export function graphPr(data: GhGraphData, i: number): GhGraphPr | undefined {
  const part = data[`p${i}`];
  return (part && 'pullRequest' in part && part.pullRequest) || undefined;
}
export type PrStatus = {
  title: string;
  state: PrState;
  ci: PrCi;
  review: '' | 'approved' | 'changes' | 'required';
  mergeable: 'yes' | 'conflicts' | 'unknown';
  unresolved: number; // review threads not resolved
  updatedAt: string;
};

const STATUS_TTL_MS = 30_000;
// Highlights keeps 80 items; a thread rarely has more than a few PRs.
const STATUS_MAX = 40;
const statusCache = new Map<string, { at: number; status: PrStatus }>();

const PR_FIELDS = 'title state isDraft mergeable reviewDecision updatedAt commits(last:1){nodes{commit{statusCheckRollup{state}}}} reviewThreads(first:100){nodes{isResolved}}';

const CI: Record<string, PrCi> = { SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: 'pending', EXPECTED: 'pending' };

function prStatusOf(v: GhGraphPr | null | undefined): PrStatus {
  const threads = Array.isArray(v?.reviewThreads?.nodes) ? v.reviewThreads.nodes : [];
  return {
    title: String(v?.title ?? ''),
    state: prState(v ?? {}),
    ci: CI[String(v?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? '')] ?? '',
    review: (({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' }) as Record<string, PrStatus['review']>)[String(v?.reviewDecision ?? '')] ?? '',
    mergeable: v?.mergeable === 'MERGEABLE' ? 'yes' : v?.mergeable === 'CONFLICTING' ? 'conflicts' : 'unknown',
    unresolved: threads.filter((t) => t && t.isResolved === false).length,
    updatedAt: String(v?.updatedAt ?? ''),
  };
}

/**
 * Each PR's status by its URL as asked. A PR GitHub doesn't give is left out.
 * `fresh` asks GitHub even for one read lately: end_turn's open-PR check
 * mustn't see a PR the agent has just merged as open (loose-ends.ts, openPrsOf).
 */
export async function prStatus(urls: string[], gh: Gh = realGh, now = Date.now(), fresh = false): Promise<Record<string, PrStatus>> {
  const out: Record<string, PrStatus> = {};
  const ask: { url: string; ref: PrRef; key: string }[] = [];
  const seen = new Set<string>();
  for (const url of urls.slice(0, 500)) {
    const ref = parsePrUrl(url);
    if (!ref) continue;
    const key = `${repoArg(ref).toLowerCase()}#${ref.number}`;
    const hit = statusCache.get(key);
    if (hit && !fresh && now - hit.at < STATUS_TTL_MS) out[url] = hit.status;
    else if (!seen.has(key) && ask.length < STATUS_MAX) {
      seen.add(key);
      ask.push({ url, ref, key });
    }
  }
  if (!ask.length) return out;
  // parsePrUrl allows only GitHub's name characters, and JSON quoting is
  // GraphQL's string syntax, so nothing from a link reaches the query raw.
  const parts = ask.map(({ ref }, i) => `p${i}:repository(owner:${JSON.stringify(ref.owner)},name:${JSON.stringify(ref.repo)}){pullRequest(number:${ref.number}){${PR_FIELDS}}}`);
  const r = await run(gh, ['api', 'graphql', '-f', `query={${parts.join(' ')}}`]);
  let data: GhGraphData | undefined;
  try {
    data = (JSON.parse(r.stdout) as { data?: GhGraphData })?.data;
  } catch {
    data = undefined;
  }
  // A repo it can't see makes GraphQL say so for that one and still answer
  // the rest, with gh exiting non-zero: so only nothing at all is a failure.
  if (!data) throw new Error(failed(r.stderr));
  ask.forEach(({ url, key }, i) => {
    const pr = graphPr(data, i);
    if (!pr) return;
    const status = prStatusOf(pr);
    statusCache.set(key, { at: now, status });
    out[url] = status;
  });
  // The same PR linked two ways (".../pull/12" and ".../pull/12/files").
  for (const u of urls.slice(0, 500)) {
    const ref = out[u] ? undefined : parsePrUrl(u);
    const hit = ref && statusCache.get(`${repoArg(ref).toLowerCase()}#${ref.number}`);
    if (hit) out[u] = hit.status;
  }
  return out;
}

// ---- Project Pull Requests (`github.repoPrs`) ----

export type RepoPr = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  state: PrState;
  head: string;
  base: string;
  additions: number;
  deletions: number;
  review: '' | 'approved' | 'changes' | 'required';
  ci: PrCi;
  updatedAt: string;
};

const REPO_PRS_TTL_MS = 45_000;
const REPO_PRS_MAX_REPOS = 10;
const repoPrsCache = new Map<string, { at: number; prs: RepoPr[] }>();

/** Parses a GitHub owner/repo from an origin remote URL (https, ssh, git@). */
export function parseGithubRepoUrl(remote: string): { owner: string; repo: string } | undefined {
  const s = remote.trim();
  const m =
    /^(?:https?:\/\/(?:[^@\s/]+@)?(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?\/?$/i.exec(
      s,
    );
  if (!m || !NAME.test(m[1]) || !NAME.test(m[2])) return undefined;
  return { owner: m[1], repo: m[2] };
}

/** Resolves a local folder's origin remote to its GitHub owner/repo safely. */
function repoFromFolder(folder: string): { owner: string; repo: string } | undefined {
  const r = untrustedGitRunSync(folder, ['remote', 'get-url', 'origin']);
  if (!r.ok || !r.stdout.trim()) return undefined;
  return parseGithubRepoUrl(r.stdout.trim());
}

function rollupCi(rollup: unknown): PrCi {
  if (!Array.isArray(rollup) || !rollup.length) return '';
  const list = checks(rollup);
  if (list.some((c) => c.state === 'failed')) return 'failed';
  if (list.some((c) => c.state === 'running' || c.state === 'pending')) return 'pending';
  if (list.some((c) => c.state === 'passed')) return 'passed';
  return '';
}

const REVIEW_MAP: Record<string, RepoPr['review']> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes',
  REVIEW_REQUIRED: 'required',
};

/** Lists open (or all) PRs across the GitHub repos resolved from `folders`. */
export async function listRepoPrs(
  folders: string[],
  opts: { state?: 'open' | 'all'; force?: boolean; resolveRepo?: (folder: string) => { owner: string; repo: string } | undefined } = {},
  gh: Gh = realGh,
  now = Date.now(),
): Promise<{ prs: RepoPr[]; repos: string[]; error?: string }> {
  const state: 'open' | 'all' = opts.state === 'all' ? 'all' : 'open';
  const resolve = opts.resolveRepo ?? repoFromFolder;
  const uniqueRepos = new Map<string, { owner: string; repo: string }>();
  for (const f of folders) {
    if (typeof f !== 'string' || !f.trim()) continue;
    const found = resolve(f);
    if (!found) continue;
    const key = repoArg(found).toLowerCase();
    if (!uniqueRepos.has(key) && uniqueRepos.size < REPO_PRS_MAX_REPOS) uniqueRepos.set(key, found);
  }
  const repos = [...uniqueRepos.values()].map(repoArg);
  if (!uniqueRepos.size) return { prs: [], repos };

  const allPrs: RepoPr[] = [];
  let firstError: string | undefined;
  await Promise.all(
    [...uniqueRepos.entries()].map(async ([key, repo]) => {
      const cacheKey = `${key}:${state}`;
      const hit = !opts.force ? repoPrsCache.get(cacheKey) : undefined;
      if (hit && now - hit.at < REPO_PRS_TTL_MS) {
        allPrs.push(...hit.prs);
        return;
      }
      const r = await run(gh, [
        'pr',
        'list',
        '-R',
        repoArg(repo),
        '--state',
        state,
        '--limit',
        '30',
        '--json',
        'number,title,url,state,isDraft,headRefName,baseRefName,author,additions,deletions,reviewDecision,statusCheckRollup,updatedAt',
      ]);
      if (!r.ok) {
        firstError ??= failed(r.stderr);
        return;
      }
      try {
        const raw = JSON.parse(r.stdout) as Record<string, unknown>[];
        const parsed: RepoPr[] = [];
        for (const item of Array.isArray(raw) ? raw : []) {
          const num = Number(item.number);
          if (!Number.isSafeInteger(num) || num <= 0) continue;
          const url = typeof item.url === 'string' && parsePrUrl(item.url) ? item.url : `https://github.com/${repoArg(repo)}/pull/${num}`;
          parsed.push({
            url,
            owner: repo.owner,
            repo: repo.repo,
            number: num,
            title: String(item.title ?? ''),
            author: String((item.author as { login?: unknown } | null)?.login ?? 'ghost'),
            state: prState(item as { state?: string; isDraft?: boolean }),
            head: String(item.headRefName ?? ''),
            base: String(item.baseRefName ?? ''),
            additions: Number(item.additions) || 0,
            deletions: Number(item.deletions) || 0,
            review: REVIEW_MAP[String(item.reviewDecision ?? '')] ?? '',
            ci: rollupCi(item.statusCheckRollup),
            updatedAt: String(item.updatedAt ?? ''),
          });
        }
        repoPrsCache.set(cacheKey, { at: now, prs: parsed });
        allPrs.push(...parsed);
      } catch {
        firstError ??= 'Could not parse gh pr list output';
      }
    }),
  );
  allPrs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number);
  return { prs: allPrs, repos, ...(firstError && !allPrs.length ? { error: firstError } : {}) };
}

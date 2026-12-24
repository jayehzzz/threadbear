// The comments left on a pull request's lines of code (GitHub's review
// threads), for the PR view's Activity: `gh pr view` gives none of them. Each
// thread is one entry where its first comment is in time, with the last lines
// of the diff it's about and the replies under it. Mike asked for them on 23
// Dec 2026: feedback left on a line was easy to miss. Read apart from the rest,
// so a failure here doesn't take the PR with it.
import type { PrActivity, PrReaction, PrRef } from './github-pr.ts';
import { parseHunks } from './adapters/codex/normalize.ts';
import type { Hunk } from './protocol.ts';
import type { Gh } from './land-gate.ts';

/** Where on the code a thread is, and how it stands. */
export type PrCode = {
  /** GitHub's node id for the thread, which a reply or Resolve names. */
  thread: string;
  path: string;
  /** Its last line, and its first when there's more than one. None on a comment about the whole file. */
  line?: number;
  startLine?: number;
  /** The code has changed since. */
  outdated?: boolean;
  resolved?: boolean;
  /** gh's account may reply, and may resolve it (or open it again). */
  canReply: boolean;
  canResolve: boolean;
  /** The lines it's about, or the few up to its line. */
  hunk?: Hunk;
  /** Replies past the first 100, which only GitHub shows. */
  more?: number;
};

/** GitHub's eight, by GraphQL's names for them. */
export const REACTIONS = new Set(['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES']);

export type GhReactions = { content?: string; viewerHasReacted?: boolean; reactors?: { totalCount?: number } }[] | null;

export function reactionsOf(groups: GhReactions | undefined): PrReaction[] {
  return (Array.isArray(groups) ? groups : [])
    .map((g) => ({ content: String(g?.content ?? ''), count: Number(g?.reactors?.totalCount) || 0, mine: g?.viewerHasReacted === true }))
    .filter((g) => g.count > 0 && REACTIONS.has(g.content));
}

const COMMENT = 'id url body state createdAt publishedAt viewerDidAuthor author{login avatarUrl(size:64) __typename} reactionGroups{content viewerHasReacted reactors{totalCount}}';
// The hunk of the first comment only: a long file's is over a hundred lines,
// and every reply repeats it.
const THREAD = `id path isResolved isOutdated line originalLine startLine originalStartLine diffSide viewerCanReply viewerCanResolve viewerCanUnresolve root:comments(first:1){nodes{diffHunk}} comments(first:100){totalCount nodes{${COMMENT}}}`;
// Fifty to a page: GitHub gives up (HTTP 502) on a hundred of a busy PR's.
const QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(last:50,before:$before){totalCount pageInfo{hasPreviousPage startCursor} nodes{${THREAD}}}}}}`;
const PAGES = 2;
/** The rest of the PR waits for these, so not for long. */
const LIMIT_MS = 12_000;

type GhComment = {
  id?: string;
  url?: string;
  body?: string;
  state?: string;
  createdAt?: string;
  publishedAt?: string | null;
  viewerDidAuthor?: boolean;
  author?: { login?: string; avatarUrl?: string; __typename?: string } | null;
  reactionGroups?: GhReactions;
} | null;
type GhThread = {
  id?: string;
  path?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  line?: number | null;
  originalLine?: number | null;
  startLine?: number | null;
  originalStartLine?: number | null;
  diffSide?: string;
  viewerCanReply?: boolean;
  viewerCanResolve?: boolean;
  viewerCanUnresolve?: boolean;
  root?: { nodes?: ({ diffHunk?: string } | null)[] };
  comments?: { totalCount?: number; nodes?: GhComment[] };
} | null;

const CONTEXT_LINES = 4;
const MAX_LINES = 14;

/** The end of a comment's hunk: the `lines` it's about on its side of the
 *  diff, or a few up to its one line. GitHub's hunk ends at the line
 *  commented on. */
export function trimHunk(diffHunk: string, lines = 1, side: 'LEFT' | 'RIGHT' = 'RIGHT'): Hunk | undefined {
  const hunk = parseHunks(diffHunk)[0];
  if (!hunk?.lines.length) return undefined;
  const otherSide = side === 'LEFT' ? '+' : '-';
  let from = hunk.lines.length;
  for (let left = lines; from > 0 && left > 0; from--) if (!hunk.lines[from - 1].startsWith(otherSide)) left--;
  from = Math.max(Math.min(from, hunk.lines.length - CONTEXT_LINES), hunk.lines.length - MAX_LINES, 0);
  const [cut, kept] = [hunk.lines.slice(0, from), hunk.lines.slice(from)];
  const count = (list: string[], other: string) => list.filter((l) => !l.startsWith(other)).length;
  return {
    oldStart: hunk.oldStart + count(cut, '+'),
    oldLines: count(kept, '+'),
    newStart: hunk.newStart + count(cut, '-'),
    newLines: count(kept, '-'),
    lines: kept,
  };
}

function commentEntry(c: NonNullable<GhComment>): PrActivity {
  const reactions = reactionsOf(c.reactionGroups);
  return {
    kind: 'line',
    author: String(c.author?.login ?? 'ghost'),
    body: String(c.body ?? ''),
    // One written into a review shows to everyone once that's submitted.
    at: String(c.publishedAt || c.createdAt || ''),
    bot: c.author?.__typename === 'Bot',
    ...(c.author?.avatarUrl?.startsWith('https://') ? { avatar: c.author.avatarUrl } : {}),
    ...(c.id ? { id: c.id } : {}),
    ...(c.url?.startsWith('https://github.com/') ? { url: c.url } : {}),
    ...(c.viewerDidAuthor === true ? { mine: true } : {}),
    ...(reactions.length ? { reactions } : {}),
  };
}

function threadEntry(t: GhThread): PrActivity | undefined {
  // A pending one is in a review its writer hasn't submitted: only they see it.
  const nodes = (Array.isArray(t?.comments?.nodes) ? t.comments.nodes : []).filter((c): c is NonNullable<GhComment> => Boolean(c) && c?.state !== 'PENDING');
  if (!t?.id || !t.path || !nodes.length) return undefined;
  const line = t.line ?? t.originalLine ?? undefined;
  const start = (t.line ? t.startLine : t.originalStartLine) ?? undefined;
  const startLine = line && start && start < line ? start : undefined;
  const hunk = line ? trimHunk(String(t.root?.nodes?.[0]?.diffHunk ?? ''), startLine ? line - startLine + 1 : 1, t.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT') : undefined;
  // The hunk's numbers are from when it was written. The line may have moved
  // since, as others were added above it.
  if (hunk && t.line && t.originalLine && t.diffSide !== 'LEFT') hunk.newStart += t.line - t.originalLine;
  const more = (Number(t.comments?.totalCount) || 0) - (t.comments?.nodes?.length ?? 0);
  const code: PrCode = {
    thread: t.id,
    path: t.path,
    ...(line ? { line } : {}),
    ...(startLine ? { startLine } : {}),
    ...(t.isOutdated ? { outdated: true } : {}),
    ...(t.isResolved ? { resolved: true } : {}),
    canReply: t.viewerCanReply === true,
    canResolve: (t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve) === true,
    ...(hunk ? { hunk } : {}),
    ...(more > 0 ? { more } : {}),
  };
  const [first, ...replies] = nodes.map(commentEntry);
  return { ...first, code, ...(replies.length ? { replies } : {}) };
}

export type LineComments = { entries: PrActivity[]; /** Why some or all are missing. */ error?: string; /** Older threads left out. */ cut?: number };

type Page = { totalCount?: number; pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null }; nodes?: GhThread[] };

/** The PR's threads on its code, the oldest first: the newest hundred. */
export async function fetchLineComments(ref: PrRef, run: (args: string[]) => ReturnType<Gh>, limitMs = LIMIT_MS): Promise<LineComments> {
  const ask = async (before?: string): Promise<{ page?: Page; error: string }> => {
    const out = await run(['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${ref.owner}`, '-f', `name=${ref.repo}`, '-F', `number=${ref.number}`, ...(before ? ['-f', `before=${before}`] : [])]);
    let page: Page | undefined;
    try {
      page = (JSON.parse(out.stdout) as { data?: { repository?: { pullRequest?: { reviewThreads?: Page } | null } | null } })?.data?.repository?.pullRequest?.reviewThreads;
    } catch {
      // Said below.
    }
    return { ...(Array.isArray(page?.nodes) ? { page } : {}), error: out.stderr?.trim().split('\n').at(-1) || 'GitHub gave no answer' };
  };
  // Asked again, one it gave up on is mostly answered.
  const read = async (before?: string) => {
    const first = await ask(before);
    return first.page || !/HTTP 5\d\d/.test(first.error) ? first : ask(before);
  };
  let threads: GhThread[] = [];
  let total = 0;
  const readAll = async (): Promise<string | undefined> => {
    let before: string | undefined;
    for (let n = 0; n < PAGES; n++) {
      const { page, error } = await read(before);
      if (!page?.nodes) return error;
      threads = [...page.nodes, ...threads];
      total = Math.max(total, Number(page.totalCount) || 0);
      if (!page.pageInfo?.hasPreviousPage || !page.pageInfo.startCursor) break;
      before = page.pageInfo.startCursor;
    }
    return undefined;
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((done) => {
    timer = setTimeout(() => done('GitHub is taking too long'), limitMs);
  });
  const error = await Promise.race([readAll(), late]);
  clearTimeout(timer);
  const cut = error ? 0 : total - threads.length;
  return { entries: threads.map(threadEntry).filter((e) => e !== undefined), ...(error ? { error } : {}), ...(cut > 0 ? { cut } : {}) };
}

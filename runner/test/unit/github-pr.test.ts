import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrUrl, parseGithubRepoUrl, listRepoPrs, fetchPr, fetchPrFiles, prAct, splitPatch, prStates, prStatus, forgetStates } from '../../src/github-pr.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canAttach } from '../../src/github-pr.ts';
import { fetchLineComments, trimHunk } from '../../src/pr-line-comments.ts';
import type { Gh } from '../../src/land-gate.ts';

const view = {
  number: 72,
  title: 'Fewer approvals in forks',
  url: 'https://github.com/acme/app/pull/72',
  state: 'OPEN',
  isDraft: false,
  author: { login: 'ian', name: 'Ian' },
  headRefName: 'approvals-fixes',
  baseRefName: 'main',
  additions: 33,
  deletions: 11,
  changedFiles: 2,
  body: 'Changes from a fork.',
  createdAt: '2026-11-17T07:00:00Z',
  mergedAt: null,
  closedAt: null,
  mergedBy: null,
  reviewDecision: '',
  mergeable: 'MERGEABLE',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'Quick check', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-17T07:15:00Z', completedAt: '2026-11-17T07:16:04Z', detailsUrl: 'https://x/1', workflowName: 'CI' },
    { __typename: 'CheckRun', name: 'Windows', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-11-17T07:15:00Z', completedAt: '2026-11-17T07:22:31Z', detailsUrl: 'https://x/2', workflowName: 'Desktop' },
    { __typename: 'CheckRun', name: 'Linux', status: 'IN_PROGRESS', conclusion: '', startedAt: '2026-11-17T07:15:00Z', completedAt: null, detailsUrl: 'https://x/3', workflowName: 'Desktop' },
    { __typename: 'StatusContext', context: 'vercel', state: 'SUCCESS', targetUrl: 'https://v' },
  ],
  comments: [{ author: { login: 'mike' }, body: 'Thanks!', createdAt: '2026-11-17T09:00:00Z' }],
  reviews: [{ author: { login: 'bot' }, state: 'APPROVED', body: '', submittedAt: '2026-11-17T08:00:00Z' }],
};
const repo = { viewerPermission: 'ADMIN', rebaseMergeAllowed: true, squashMergeAllowed: true, mergeCommitAllowed: false };
// The GraphQL read fetchPr makes for the repo's merge settings and who wrote
// each comment and review.
const authors = (comments: object[] = [], reviews: object[] = []) => ({ comments: { nodes: comments }, reviews: { nodes: reviews } });
const graph = (pullRequest: object | null = authors(), r: object = repo) => JSON.stringify({ data: { repository: { ...r, pullRequest } } });
const patch = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' keep',
  '-old',
  '+new',
  '+more',
  'diff --git a/img.png b/img.png',
  'Binary files a/img.png and b/img.png differ',
  'diff --git a/old name.md b/new name.md',
  'similarity index 90%',
  'rename from old name.md',
  'rename to new name.md',
  '',
].join('\n');

function fakeGh(calls: string[][], answers: Record<string, { ok: boolean; stdout: string; stderr?: string }>): Gh {
  return async (args) => {
    calls.push(args);
    const key = Object.keys(answers).find((k) => args.join(' ').startsWith(k));
    const a = key ? answers[key] : { ok: false, stdout: '', stderr: 'unexpected' };
    return { ok: a.ok, stdout: a.stdout, stderr: a.stderr ?? '' };
  };
}

test('parsePrUrl takes github PR links and nothing else', () => {
  assert.deepEqual(parsePrUrl('https://github.com/acme/app/pull/72'), { owner: 'acme', repo: 'app', number: 72 });
  assert.deepEqual(parsePrUrl('https://github.com/acme/app/pull/72/files#diff-1'), { owner: 'acme', repo: 'app', number: 72 });
  assert.deepEqual(parsePrUrl('https://www.github.com/a.b/c-d/pull/3?x=1'), { owner: 'a.b', repo: 'c-d', number: 3 });
  assert.equal(parsePrUrl('https://github.com/acme/app/issues/72'), undefined);
  assert.equal(parsePrUrl('https://evil.com/acme/app/pull/72'), undefined);
  assert.equal(parsePrUrl('https://github.com/-x/app/pull/1'), undefined, 'no names gh would read as a flag');
  assert.equal(parsePrUrl('http://github.com/acme/app/pull/0'), undefined);
});

test('splitPatch gives each file its hunks, binary and renamed ones too', () => {
  const files = splitPatch(patch);
  assert.equal(files.length, 3);
  assert.deepEqual(files[0], { path: 'src/a.ts', additions: 2, deletions: 1, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' keep', '-old', '+new', '+more'] }] });
  assert.equal(files[1].path, 'img.png');
  assert.equal(files[1].binary, true);
  assert.equal(files[2].path, 'new name.md');
  assert.equal(files[2].from, 'old name.md');
});

test('fetchPr reads the PR, its repo and its diff through gh -R, outside any repo', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, {
    'pr view': { ok: true, stdout: JSON.stringify(view) },
    'api graphql': { ok: true, stdout: graph() },
    'pr diff': { ok: true, stdout: patch },
  });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh);
  for (const c of calls.filter((x) => x[0] !== '--version')) assert.ok((c.includes('acme/app') && c.includes('-R')) || (c[1] === 'graphql' && c.includes('owner=acme') && c.includes('name=app') && c.includes('number=72')), c.join(' '));
  assert.equal(pr.state, 'open');
  assert.equal(pr.author, 'ian');
  assert.equal(pr.head, 'approvals-fixes');
  assert.equal(pr.mergeable, 'yes');
  assert.equal(pr.canMerge, true);
  assert.deepEqual(pr.mergeMethods, ['rebase', 'squash']);
  assert.deepEqual(
    pr.checks.map((c) => [c.name, c.state]),
    [['Windows', 'failed'], ['Linux', 'running'], ['Quick check', 'passed'], ['vercel', 'passed']],
    'failed first, then running, then passed',
  );
  assert.equal(pr.checks.find((c) => c.name === 'Quick check')?.seconds, 64);
  assert.deepEqual(pr.activity.map((a) => [a.kind, a.author]), [['review', 'bot'], ['comment', 'mike']], 'oldest first');
  assert.equal(pr.activity[0].review, 'approved');
  assert.equal(pr.files.length, 3);
});

test('fetchPr still answers when the diff or repo read fails', async () => {
  const gh = fakeGh([], { 'pr view': { ok: true, stdout: JSON.stringify({ ...view, state: 'MERGED', mergedBy: { login: 'mike' } }) } });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh);
  assert.equal(pr.state, 'merged');
  assert.equal(pr.mergedBy, 'mike');
  assert.equal(pr.canMerge, false);
  assert.deepEqual(pr.files, []);
  assert.equal(pr.filesError, 'unexpected');
});

test("fetchPr marks bots and gives avatars by login, with merge settings as gh repo view gave them", async () => {
  const many = {
    ...view,
    comments: [
      { author: { login: 'deploy-bot' }, body: 'Preview ready.', createdAt: '2026-11-17T07:30:00Z' },
      { author: { login: 'mike' }, body: 'Thanks!', createdAt: '2026-11-17T09:00:00Z' },
      // Made after the GraphQL read: in neither list it reads.
      { author: { login: 'newcomer' }, body: 'Late to this.', createdAt: '2026-11-17T09:30:00Z' },
    ],
    reviews: [{ author: { login: 'review-bot' }, state: 'COMMENTED', body: 'Looks fine.', submittedAt: '2026-11-17T08:00:00Z' }],
  };
  // In another order from gh pr view's, and one more: joined by login, not place.
  const pullRequest = authors(
    [
      { author: { login: 'mike', avatarUrl: 'https://avatars.githubusercontent.com/u/1?s=64&v=4', __typename: 'User' } },
      { author: { login: 'deploy-bot', avatarUrl: 'https://avatars.githubusercontent.com/in/2?s=64&v=4', __typename: 'Bot' } },
      { author: null },
    ],
    [{ author: { login: 'review-bot', avatarUrl: 'http://example.com/not-https.png', __typename: 'Bot' } }],
  );
  const calls: string[][] = [];
  const gh = fakeGh(calls, {
    'pr view': { ok: true, stdout: JSON.stringify(many) },
    'api graphql': { ok: true, stdout: graph(pullRequest, { viewerPermission: 'MAINTAIN', rebaseMergeAllowed: false, squashMergeAllowed: true, mergeCommitAllowed: true }) },
  });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh, { files: false });
  const graphql = calls.find((c) => c[1] === 'graphql')!;
  assert.ok(graphql.some((a) => a.startsWith('query=query($owner:String!,$name:String!,$number:Int!)')), 'names passed as variables');
  assert.ok(!graphql.find((a) => a.startsWith('query='))!.includes('acme'), 'not in the query text');
  assert.ok(graphql.includes('-F') && graphql.includes('number=72'), 'the number as a number');
  assert.equal(pr.canMerge, true);
  assert.deepEqual(pr.mergeMethods, ['squash', 'merge']);
  assert.deepEqual(
    pr.activity.map((a) => [a.author, a.bot, a.avatar]),
    [
      ['deploy-bot', true, 'https://avatars.githubusercontent.com/in/2?s=64&v=4'],
      ['review-bot', true, undefined],
      ['mike', false, 'https://avatars.githubusercontent.com/u/1?s=64&v=4'],
      ['newcomer', undefined, undefined],
    ],
  );
  assert.ok(!('bot' in pr.activity[3]) && !('avatar' in pr.activity[3]), 'a login it never saw has neither field');
});

test('fetchPr without its GraphQL read: no merge methods and no bot or avatar fields, as without gh repo view', async () => {
  for (const out of [{ ok: false, stdout: '', stderr: 'HTTP 502' }, { ok: true, stdout: 'not json' }, { ok: true, stdout: JSON.stringify({ data: { repository: null } }) }]) {
    const gh = fakeGh([], { 'pr view': { ok: true, stdout: JSON.stringify(view) }, 'api graphql': out });
    const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh, { files: false });
    assert.equal(pr.canMerge, false);
    assert.deepEqual(pr.mergeMethods, []);
    assert.equal(pr.activity.length, 2);
    for (const a of pr.activity) assert.ok(!('bot' in a) && !('avatar' in a));
  }
  // The PR part refused (gh exits non-zero) with the repo's part there: that's used.
  const partial = JSON.stringify({ data: { repository: { ...repo, pullRequest: null } }, errors: [{ message: 'Could not resolve to a PullRequest' }] });
  const gh = fakeGh([], { 'pr view': { ok: true, stdout: JSON.stringify(view) }, 'api graphql': { ok: false, stdout: partial } });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh, { files: false });
  assert.deepEqual(pr.mergeMethods, ['rebase', 'squash']);
  assert.equal(pr.canMerge, true);
  for (const a of pr.activity) assert.ok(!('bot' in a));
});

test('without its files, fetchPr skips the diff and says they come later', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, {
    'pr view': { ok: true, stdout: JSON.stringify(view) },
    'api graphql': { ok: true, stdout: graph() },
  });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh, { files: false });
  assert.ok(!calls.some((c) => c[1] === 'diff'), 'no gh pr diff');
  assert.deepEqual(pr.files, []);
  assert.equal(pr.filesLater, true);
  assert.equal(pr.filesError, undefined);
});

test('fetchPrFiles reads only the diff, through gh -R', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, { 'pr diff': { ok: true, stdout: patch } });
  const got = await fetchPrFiles({ owner: 'acme', repo: 'app', number: 72 }, gh);
  assert.deepEqual(calls, [['pr', 'diff', '72', '-R', 'acme/app']]);
  assert.deepEqual(got.files.map((f) => f.path), ['src/a.ts', 'img.png', 'new name.md']);
  const failed = await fetchPrFiles({ owner: 'acme', repo: 'app', number: 72 }, fakeGh([], {}));
  assert.deepEqual(failed, { files: [], filesError: 'unexpected' });
});

test("fetchPr's error says what gh said", async () => {
  const gh = fakeGh([], { 'pr view': { ok: false, stdout: '', stderr: 'GraphQL: Could not resolve to a PullRequest' } });
  await assert.rejects(fetchPr({ owner: 'acme', repo: 'app', number: 9 }, gh), /Could not resolve/);
});

test('a draft is its own state', async () => {
  const gh = fakeGh([], { 'pr view': { ok: true, stdout: JSON.stringify({ ...view, isDraft: true }) } });
  assert.equal((await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh)).state, 'draft');
});

test('prAct runs the matching gh command, body through a flag, never a shell', async () => {
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  const calls: string[][] = [];
  const gh = fakeGh(calls, { 'pr ': { ok: true, stdout: '' } });
  await prAct(ref, { action: 'merge', method: 'rebase' }, gh);
  await prAct(ref, { action: 'merge', method: 'squash' }, gh);
  await prAct(ref, { action: 'close' }, gh);
  await prAct(ref, { action: 'reopen' }, gh);
  await prAct(ref, { action: 'comment', body: '--admin; rm -rf /' }, gh);
  await prAct(ref, { action: 'approve' }, gh);
  await prAct(ref, { action: 'requestChanges', body: 'Please rebase' }, gh);
  await prAct(ref, { action: 'ready' }, gh);
  assert.deepEqual(calls, [
    ['pr', 'merge', '72', '-R', 'acme/app', '--rebase'],
    ['pr', 'merge', '72', '-R', 'acme/app', '--squash'],
    ['pr', 'close', '72', '-R', 'acme/app'],
    ['pr', 'reopen', '72', '-R', 'acme/app'],
    ['pr', 'comment', '72', '-R', 'acme/app', '--body=--admin; rm -rf /'],
    ['pr', 'review', '72', '-R', 'acme/app', '--approve'],
    ['pr', 'review', '72', '-R', 'acme/app', '--request-changes', '--body=Please rebase'],
    ['pr', 'ready', '72', '-R', 'acme/app'],
  ]);
});

test('prAct refuses what it should and passes on gh errors', async () => {
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  const ok = fakeGh([], { 'pr ': { ok: true, stdout: '' } });
  await assert.rejects(prAct(ref, { action: 'comment', body: '  ' }, ok), /comment is empty/);
  await assert.rejects(prAct(ref, { action: 'requestChanges' }, ok), /say what to change/);
  await assert.rejects(prAct(ref, { action: 'merge', method: 'octopus' as any }, ok), /method/);
  await assert.rejects(prAct(ref, { action: 'delete' as any }, ok), /action/);
  const no = fakeGh([], { 'pr ': { ok: false, stdout: '', stderr: 'Pull request is not mergeable' } });
  await assert.rejects(prAct(ref, { action: 'merge', method: 'rebase' }, no), /not mergeable/);
});

test('prStates asks once per repo and keeps the answer a while', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, {
    'pr list -R acme/app': { ok: true, stdout: JSON.stringify([{ number: 72, state: 'OPEN', isDraft: false, title: 'Fix invoice totals' }, { number: 44, state: 'MERGED', isDraft: false }]) },
    'pr list -R acme/other': { ok: true, stdout: JSON.stringify([{ number: 3, state: 'OPEN', isDraft: true }]) },
  });
  const urls = ['https://github.com/acme/app/pull/72', 'https://github.com/acme/app/pull/44', 'https://github.com/acme/other/pull/3', 'https://github.com/acme/app/pull/999', 'https://example.com/x'];
  const { states, titles } = await prStates(urls, gh, 1000);
  assert.deepEqual(states, {
    'https://github.com/acme/app/pull/72': 'open',
    'https://github.com/acme/app/pull/44': 'merged',
    'https://github.com/acme/other/pull/3': 'draft',
  });
  assert.deepEqual(titles, { 'https://github.com/acme/app/pull/72': 'Fix invoice totals' }, 'one with no title is left out');
  assert.equal(calls.length, 2);
  await prStates(urls.slice(0, 2), gh, 1000);
  assert.equal(calls.length, 2, 'cached');
});

test('prStatus asks for every PR in one GraphQL call and keeps the answers 30 seconds', async () => {
  const calls: string[][] = [];
  const data = {
    p0: { pullRequest: { title: 'Fix invoice totals', state: 'OPEN', isDraft: false, mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2026-11-20T08:00:00Z', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }, reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }] } } },
    p1: { pullRequest: { title: 'Retry webhooks', state: 'MERGED', isDraft: false, mergeable: 'UNKNOWN', reviewDecision: 'APPROVED', updatedAt: '2026-11-19T08:00:00Z', commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, reviewThreads: { nodes: [] } } },
    p2: null,
  };
  // A repo it can't see: GraphQL answers the rest and gh exits non-zero.
  const gh = fakeGh(calls, { 'api graphql': { ok: false, stdout: JSON.stringify({ data, errors: [{ message: 'Could not resolve' }] }) } });
  const urls = ['https://github.com/acme/api/pull/4940', 'https://github.com/acme/emmi/pull/96', 'https://github.com/secret/x/pull/1', 'https://github.com/acme/api/pull/4940/files', 'https://example.com/x'];
  const out = await prStatus(urls, gh, 1000);
  assert.equal(calls.length, 1);
  const query = calls[0].at(-1)!;
  assert.match(query, /^query=\{p0:repository\(owner:"acme",name:"api"\)\{pullRequest\(number:4940\)/);
  assert.match(query, /p2:repository\(owner:"secret",name:"x"\)/);
  assert.doesNotMatch(query, /p3:/, 'the same PR linked twice is asked once');
  assert.deepEqual(out['https://github.com/acme/api/pull/4940'], { title: 'Fix invoice totals', state: 'open', ci: 'failed', review: 'changes', mergeable: 'conflicts', unresolved: 2, updatedAt: '2026-11-20T08:00:00Z' });
  assert.equal(out['https://github.com/acme/api/pull/4940/files']?.title, 'Fix invoice totals');
  assert.deepEqual(out['https://github.com/acme/emmi/pull/96'], { title: 'Retry webhooks', state: 'merged', ci: '', review: 'approved', mergeable: 'unknown', unresolved: 0, updatedAt: '2026-11-19T08:00:00Z' });
  assert.equal(out['https://github.com/secret/x/pull/1'], undefined);
  assert.equal(Object.keys(out).length, 3);

  await prStatus(urls.slice(0, 2), gh, 20_000);
  assert.equal(calls.length, 1, 'cached');
  forgetStates({ owner: 'acme', repo: 'api', number: 4940 });
  await prStatus(urls.slice(0, 2), gh, 20_000);
  assert.equal(calls.length, 2, 'a merge or close forgets it');
  assert.match(calls[1].at(-1)!, /^query=\{p0:repository\(owner:"acme",name:"api"\)[^]*\}\}\}$/);
  assert.doesNotMatch(calls[1].at(-1)!, /p1:/, 'the other is still fresh');
});

test('prStatus fails when gh answers nothing', async () => {
  const gh = fakeGh([], { 'api graphql': { ok: false, stdout: '', stderr: 'gh: To get started, run: gh auth login' } });
  await assert.rejects(prStatus(['https://github.com/acme/new/pull/1'], gh, 1000), /gh auth login/);
});

test('without gh installed, a read says to install it rather than spawn ENOENT', async () => {
  const gh = fakeGh([], { 'pr view': { ok: false, stdout: '', stderr: 'spawn gh ENOENT' } });
  await assert.rejects(fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh), /needs the gh command line tool/);
});

test('parseGithubRepoUrl reads https, ssh and git@ GitHub remotes and rejects bad names', () => {
  assert.deepEqual(parseGithubRepoUrl('https://github.com/mikecann/threadbear.git'), { owner: 'mikecann', repo: 'threadbear' });
  assert.deepEqual(parseGithubRepoUrl('git@github.com:mikecann/threadbear.git'), { owner: 'mikecann', repo: 'threadbear' });
  assert.deepEqual(parseGithubRepoUrl('ssh://git@github.com/acme/web-app'), { owner: 'acme', repo: 'web-app' });
  assert.equal(parseGithubRepoUrl('https://gitlab.com/acme/app.git'), undefined);
  assert.equal(parseGithubRepoUrl('https://github.com/-bad/app'), undefined);
});

test('listRepoPrs deduplicates folders, caches per repo/state, and clears on forgetStates', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, {
    'pr list -R acme/repo-list': {
      ok: true,
      stdout: JSON.stringify([
        {
          number: 18,
          title: 'Add Watch Tower',
          url: 'https://github.com/acme/repo-list/pull/18',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/wt',
          baseRefName: 'main',
          author: { login: 'mike' },
          additions: 120,
          deletions: 14,
          reviewDecision: 'APPROVED',
          statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
          updatedAt: '2026-12-08T04:00:00Z',
        },
      ]),
    },
  });
  const resolveRepo = (f: string) => (f.includes('a') ? { owner: 'acme', repo: 'repo-list' } : undefined);
  const first = await listRepoPrs(['/tmp/a1', '/tmp/a2', '/tmp/none'], { state: 'open', resolveRepo }, gh, 1000);
  assert.equal(calls.length, 1);
  assert.deepEqual(first.repos, ['acme/repo-list']);
  assert.equal(first.prs.length, 1);
  assert.equal(first.prs[0]?.ci, 'passed');
  assert.equal(first.prs[0]?.review, 'approved');
  // Cached within 45s
  await listRepoPrs(['/tmp/a1'], { state: 'open', resolveRepo }, gh, 10_000);
  assert.equal(calls.length, 1);
  // forgetStates invalidates
  forgetStates({ owner: 'acme', repo: 'repo-list', number: 18 });
  await listRepoPrs(['/tmp/a1'], { state: 'open', resolveRepo }, gh, 10_000);
  assert.equal(calls.length, 2);
});

test("fetchPr gives each entry its id, link and reactions by node id, and says when it's mine", async () => {
  const v = { ...view, comments: [{ id: 'IC_abcd1', author: { login: 'mike' }, body: 'Thanks!', createdAt: '2026-11-17T09:00:00Z' }], reviews: [] };
  const node = { id: 'IC_abcd1', url: 'https://github.com/acme/app/pull/72#issuecomment-1', viewerDidAuthor: true, author: { login: 'mike', __typename: 'User' }, reactionGroups: [{ content: 'HEART', viewerHasReacted: true, reactors: { totalCount: 2 } }, { content: 'EYES', viewerHasReacted: false, reactors: { totalCount: 0 } }] };
  const gh = fakeGh([], { 'pr view': { ok: true, stdout: JSON.stringify(v) }, 'api graphql': { ok: true, stdout: graph(authors([node])) }, 'pr diff': { ok: true, stdout: '' }, '--version': { ok: true, stdout: 'gh version 2.108.0 (2026-12-16)' } });
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh);
  assert.deepEqual(pr.activity[0], { kind: 'comment', author: 'mike', body: 'Thanks!', at: '2026-11-17T09:00:00Z', id: 'IC_abcd1', bot: false, url: 'https://github.com/acme/app/pull/72#issuecomment-1', mine: true, reactions: [{ content: 'HEART', count: 2, mine: true }] });
  assert.equal(pr.attach, true);
});

test('canAttach: gh 2.99 and later, unknown when the version is unreadable', () => {
  assert.equal(canAttach('gh version 2.96.0 (2026-07-02)'), false);
  assert.equal(canAttach('gh version 2.99.0 (2026-09-01)'), true);
  assert.equal(canAttach('gh version 3.0.1 (2027-01-01)'), true);
  assert.equal(canAttach(''), undefined);
});

test('prAct edits and reacts by node id, with the words as variables', async () => {
  const calls: string[][] = [];
  const gh = fakeGh(calls, { 'api graphql': { ok: true, stdout: '{}' } });
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  await prAct(ref, { action: 'edit', id: 'IC_abcd1', body: '"}) evil' }, gh);
  await prAct(ref, { action: 'edit', id: 'PRR_abcd1', body: 'Better' }, gh);
  await prAct(ref, { action: 'react', id: 'IC_abcd1', content: 'ROCKET', on: true }, gh);
  await prAct(ref, { action: 'react', id: 'IC_abcd1', content: 'ROCKET', on: false }, gh);
  assert.match(calls[0][3], /updateIssueComment\(input:\{id:\$id,body:\$body\}/);
  assert.ok(!calls[0][3].includes('evil') && calls[0].includes('body="}) evil'));
  assert.match(calls[1][3], /updatePullRequestReview\(input:\{pullRequestReviewId:\$id/);
  assert.match(calls[2][3], /addReaction/);
  assert.match(calls[3][3], /removeReaction/);
  await assert.rejects(prAct(ref, { action: 'edit', id: 'U_kg1234', body: 'x' }, gh), /can't be edited/);
  await assert.rejects(prAct(ref, { action: 'react', id: 'IC_abcd1', content: 'NOPE', on: true }, gh), /can't be reacted/);
  assert.equal(calls.length, 4);
});

test('prAct attaches only pictures from the inbox, under plain names, and clears up after', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-act-'));
  const inbox = path.join(home, 'inbox');
  fs.mkdirSync(inbox);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const inside = path.join(inbox, 'a#b.png');
  const outside = path.join(home, 'secret.png');
  fs.writeFileSync(inside, png);
  fs.writeFileSync(outside, png);
  fs.writeFileSync(path.join(inbox, 'notes.png'), 'not a picture');
  fs.symlinkSync(outside, path.join(inbox, 'link.png'));
  const calls: string[][] = [];
  let seen: string | undefined;
  const gh: Gh = async (args) => {
    calls.push(args);
    if (args[0] === '--version') return { ok: true, stdout: 'gh version 2.108.0', stderr: '' };
    seen = args.find((a) => a.startsWith('--attach='))?.slice('--attach='.length).split('#')[0];
    assert.ok(seen && fs.existsSync(seen));
    return { ok: true, stdout: '', stderr: '' };
  };
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  await prAct(ref, { action: 'comment', images: [inside] }, gh, inbox);
  assert.ok(!calls[1].some((a) => a.startsWith('--body')));
  assert.match(calls[1].at(-1) ?? '', /picture-1\.png#Picture 1$/);
  assert.ok(seen && !fs.existsSync(path.dirname(seen)), 'the copies are gone');
  for (const bad of [outside, path.join(inbox, 'notes.png'), path.join(inbox, 'link.png'), path.join(inbox, '..', 'secret.png')])
    await assert.rejects(prAct(ref, { action: 'comment', body: 'x', images: [bad] }, gh, inbox), /not a picture/);
  await assert.rejects(prAct(ref, { action: 'comment', body: 'x', images: [inside] }, gh), /can't be sent from here/);
  const old: Gh = async () => ({ ok: true, stdout: 'gh version 2.96.0', stderr: '' });
  await assert.rejects(prAct(ref, { action: 'comment', body: 'x', images: [inside] }, old, inbox), /2\.99\.0/);
  fs.rmSync(home, { recursive: true });
});

// ---- Comments on lines of code (pr-line-comments.ts)

const lineComment = (id: string, over: object = {}) => ({ id, url: `https://github.com/acme/app/pull/72#discussion_${id}`, body: 'Why?', state: 'SUBMITTED', createdAt: '2026-11-17T07:00:00Z', publishedAt: '2026-11-17T08:30:00Z', viewerDidAuthor: false, author: { login: 'sam', __typename: 'User' }, reactionGroups: [], ...over });
const lineThread = (id: string, comments: object[], over: object = {}) => ({
  id, path: 'src/a.ts', isResolved: false, isOutdated: false, line: 4, originalLine: 4, startLine: null, originalStartLine: null, diffSide: 'RIGHT', viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: false,
  root: { nodes: [{ diffHunk: '@@ -1,3 +1,4 @@ fn\n one\n-two\n+2\n three\n+four' }] }, comments: { totalCount: comments.length, nodes: comments }, ...over,
});
// Both GraphQL reads start the same way, so each answer is picked by its query.
const ghWithLines = (lines: { ok: boolean; stdout: string; stderr?: string }): Gh => async (args) => {
  const query = args.find((a) => a.startsWith('query=')) ?? '';
  if (query.includes('reviewThreads')) return { stderr: '', ...lines };
  if (query) return { ok: true, stdout: graph(), stderr: '' };
  return { ok: true, stdout: args[1] === 'view' ? JSON.stringify(view) : '', stderr: '' };
};
const readLines = async (nodes: object[], totalCount = nodes.length) =>
  fetchPr({ owner: 'acme', repo: 'app', number: 72 }, ghWithLines({ ok: true, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount, nodes } } } } }) }), { files: false });

test('a comment on a line of code sits in time order, with its lines, its replies and when it was published', async () => {
  const pr = await readLines([lineThread('PRRT_aaaa', [lineComment('PRRC_1'), lineComment('PRRC_2', { author: { login: 'mike', __typename: 'User' }, viewerDidAuthor: true, body: 'Because.' })])]);
  assert.deepEqual(pr.activity.map((a) => [a.kind, a.author]), [['review', 'bot'], ['line', 'sam'], ['comment', 'mike']]);
  const [, on] = pr.activity;
  assert.equal(on.at, '2026-11-17T08:30:00Z', 'when it was submitted, not when it was begun');
  assert.deepEqual(on.code, { thread: 'PRRT_aaaa', path: 'src/a.ts', line: 4, canReply: true, canResolve: true, hunk: { oldStart: 2, oldLines: 2, newStart: 2, newLines: 3, lines: ['-two', '+2', ' three', '+four'] } });
  assert.deepEqual(on.replies?.map((r) => [r.author, r.body, r.mine]), [['mike', 'Because.', true]]);
  assert.equal(pr.linesError, undefined);
});

test("an unsubmitted comment is left out, and a thread with nothing else in it", async () => {
  const pending = (id: string) => lineComment(id, { state: 'PENDING', publishedAt: null });
  const pr = await readLines([lineThread('PRRT_aaaa', [pending('PRRC_1')]), lineThread('PRRT_bbbb', [lineComment('PRRC_2'), pending('PRRC_3')])]);
  const lines = pr.activity.filter((a) => a.kind === 'line');
  assert.deepEqual(lines.map((a) => [a.id, a.replies]), [['PRRC_2', undefined]]);
});

test('an outdated thread keeps the line it was on, a file one has none, and resolved ones go first of a review', async () => {
  const pr = await readLines(
    [
      lineThread('PRRT_open', [lineComment('PRRC_1')], { isOutdated: true, line: null, originalLine: 9, originalStartLine: 7 }),
      lineThread('PRRT_file', [lineComment('PRRC_2')], { line: null, originalLine: null, isResolved: true, viewerCanResolve: false, viewerCanUnresolve: true }),
    ],
    104,
  );
  const [file, open] = pr.activity.filter((a) => a.kind === 'line').map((a) => a.code!);
  assert.deepEqual([file.thread, file.line, file.hunk, file.resolved, file.canResolve], ['PRRT_file', undefined, undefined, true, true]);
  assert.deepEqual([open.line, open.startLine, open.outdated], [9, 7, true]);
  assert.equal(pr.linesCut, 102);
});

test("when the comments on code can't be read, the rest of the PR still shows and says so", async () => {
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, ghWithLines({ ok: false, stdout: '', stderr: 'gh: HTTP 502' }), { files: false });
  assert.equal(pr.activity.length, 2);
  assert.equal(pr.linesError, 'gh: HTTP 502');
});

test('a busy PR is read a page at a time, asking again when GitHub gives up', async () => {
  const asked: string[] = [];
  const gh: Gh = async (args, dir) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (!query.includes('reviewThreads')) return ghWithLines({ ok: true, stdout: '' })(args, dir);
    const before = args.find((a) => a.startsWith('before=')) ?? 'newest';
    asked.push(before);
    if (asked.length === 1) return { ok: false, stdout: '', stderr: 'gh: HTTP 502' };
    const [id, pageInfo] = before === 'newest' ? ['PRRC_2', { hasPreviousPage: true, startCursor: 'abc' }] : ['PRRC_1', { hasPreviousPage: true, startCursor: 'def' }];
    return { ok: true, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 5, pageInfo, nodes: [lineThread(`T_${id}`, [lineComment(id)])] } } } } }) };
  };
  const pr = await fetchPr({ owner: 'acme', repo: 'app', number: 72 }, gh, { files: false });
  assert.deepEqual(asked, ['newest', 'newest', 'before=abc']);
  assert.deepEqual(pr.activity.filter((a) => a.kind === 'line').map((a) => a.id), ['PRRC_1', 'PRRC_2']);
  assert.deepEqual([pr.linesError, pr.linesCut], [undefined, 3]);
});

test('comments on code that come late, or only some of them, never hold up or empty the rest', async () => {
  const page = { totalCount: 80, pageInfo: { hasPreviousPage: true, startCursor: 'abc' }, nodes: [lineThread('T_new', [lineComment('PRRC_2')])] };
  const ok = { ok: true, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: page } } } }) };
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  const failed = await fetchLineComments(ref, async (args) => (args.some((a) => a.startsWith('before=')) ? { ok: false, stdout: '', stderr: 'gh: HTTP 502' } : ok));
  assert.deepEqual([failed.entries.map((e) => e.id), failed.error, failed.cut], [['PRRC_2'], 'gh: HTTP 502', undefined]);
  const late = await fetchLineComments(ref, (args) => (args.some((a) => a.startsWith('before=')) ? new Promise(() => {}) : Promise.resolve(ok)), 20);
  assert.deepEqual([late.entries.map((e) => e.id), late.error], [['PRRC_2'], 'GitHub is taking too long']);
});

test("a line that has moved since is numbered where it is now, as the heading has it", async () => {
  const pr = await readLines([lineThread('PRRT_aaaa', [lineComment('PRRC_1')], { line: 14, originalLine: 4 })]);
  const code = pr.activity.find((a) => a.kind === 'line')?.code;
  assert.equal(code?.line, 14);
  assert.equal(code.hunk!.newStart + code.hunk!.newLines - 1, 14);
});

test('trimHunk keeps the lines a comment is about, on its side of the diff', () => {
  const long = `@@ -10,30 +10,40 @@\n${Array.from({ length: 30 }, (_, i) => ` line ${i}`).join('\n')}`;
  assert.deepEqual(trimHunk(long)?.lines, [' line 26', ' line 27', ' line 28', ' line 29']);
  assert.equal(trimHunk(long)?.newStart, 36);
  assert.equal(trimHunk(long, 6)?.lines.length, 6);
  assert.equal(trimHunk(long, 25)?.lines.length, 14, 'never a screenful');
  const mixed = '@@ -1,5 +1,3 @@\n+a\n-1\n-2\n-3\n-4\n+b\n+c';
  assert.equal(trimHunk(mixed, 3)?.lines[0], '+a', 'three new lines, over the four that went');
  assert.equal(trimHunk(''), undefined);
});

test('prAct replies on a line, resolves it and edits it, and says when the reply waits in a review', async () => {
  const calls: string[][] = [];
  const ref = { owner: 'acme', repo: 'app', number: 72 };
  const answer = (state: string) => fakeGh(calls, { 'api graphql': { ok: true, stdout: JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { state } } } }) } });
  assert.deepEqual(await prAct(ref, { action: 'reply', thread: 'PRRT_abcd1', body: ' "}) hi ' }, answer('SUBMITTED')), {});
  assert.match(calls[0][3], /addPullRequestReviewThreadReply\(input:\{pullRequestReviewThreadId:\$id,body:\$body\}\)\{comment\{state\}\}/);
  assert.ok(calls[0].includes('id=PRRT_abcd1') && calls[0].includes('body="}) hi'));
  assert.deepEqual(await prAct(ref, { action: 'reply', thread: 'PRRT_abcd1', body: 'x' }, answer('PENDING')), { pending: true });
  await prAct(ref, { action: 'resolve', thread: 'PRRT_abcd1', on: true }, answer(''));
  await prAct(ref, { action: 'resolve', thread: 'PRRT_abcd1', on: false }, answer(''));
  await prAct(ref, { action: 'edit', id: 'PRRC_abcd1', body: 'Better' }, answer(''));
  assert.match(calls[2][3], /\{resolveReviewThread\(input:\{threadId:\$id\}/);
  assert.match(calls[3][3], /\{unresolveReviewThread\(/);
  assert.match(calls[4][3], /updatePullRequestReviewComment\(input:\{pullRequestReviewCommentId:\$id/);
  await assert.rejects(prAct(ref, { action: 'reply', thread: 'PRR_abcd1', body: 'x' }, answer('')), /can't be replied/);
  await assert.rejects(prAct(ref, { action: 'reply', thread: 'PRRT_abcd1', body: ' ' }, answer('')), /empty/);
  await assert.rejects(prAct(ref, { action: 'resolve', thread: 'nope', on: true }, answer('')), /can't be resolved/);
});

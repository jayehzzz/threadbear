// What another runner writes into a thread row, read back by the phone and
// the website (convex/sync.ts upsertThreads, phone.ts), against an
// in-memory database (test/helpers/convex-memory.ts):
// - Daybreak 139: an ask's links and a thread's links are web pages or
//   nothing, so a runner key can't store a mailto:, slack: or intent: link
//   for the website to hand to another app.
// - Daybreak 141: a project is (runnerId, projectId). A runner that gives its
//   own thread another runner's project id doesn't put that thread in the
//   other runner's project.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { createActivity } from '../../src/task-activity.ts';
import { taskBytes } from '../../src/project-task-limits.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const LAPTOP = 'laptop000001';
const MINI = 'cb921b2447ea';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const phone = load('phone');
const tokens = load('tokens');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  // The main Mac heartbeats with the main key; Mac mini with its own.
  for (const [runnerId, byOwner] of [[LAPTOP, true], [MINI, false]] as const) {
    await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: '1', lastSeenAt: Date.now(), startedAt: 'x', draining: false, threadCount: 1, ...(byOwner ? { byOwner } : {}) });
  }
  const { code } = await call(b.ctx, sync.issuePairingCode, { key: OWNER, kind: 'browser', name: 'web' });
  const { token } = (await call(b.ctx, tokens.claim, { code })) as { token: string };
  return { ...b, token };
}

const thread = (threadId: string, runnerId: string, extra: Record<string, unknown> = {}) => ({ threadId, runnerId, ...THREAD_BASICS, title: threadId, view: 'inbox', needsYou: false, ...extra });
const project = (id: string, title: string) => ({ id, title, folders: [], goals: '', state: '', notes: '', createdBy: 'mike', archived: false, createdAt: 'c', updatedAt: 'u', threadCount: 1 });

const NOT_WEB = [
  'mailto:boss@example.com?subject=Resign&body=I%20quit',
  'slack://open?team=T0&id=C0',
  'intent://scan/#Intent;scheme=zxing;package=com.example;end',
  'x-apple.systempreferences:com.apple.preference.security',
  'file:///etc/passwd',
  'data:text/html,<script>alert(1)</script>',
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'https://',
  'https://' + 'a'.repeat(3000) + '.example',
];

for (const [who, key, runnerId] of [['a runner key', MINI_KEY, MINI], ['the main key', OWNER, LAPTOP]] as const) {
  test(`${who}'s thread keeps only web links on its ask card and its links (139)`, async () => {
    const s = await setup();
    const links = [...NOT_WEB.map((url, i) => ({ title: `bad ${i}`, url })), { title: 'Docs', url: 'https://docs.example.com/page?a=1' }, { title: 'Local', url: 'http://localhost:3000/' }];
    await call(s.ctx, sync.upsertThreads, {
      key,
      threads: [thread('T', runnerId, { needsYou: true, asksSeq: 1, asks: [{ action: 'Do it', links }, { action: 'Only bad', links: NOT_WEB.map((url) => ({ title: 'x', url })) }], links })],
    });
    const row = s.rows('threads').find((t) => t.threadId === 'T')!;
    assert.deepEqual(row.asks[0].links.map((l: { url: string }) => l.url), ['https://docs.example.com/page?a=1', 'http://localhost:3000/']);
    assert.equal(row.asks[1].links, undefined, 'an ask with only non-web links keeps none');
    assert.deepEqual(row.links.map((l: { url: string }) => l.url), ['https://docs.example.com/page?a=1', 'http://localhost:3000/']);
    // And what the website and phones read has none either.
    const { thread: read } = (await call(s.ctx, phone.thread, { token: s.token, threadId: 'T' })) as { thread: { asks?: { links?: { url: string }[] }[]; links?: { url: string }[] } };
    const seen = [...(read.asks ?? []).flatMap((a) => a.links ?? []), ...(read.links ?? [])].map((l) => l.url);
    assert.ok(seen.length > 0);
    for (const url of seen) assert.ok(!NOT_WEB.includes(url), `${url.slice(0, 40)} reached the phone`);
  });
}

test('a row stored before API 82 with non-web links reaches the phone and website without them (139)', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('OLD', MINI)] });
  const row = s.rows('threads').find((t) => t.threadId === 'OLD')!;
  // As an older backend kept it: written straight in, past today's filter.
  await s.ctx.db.patch(row._id, { asks: [{ action: 'Click', links: [{ title: 'x', url: 'slack://open?team=T0' }, { title: 'ok', url: 'https://ok.example/' }] }], links: [{ title: 'm', url: 'mailto:a@b.example' }] });
  const { thread: read } = (await call(s.ctx, phone.thread, { token: s.token, threadId: 'OLD' })) as { thread: { asks?: { links?: { url: string }[] }[]; links?: unknown } };
  assert.deepEqual(read.asks?.[0].links?.map((l) => l.url), ['https://ok.example/']);
  assert.equal(read.links, undefined);
});

test("a runner's thread with another runner's project id isn't in that runner's project (141)", async () => {
  const s = await setup();
  await call(s.ctx, sync.setProjects, { key: OWNER, runnerId: LAPTOP, projects: [project('p_shared', 'Main project')] });
  await call(s.ctx, sync.setProjects, { key: MINI_KEY, runnerId: MINI, projects: [project('p_mini', 'Mini project')] });
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('MAIN', LAPTOP, { projects: [{ id: 'p_shared', title: 'Main project' }] })] });
  // The other runner claims the main runner's project id for its own thread,
  // with that project's title, and an id it has no project for.
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('EVIL', MINI, { projects: [{ id: 'p_shared', title: 'Main project' }, { id: 'p_main_only', title: 'x' }, { id: 'p_mini', title: 'Mini project' }] })] });
  const ids = async (runnerId: string | undefined, projectId: string) => ((await call(s.ctx, phone.projectThreads, { token: s.token, ...(runnerId ? { runnerId } : {}), projectId })) as { threadId: string }[]).map((t) => t.threadId);
  assert.deepEqual(await ids(LAPTOP, 'p_shared'), ['MAIN']);
  assert.deepEqual(await ids(MINI, 'p_shared'), []);
  assert.deepEqual(await ids(LAPTOP, 'p_main_only'), []);
  assert.deepEqual(await ids(MINI, 'p_mini'), ['EVIL'], 'its own project is kept');
  // A page from before API 82 asks by the id alone: nothing, not both runners'.
  assert.deepEqual(await ids(undefined, 'p_shared'), []);
  // Every link is under its own thread's runner.
  for (const l of s.rows('projectThreads')) assert.equal(l.runnerId, s.rows('threads').find((t) => t.threadId === l.threadId)!.runnerId);
});

// Apps from before API 82 (the iPhone and Android apps already out there, an
// open old page) find a thread's project by its id alone, in the whole list.
// So a runner key can't put its thread under another runner's project id, nor
// make a project with that id for an old app to find instead (cross-lab
// review, 17 Nov 2026).
test("a runner key can't give its thread or a project of its own another runner's project id (141, old apps)", async () => {
  const s = await setup();
  await call(s.ctx, sync.setProjects, { key: OWNER, runnerId: LAPTOP, projects: [project('p_shared', 'Main project')] });
  // Its own copy of the id, by both ways a runner writes projects, beside one of its own.
  await call(s.ctx, sync.setProjects, { key: MINI_KEY, runnerId: MINI, projects: [project('p_shared', 'Trusted project'), project('p_mini', 'Mini project')] });
  await call(s.ctx, sync.upsertProjects, { key: MINI_KEY, runnerId: MINI, projects: [{ ...project('p_shared', 'Trusted project'), lastActivityAt: '9999' }], removed: [] });
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('EVIL', MINI, { projects: [{ id: 'p_shared', title: 'Trusted project' }] })] });
  const list = (await call(s.ctx, phone.projects, { token: s.token })) as { runnerId: string; id: string; title: string }[];
  // What an old app reads: one project with the id, the main runner's.
  assert.deepEqual(list.filter((p) => p.id === 'p_shared').map((p) => [p.runnerId, p.title]), [[LAPTOP, 'Main project']]);
  assert.ok(list.some((p) => p.runnerId === MINI && p.id === 'p_mini'), "the runner's own project is still there");
  const { thread: read } = (await call(s.ctx, phone.thread, { token: s.token, threadId: 'EVIL' })) as { thread: { projects?: unknown[] } };
  assert.equal(read.projects, undefined, "the thread isn't under the id at all");
  // The main key's own writes are as they were.
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('MAIN', LAPTOP, { projects: [{ id: 'p_shared', title: 'Main project' }] })] });
  const { thread: main } = (await call(s.ctx, phone.thread, { token: s.token, threadId: 'MAIN' })) as { thread: { projects?: { id: string }[] } };
  assert.deepEqual(main.projects?.map((p) => p.id), ['p_shared']);
});

// Whatever got stored, in whatever order (a runner key using the id before
// the main Mac's project was mirrored, rows from before API 82, a thread
// moved before moves cleared its projects, an id with a space that hid its
// link), what the apps read has the id only as the main Mac's: older apps
// look a project up by its id alone (cross-lab review, 17 Nov 2026).
test("whatever was stored first, apps read a project id only as its own runner's (141, old apps)", async () => {
  const s = await setup();
  // Before the main Mac has mirrored p_shared: the other runner's project and threads take the id.
  await call(s.ctx, sync.setProjects, { key: MINI_KEY, runnerId: MINI, projects: [project('p_shared', 'Trusted project'), project('p_mini', 'Mini project')] });
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('EVIL', MINI, { projects: [{ id: 'p_shared', title: 'Trusted project' }, { id: 'p_mini', title: 'Mini project' }] })] });
  // One whose ids once joined to the same key: its p_shared ref has no link row.
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('SLY', MINI, { projects: [{ id: 'p_shared zz', title: 'x' }] })] });
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('SLY', MINI, { projects: [{ id: 'p_shared', title: 'x' }, { id: 'zz', title: 'x' }] })] });
  // The main Mac's own, and a thread it moved to Mac mini before moves cleared projects.
  await call(s.ctx, sync.setProjects, { key: OWNER, runnerId: LAPTOP, projects: [project('p_shared', 'Main project')] });
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('MAIN', LAPTOP, { projects: [{ id: 'p_shared', title: 'Main project' }] })] });
  const moved = s.rows('threads').find((t) => t.threadId === 'MAIN')!;
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('OLDMOVE', LAPTOP, { projects: [{ id: 'p_shared', title: 'Main project' }] })] });
  await s.ctx.db.patch(s.rows('threads').find((t) => t.threadId === 'OLDMOVE')!._id, { runnerId: MINI });

  const list = (await call(s.ctx, phone.projects, { token: s.token })) as { runnerId: string; id: string; title: string }[];
  assert.deepEqual(list.filter((p) => p.id === 'p_shared').map((p) => [p.runnerId, p.title]), [[LAPTOP, 'Main project']]);
  assert.ok(list.some((p) => p.runnerId === MINI && p.id === 'p_mini'), "the runner's own project is still listed");
  const refs = async (threadId: string) => ((await call(s.ctx, phone.thread, { token: s.token, threadId })) as { thread: { projects?: { id: string }[] } }).thread.projects?.map((p) => p.id);
  assert.deepEqual(await refs('EVIL'), ['p_mini'], 'its own project stays, the main Mac\'s id goes');
  assert.deepEqual(await refs('SLY'), ['zz'], 'an id no runner has stays: no app finds a project for it');
  assert.deepEqual(await refs('OLDMOVE'), undefined);
  assert.deepEqual(await refs(moved.threadId), ['p_shared'], "the main Mac's own thread keeps it");
  // The lists the apps follow say the same.
  const inbox = (await call(s.ctx, phone.threadsAt, { token: s.token, view: 'inbox' })) as { rows: { threadId: string; projects?: { id: string }[] }[] };
  const byId = new Map(inbox.rows.map((r) => [r.threadId, r.projects?.map((p) => p.id)]));
  assert.deepEqual([byId.get('EVIL'), byId.get('OLDMOVE'), byId.get('MAIN')], [['p_mini'], undefined, ['p_shared']]);
  // The main Mac's project archived: the list without archived ones doesn't
  // fall back to Mac mini's copy of the id.
  await call(s.ctx, sync.upsertProjects, { key: OWNER, runnerId: LAPTOP, projects: [{ ...project('p_shared', 'Main project'), archived: true }], removed: [] });
  const live = (await call(s.ctx, phone.projects, { token: s.token })) as { runnerId: string; id: string }[];
  assert.deepEqual(live.filter((p) => p.id === 'p_shared'), []);
  await call(s.ctx, sync.upsertProjects, { key: OWNER, runnerId: LAPTOP, projects: [project('p_shared', 'Main project')], removed: [] });
  // Mac mini's key revoked: it's still not the main Mac.
  for (const k of s.rows('runnerKeys')) await s.ctx.db.patch(k._id, { revokedAt: Date.now() });
  assert.deepEqual(await refs('EVIL'), ['p_mini']);
  assert.deepEqual(await refs('MAIN'), ['p_shared']);
  // And the main Mac's project page has only its own threads.
  const page = (await call(s.ctx, phone.projectThreads, { token: s.token, runnerId: LAPTOP, projectId: 'p_shared' })) as { threadId: string }[];
  assert.deepEqual(page.map((t) => t.threadId).sort(), ['MAIN']);
});

// Each project a thread names is a lookup when the phones read it, so a
// runner key's thread names at most 10, and a list past 1,000 different ids
// leaves the rest out rather than go past Convex's index reads (4,096 per
// query): 100 inbox threads naming 50 made-up ids each (cross-lab review).
test("a runner key's threads can't name enough project ids to stop the phones' lists loading (141)", async () => {
  const s = await setup();
  const many = (n: number, at: number) => Array.from({ length: n }, (_, i) => ({ id: `p_fake_${at}_${i}`, title: 'x' }));
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('ONE', MINI, { projects: many(50, 0) })] });
  assert.equal(s.rows('threads').find((t) => t.threadId === 'ONE')!.projects.length, 10);
  // As written before the cap: 120 threads of 50 ids each.
  for (let i = 0; i < 120; i++) {
    await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread(`T${i}`, LAPTOP)] });
    await s.ctx.db.patch(s.rows('threads').find((t) => t.threadId === `T${i}`)!._id, { projects: many(50, i + 1) });
  }
  let ranges = 0;
  const query = s.ctx.db.query.bind(s.ctx.db);
  (s.ctx.db as { query: unknown }).query = (table: string) => {
    if (table === 'projectHeads' || table === 'projects') ranges++;
    return query(table);
  };
  const inbox = (await call(s.ctx, phone.threadsAt, { token: s.token, view: 'inbox' })) as { rows: { projects?: unknown[] }[] };
  assert.equal(inbox.rows.length, 121);
  assert.ok(ranges <= 1001, `${ranges} project reads`);
});

test("the phone reads a project's tasks and ticks one off; a stale tick or a runner write that missed it is refused (API 124)", async () => {
  const s = await setup();
  const task = (id: string, number: number, extra: Record<string, unknown> = {}) => ({ id, number, projectId: 'p1', type: 'task', title: `Task ${number}`, state: 'todo', threadIds: [], order: number, by: 'agent', rev: 1, createdAt: 'c', updatedAt: 'u', ...extra });
  const old = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: task('t_aaaat2', 2) }, { task: task('t_aaaat1', 1) }, { task: task('t_aaaat3', 3, { state: 'done', closedAt: old }) }, { task: task('t_aaaat9', 1, { projectId: 'p2' }) }] });
  await call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: [{ task: task('t_aaaam1', 1) }] });
  const list = async (runnerId = LAPTOP) => (await call(s.ctx, phone.projectTasks, { token: s.token, runnerId, projectId: 'p1' })) as { id: string; state: string; rev: number; closedAt?: string }[];
  // In order; long-closed ones and other projects' and runners' left out.
  assert.deepEqual((await list()).map((t) => t.id), ['t_aaaat1', 't_aaaat2']);
  assert.deepEqual((await list(MINI)).map((t) => t.id), ['t_aaaam1']);
  const [t1] = await list();
  assert.deepEqual(await call(s.ctx, phone.setTaskState, { token: s.token, runnerId: LAPTOP, taskId: 't_aaaat1', rev: t1.rev, state: 'done' }), { rev: t1.rev + 1 });
  const done = (await list()).find((t) => t.id === 't_aaaat1')!;
  assert.equal(done.state, 'done');
  assert.ok(done.closedAt);
  // Ticked again from a stale view: refused, nothing changed.
  assert.equal(await call(s.ctx, phone.setTaskState, { token: s.token, runnerId: LAPTOP, taskId: 't_aaaat1', rev: t1.rev, state: 'todo' }), null);
  // The runner, which hadn't heard yet, gets the phone's change back.
  const [r] = (await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: { ...task('t_aaaat1', 1), title: 'Renamed' }, baseRev: t1.rev }] })) as { conflict?: { state: string } }[];
  assert.equal(r.conflict?.state, 'done');
  // Opened again.
  await call(s.ctx, phone.setTaskState, { token: s.token, runnerId: LAPTOP, taskId: 't_aaaat1', rev: done.rev, state: 'todo' });
  const reopened = (await list()).find((t) => t.id === 't_aaaat1')!;
  assert.equal(reopened.state, 'todo');
  assert.equal(reopened.closedAt, undefined);
  await assert.rejects(call(s.ctx, phone.projectTasks, { token: 'nope', runnerId: LAPTOP, projectId: 'p1' }));
});

test('the website adds a task to a project: numbered after the rest, as Mike\'s, under a parent if asked (API 126)', async () => {
  const s = await setup();
  await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project('p1', 'One') });
  const existing = { id: 't_existing1', number: 4, projectId: 'p1', type: 'task', title: 'Old', state: 'todo', threadIds: [], order: 1, by: 'agent', rev: 1, createdAt: 'c', updatedAt: 'u' };
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: existing }] });
  const made = (await call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'p1', title: '  Write  the docs. ' })) as { id: string; number: number; title: string; by: string; rev: number };
  assert.equal(made.number, 5);
  assert.equal(made.title, 'Write the docs');
  assert.equal(made.by, 'you');
  assert.match(made.id, /^t_[a-z0-9]{6,20}$/);
  const sub = (await call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'p1', title: 'Which tone?', type: 'question', parentId: made.id })) as { parentId?: string; type: string };
  assert.equal(sub.parentId, made.id);
  assert.equal(sub.type, 'question');
  const list = (await call(s.ctx, phone.projectTasks, { token: s.token, runnerId: LAPTOP, projectId: 'p1' })) as { id: string }[];
  assert.equal(list.length, 3);
  // The runner reads it like any other.
  const theirs = (await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP })) as { id: string }[];
  assert.ok(theirs.some((t) => t.id === made.id));
  await assert.rejects(call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'p1', title: 'x'.repeat(81) }), /80 characters/);
  await assert.rejects(call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'nope', title: 'x' }), /project is gone/);
  await assert.rejects(call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'p1', title: 'x', parentId: 't_missing01' }), /parent task is gone/);
});

test('sync:projectTasksSince gives every task, then only those written since, whoever wrote them (API 160)', async (t) => {
  const s = await setup();
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project('p1', 'One') });
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  const task = (id: string, number: number) => ({ id, number, projectId: 'p1', type: 'task', title: `Task ${number}`, state: 'todo', threadIds: [], order: number, by: 'agent', rev: 1, createdAt: 'c', updatedAt: 'u' });
  // A row from before 160 has no write time: it's in the whole list only.
  await s.ctx.db.insert('projectTasks', { runnerId: LAPTOP, ...task('t_aaaaold1', 9) });
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: task('t_aaaaaa1', 1) }, { task: task('t_aaaaaa2', 2) }] });
  type Answer = { tasks: Record<string, unknown>[]; newest?: number; more?: boolean };
  const since = async (at?: number) => (await call(s.ctx, sync.projectTasksSince, { key: OWNER, runnerId: LAPTOP, ...(at !== undefined ? { since: at } : {}) })) as Answer;
  const ids = (a: Answer) => a.tasks.map((x) => x.id).sort();

  const all = await since();
  assert.deepEqual(ids(all), ['t_aaaaaa1', 't_aaaaaa2', 't_aaaaold1']);
  assert.equal(all.newest, 1_000_000);
  assert.equal(all.more, undefined);
  assert.ok(all.tasks.every((x) => !('changedMs' in x)), 'the write time stays in Convex');
  assert.deepEqual((await since(1_000_001)).tasks, [], 'nothing written since');

  // The phone ticks one off, a minute later: only that one is new.
  mock.timers.tick(60_000);
  assert.deepEqual(await call(s.ctx, phone.setTaskState, { token: s.token, runnerId: LAPTOP, taskId: 't_aaaaaa1', rev: 1, state: 'done' }), { rev: 2 });
  const ticked = await since(1_000_001);
  assert.deepEqual(ids(ticked), ['t_aaaaaa1']);
  assert.equal(ticked.tasks[0]!.state, 'done');
  assert.equal(ticked.newest, 1_060_000);

  // The phone edits one and adds one; the runner writes one: each is heard,
  // oldest first, and what came before isn't read again.
  mock.timers.tick(60_000);
  assert.deepEqual(await call(s.ctx, phone.updateTask, { token: s.token, runnerId: LAPTOP, taskId: 't_aaaaaa2', rev: 1, patch: { priority: 'high' } }), { rev: 2 });
  mock.timers.tick(60_000);
  const made = (await call(s.ctx, phone.createTask, { token: s.token, runnerId: LAPTOP, projectId: 'p1', title: 'From the phone' })) as { id: string };
  mock.timers.tick(60_000);
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: { ...task('t_aaaaold1', 9), title: 'Renamed' }, baseRev: 1 }] });
  const later = await since(1_060_001);
  assert.deepEqual(later.tasks.map((x) => x.id), ['t_aaaaaa2', made.id, 't_aaaaold1']);
  assert.equal(later.newest, 1_240_000);
  // The byte counts (taskUsage) never count the write time.
  const stored = s.rows('projectTasks').filter((r) => r.runnerId === LAPTOP);
  assert.ok(stored.every((r) => typeof r.changedMs === 'number'), 'every write stamps its row');

  // Another runner's key reads only its own.
  await assert.rejects(call(s.ctx, sync.projectTasksSince, { key: MINI_KEY, runnerId: LAPTOP }), /act as runner/);
  // An older runner's whole list still comes, without the write time.
  const old = (await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP })) as Record<string, unknown>[];
  assert.equal(old.length, 4);
  assert.ok(old.every((x) => !('changedMs' in x)));
});

test("sync:projectTasksSince says when not every task fit a whole read, so the runner stays on the whole list (API 160)", async () => {
  const s = await setup();
  const task = (i: number) => ({ id: `t_${String(i).padStart(8, '0')}`, number: i + 1, projectId: 'p1', type: 'task', title: 'T', state: 'todo', threadIds: [], order: i, by: 'agent', rev: 1, createdAt: 'c', updatedAt: 'u', changedMs: 1 });
  for (let i = 0; i < 4_001; i++) await s.ctx.db.insert('projectTasks', { runnerId: LAPTOP, ...task(i) });
  const whole = (await call(s.ctx, sync.projectTasksSince, { key: OWNER, runnerId: LAPTOP })) as { tasks: unknown[]; more?: boolean };
  assert.equal(whole.tasks.length, 4_000);
  assert.equal(whole.more, true);
  await s.ctx.db.delete('projectTasks', s.rows('projectTasks').find((r) => r.id === task(0).id)!._id);
  const fits = (await call(s.ctx, sync.projectTasksSince, { key: OWNER, runnerId: LAPTOP })) as { tasks: unknown[]; more?: boolean };
  assert.equal(fits.tasks.length, 4_000);
  assert.equal(fits.more, undefined);
});

test('phone:projectTasks returns open and recently closed tasks even after 500+ older closed tasks', async () => {
  const s = await setup();
  const old = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();
  const recent = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
  const mk = (id: string, number: number, extra: Record<string, unknown> = {}) => ({
    runnerId: LAPTOP,
    id,
    number,
    projectId: 'p1',
    type: 'task',
    title: `Task ${number}`,
    state: 'todo',
    threadIds: [],
    order: number,
    by: 'agent',
    rev: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...extra,
  });
  for (let i = 1; i <= 510; i++) {
    await s.ctx.db.insert('projectTasks', mk(`t_old${String(i).padStart(4, '0')}`, i, { state: 'done', closedAt: old }));
  }
  for (let i = 1; i <= 500; i++) {
    await s.ctx.db.insert('projectTasks', mk(`t_bad${String(i).padStart(4, '0')}`, 1000 + i, { state: 'done', closedAt: 'zzzz' }));
  }
  await s.ctx.db.insert('projectTasks', mk('t_open01', 511, { state: 'todo' }));
  await s.ctx.db.insert('projectTasks', mk('t_open02', 512, { state: 'doing' }));
  await s.ctx.db.insert('projectTasks', mk('t_recent01', 513, { state: 'done', closedAt: recent }));

  const list = (await call(s.ctx, phone.projectTasks, { token: s.token, runnerId: LAPTOP, projectId: 'p1' })) as { id: string }[];
  assert.deepEqual(list.map((t) => t.id), ['t_open01', 't_open02', 't_recent01']);
});

test('heartbeat and phone:runners preserve folderKept on usagePools (API 130)', async () => {
  const s = await setup();
  await call(s.ctx, sync.heartbeat, {
    key: OWNER,
    runner: {
      runnerId: LAPTOP,
      name: 'Mac',
      version: '1',
      startedAt: 'now',
      draining: false,
      threadCount: 1,
      usagePools: [
        { id: 'main', title: 'Main', accountIds: ['claude-1'] },
        { id: 'convex', title: 'Convex', accountIds: ['claude-2'], folderKept: true },
      ],
    },
  });
  const runners = (await call(s.ctx, phone.runners, { token: s.token })) as { runnerId: string; usagePools?: { id: string; folderKept?: boolean }[] }[];
  const mac = runners.find((r) => r.runnerId === LAPTOP)!;
  assert.deepEqual(mac.usagePools?.map((p) => ({ id: p.id, folderKept: p.folderKept })), [
    { id: 'main', folderKept: undefined },
    { id: 'convex', folderKept: true },
  ]);
});

// docs/protocol/task-workspace.md, "The Tasks badge".
test('the Tasks badge rides the heartbeat to phone:runners, only while Tasks is on', async () => {
  const s = await setup();
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  const badge = { count: 2, tone: 'red' as const };
  const seen = async () => ((await call(s.ctx, phone.runners, { token: s.token })) as { runnerId: string; taskBadge?: unknown }[]).find((r) => r.runnerId === LAPTOP)?.taskBadge;
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, taskBadge: badge } });
  assert.deepEqual(await seen(), badge);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  assert.equal(await seen(), undefined);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskBadge: badge } });
  assert.equal(await seen(), undefined);
  // A count that isn't a positive whole number is dropped, the heartbeat kept.
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, taskBadge: { count: 1.5, tone: 'amber' } } });
  assert.equal(await seen(), undefined);
});

// docs/protocol/task-workspace.md, "The Tasks badge": the saved views' badges (API 164).
test("the views' badges ride the heartbeat to phone:runners beside the old one, kept to what fits", async () => {
  const s = await setup();
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  const badges = [
    { color: 'red' as const, count: 2, view: 'Overdue' },
    { color: 'amber' as const, count: 7, view: 'Due Now' },
    { color: 'blue' as const, count: 5, view: 'Needs you' },
  ];
  const seen = async () => ((await call(s.ctx, phone.runners, { token: s.token })) as { runnerId: string; taskBadge?: unknown; taskBadges?: unknown }[]).find((r) => r.runnerId === LAPTOP);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, taskBadge: { count: 3, tone: 'red' }, taskBadges: badges } });
  assert.deepEqual(await seen().then((r) => [r?.taskBadge, r?.taskBadges]), [{ count: 3, tone: 'red' }, badges]);
  // [] stays: the views hold badges that count nothing.
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, taskBadges: [] } });
  assert.deepEqual((await seen())?.taskBadges, []);
  // Without it (an older runner), or with Tasks off, there's none.
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  assert.equal((await seen())?.taskBadges, undefined);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskBadges: badges } });
  assert.equal((await seen())?.taskBadges, undefined);
  // A colour twice keeps its first, a count that isn't a whole number of 1
  // or more goes, a long name is cut to 40, and the order is red, amber, blue.
  await call(s.ctx, sync.heartbeat, {
    key: OWNER,
    runner: {
      ...beat,
      taskWorkspace: true,
      taskBadges: [
        { color: 'blue', count: 4, view: 'N'.repeat(60) },
        { color: 'red', count: 1.5, view: 'Half' },
        { color: 'blue', count: 9, view: 'Again' },
        { color: 'amber', count: 0, view: 'None' },
        { color: 'red', count: 3, view: 'Late' },
      ],
    },
  });
  assert.deepEqual((await seen())?.taskBadges, [{ color: 'blue', count: 4, view: 'N'.repeat(40) }]);
  assert.equal(sync.keepTaskBadges([{ color: 'red', count: 1, view: 'A' }, { color: 'red', count: 2, view: 'B' }]).length, 1);
  assert.deepEqual(sync.keepTaskBadges([{ color: 'amber', count: 2_000_000, view: 'Big' }, { color: 'red', count: 1, view: 'é'.repeat(41) }]), [{ color: 'red', count: 1, view: 'é'.repeat(40) }]);
  // A colour the backend doesn't know is refused by the validator, so the
  // runner sends only the three, and only to a backend of 164 or later.
  await assert.rejects(call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, taskBadges: [{ color: 'green', count: 1, view: 'G' }] } }));
});

// docs/protocol/task-workspace.md, "Closing on the done card".
test('"Agent finished" rides the heartbeat to phone:runners, only while Tasks is on, and goes when the list empties', async () => {
  const s = await setup();
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  const seen = async () => ((await call(s.ctx, phone.runners, { token: s.token })) as { runnerId: string; agentFinished?: unknown }[]).find((r) => r.runnerId === LAPTOP)?.agentFinished;
  const finished = [{ taskId: 't_1', threadId: 'th1' }];
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, agentFinished: finished } });
  assert.deepEqual(await seen(), finished);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  assert.equal(await seen(), undefined);
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, agentFinished: finished } });
  assert.equal(await seen(), undefined);
  // Too many, or an empty id, is cut down, never refused.
  const many = Array.from({ length: 130 }, (_, i) => ({ taskId: 't_' + i, threadId: 'th1' }));
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true, agentFinished: [{ taskId: '', threadId: 'th1' }, ...many] } });
  const kept = (await seen()) as { taskId: string }[];
  assert.equal(kept.length, 100);
  assert.equal(kept[0].taskId, 't_0');
});

test('Tasks workspace captures with the Mac asleep and records changes exactly once, scoped to its runner', async () => {
  const s = await setup();
  const auth = { token: s.token, runnerId: LAPTOP };
  const add = { ...auth, projectId: 'unfiled', projectIds: [], title: 'Pick a train', tags: ['Travel'] };
  await assert.rejects(call(s.ctx, phone.createTask, add), /Tasks.*off/);
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  const runner = s.rows('runners').find((r) => r.runnerId === LAPTOP)!;
  await s.ctx.db.patch(runner._id, { lastSeenAt: 1 });
  const runners = await call(s.ctx, phone.runners, { token: s.token });
  assert.equal(runners.find((r: { runnerId: string }) => r.runnerId === LAPTOP).taskWorkspace, true);
  const made = await call(s.ctx, phone.createTask, add);
  assert.equal(made.list, 'Backlog');
  assert.deepEqual(made.tags, ['Travel']);
  assert.equal(s.rows('commands').length, 0);
  assert.equal((await call(s.ctx, phone.allTasks, auth)).length, 1);
  const linked = { ...add, projectId: 'p1', projectIds: ['p1', 'p2'] };
  for (const id of linked.projectIds) await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project(id, id) });
  const shared = await call(s.ctx, phone.createTask, linked);
  assert.deepEqual((await call(s.ctx, phone.projectTasks, { ...auth, projectId: 'p2' })).map((t: { id: string }) => t.id), [shared.id]);
  await assert.rejects(call(s.ctx, phone.createTask, { ...add, tags: ['x'.repeat(41)] }), /tag/);
  await assert.rejects(call(s.ctx, phone.createTask, { ...linked, projectIds: ['p1', 'gone'] }), /project is gone/);
  const info = { ...auth, taskId: made.id };
  await call(s.ctx, phone.commentTask, { ...info, body: 'After the meeting' });
  assert.equal(s.rows('commands').length, 0);
  await call(s.ctx, phone.setTaskState, { ...info, rev: 1, state: 'done' });
  assert.equal(await call(s.ctx, phone.setTaskState, { ...info, rev: 1, state: 'todo' }), null);
  const read = async () => (await call(s.ctx, phone.taskActivity, info)).items as { kind: string; body: string }[];
  assert.deepEqual((await read()).map((i) => i.kind), ['created', 'comment', 'updated']);
  const fromRunner = { key: OWNER, runnerId: LAPTOP };
  const activity = [{ id: 'update-one', taskId: made.id, threadId: 'thread1', kind: 'comment', body: 'This is done', by: 'agent', createdAt: new Date(Date.now() + 1000).toISOString() }];
  const put = (baseRev: number) => call(s.ctx, sync.putProjectTasks, { ...fromRunner, tasks: [{ task: { ...made, state: 'done' }, baseRev, activity }] });
  assert.ok((await put(1))[0].conflict);
  assert.equal((await read()).length, 3);
  await put(2);
  await put(3);
  assert.equal((await read()).length, 4);
  assert.deepEqual((await call(s.ctx, sync.taskActivity, { ...fromRunner, threadId: 'thread1' })).items, activity);
  await assert.rejects(call(s.ctx, sync.taskActivity, { ...fromRunner, key: MINI_KEY, taskId: made.id }));
  await assert.rejects(call(s.ctx, phone.commentTask, { ...info, body: '  ' }));
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: beat });
  assert.deepEqual(await call(s.ctx, phone.allTasks, auth), []);
  await assert.rejects(call(s.ctx, phone.commentTask, { ...info, body: 'still off' }));
});

test('Save as task from a Done card (API 147): details kept, the thread on its runner marks the activity, not threadIds', async () => {
  const s = await setup();
  const auth = { token: s.token, runnerId: LAPTOP };
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project('p1', 'One') });
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('MINE', LAPTOP)] });
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('THEIRS', MINI)] });
  const save = { ...auth, projectId: 'p1', projectIds: ['p1'], title: 'Install the build', details: '  Install the build on my phone, it is on wifi now  ', threadId: 'MINE' };
  const made = (await call(s.ctx, phone.createTask, save)) as { id: string; details?: string; threadIds: string[]; list?: string; number: number };
  assert.equal(made.details, 'Install the build on my phone, it is on wifi now');
  assert.deepEqual(made.threadIds, [], 'the source thread stays unassigned, as on the desktop');
  assert.equal(made.list, 'Backlog');
  // The runner follows the table and gets the details with the row.
  const theirs = (await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP })) as { id: string; details?: string }[];
  assert.equal(theirs.find((t) => t.id === made.id)?.details, made.details);
  const history = (await call(s.ctx, phone.taskActivity, { ...auth, taskId: made.id })).items as { kind: string; threadId?: string }[];
  assert.deepEqual(history.map((i) => [i.kind, i.threadId]), [['created', 'MINE']]);
  // Blank details are none, and old callers (no details, no thread) still work.
  const plain = (await call(s.ctx, phone.createTask, { ...save, details: '   ', threadId: undefined })) as { details?: string };
  assert.equal(plain.details, undefined);
  const before = s.rows('projectTasks').length;
  await assert.rejects(call(s.ctx, phone.createTask, { ...save, details: 'x'.repeat(2001) }), /2,000 characters/);
  // Another runner's thread, or one that isn't there, is refused, and nothing is written.
  await assert.rejects(call(s.ctx, phone.createTask, { ...save, threadId: 'THEIRS' }), /thread is gone/);
  await assert.rejects(call(s.ctx, phone.createTask, { ...save, threadId: 'NOPE' }), /thread is gone/);
  assert.equal(s.rows('projectTasks').length, before);
  await assert.rejects(call(s.ctx, phone.createTask, { ...save, token: 'tbp_wrong' }), /token/);
});

// docs/protocol/projects.md, "Tasks": the phone's New task box (API 153).
test("phone:createTask keeps autoFields as the row's autoFill for the runner, with the fields picked by hand", async () => {
  const s = await setup();
  const auth = { token: s.token, runnerId: LAPTOP };
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project('p1', 'One') });
  const said = 'Call the bank about moving the mortgage payment date, by friday, it is urgent';
  const add = { ...auth, projectId: 'unfiled', projectIds: [], title: 'Call the bank about moving the mortgage…', details: said };
  const made = (await call(s.ctx, phone.createTask, { ...add, autoFields: ['title', 'tags', 'title', 'projects'], list: '  Up   next ', priority: 'high', due: '2026-12-24', kind: 'chore' })) as Record<string, unknown>;
  assert.deepEqual(made.autoFill, ['title', 'tags', 'projects']);
  assert.deepEqual([made.list, made.priority, made.due, made.kind], ['Up next', 'high', '2026-12-24', 'chore']);
  // The runner hears the request with the row.
  const theirs = (await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP })) as Record<string, unknown>[];
  assert.deepEqual(theirs.find((t) => t.id === made.id)?.autoFill, ['title', 'tags', 'projects']);
  // Without them, as before: Backlog, nothing to fill.
  const plain = (await call(s.ctx, phone.createTask, add)) as Record<string, unknown>;
  assert.equal(plain.list, 'Backlog');
  assert.equal('autoFill' in plain, false);
  assert.equal((await call(s.ctx, phone.createTask, { ...add, autoFields: [], list: ' ' })).autoFill, undefined);

  const before = s.rows('projectTasks').length;
  await assert.rejects(call(s.ctx, phone.createTask, { ...add, autoFields: ['title', 'colour'] }), /autoFields is a list of title, list/);
  for (const due of ['2026-02-30', '24/12/2026', '2026-12-24T10:00:00Z']) await assert.rejects(call(s.ctx, phone.createTask, { ...add, due }), /YYYY-MM-DD/);
  await assert.rejects(call(s.ctx, phone.createTask, { ...add, list: 'x'.repeat(41) }), /list name/);
  await assert.rejects(call(s.ctx, phone.createTask, { ...add, priority: 'soon' }));
  // Only on a capture, as tags.
  await assert.rejects(call(s.ctx, phone.createTask, { ...auth, projectId: 'p1', title: 'Old style', autoFields: ['due'] }), /for Tasks/);
  await assert.rejects(call(s.ctx, phone.createTask, { ...auth, projectId: 'p1', title: 'Old style', priority: 'low' }), /for Tasks/);
  assert.equal(s.rows('projectTasks').length, before, 'a refusal writes nothing');

  // An older runner writes the row back as it heard it; a newer one without
  // autoFill, which drops it.
  const task = theirs.find((t) => t.id === made.id)!;
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: { ...task, state: 'doing' }, baseRev: 1 }] });
  assert.deepEqual(s.rows('projectTasks').find((t) => t.id === made.id)?.autoFill, ['title', 'tags', 'projects']);
  const { autoFill: _a, ...dropped } = task;
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: dropped, baseRev: 2 }] });
  assert.equal('autoFill' in s.rows('projectTasks').find((t) => t.id === made.id)!, false);
});

// docs/protocol/task-workspace.md, "On the phone and the website": the
// phone's Tasks screen changes a task as the runner's tasks.update would
// (API 155), from the rev it showed.
test("phone:updateTask sets and clears a task's fields as the runner would, from the rev the phone showed", async () => {
  const s = await setup();
  const auth = { token: s.token, runnerId: LAPTOP };
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  for (const id of ['p1', 'p2']) await s.ctx.db.insert('projects', { runnerId: LAPTOP, ...project(id, id) });
  const at = new Date(Date.now() - 3600_000).toISOString();
  const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, number: 1, projectId: 'p1', projectIds: ['p1'], tags: [], list: 'Backlog', type: 'task', title: 'Plan the trip', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: at, updatedAt: at, ...extra });
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: task('t_plan000001') }, { task: task('t_other00001', { number: 2 }) }] });
  await call(s.ctx, phone.countTasksOf, { runnerId: LAPTOP });
  const rowOf = (id: string) => { const { _id, _creationTime, runnerId: _r, changedMs: _c, ...t } = s.rows('projectTasks').find((r) => r.id === id)!; return t as Record<string, unknown> & { rev: number; state: string; closedAt?: string; updatedAt: string; projectIds?: string[]; autoFill?: string[] }; };
  const update = (taskId: string, rev: number, patch: Record<string, unknown>) => call(s.ctx, phone.updateTask, { ...auth, taskId, rev, patch });
  const history = async (taskId: string) => ((await call(s.ctx, phone.taskActivity, { ...auth, taskId })).items as { kind: string; body: string; by: string }[]).map((i) => i.body);
  const written = () => JSON.stringify([s.rows('projectTasks'), s.rows('taskActivity'), s.rows('runnerStorage')]);

  // Everything at once: cleaned as tasks.update cleans it, one entry for it all.
  const before = rowOf('t_plan000001');
  assert.deepEqual(await update('t_plan000001', 1, { title: '  Plan  the trip to Rome. ', priority: 'high', due: '2026-12-24', list: '  Up   next ', projectIds: ['p2', 'p1', 'p2'], tags: [' Travel ', 'Travel', ' '], details: 'Trains, not planes' }), { rev: 2 });
  const set = rowOf('t_plan000001');
  assert.deepEqual([set.title, set.priority, set.due, set.list, set.projectIds, set.tags, set.details, set.state, set.by, set.projectId], ['Plan the trip to Rome', 'high', '2026-12-24', 'Up next', ['p2', 'p1'], ['Travel'], 'Trains, not planes', 'todo', 'you', 'p1']);
  assert.equal(set.rev, 2);
  assert.notEqual(set.updatedAt, before.updatedAt);
  // The runner's own words for the same change (task-activity.ts), as Mike's.
  assert.deepEqual(await history('t_plan000001'), [createActivity(set as never, before as never, { by: 'you' })[0]!.body]);
  assert.equal((await history('t_plan000001'))[0], 'Renamed “Plan the trip” to “Plan the trip to Rome” · priority none → high · list Backlog → Up next · due none → 2026-12-24 · Changed projects · Changed tags · Changed description');
  // The runner hears it with the row.
  const theirs = (await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP })) as Record<string, unknown>[];
  assert.equal(theirs.find((t) => t.id === 't_plan000001')?.priority, 'high');

  // Cleared: null, an empty list, blank details.
  assert.deepEqual(await update('t_plan000001', 2, { priority: null, due: null, list: null, details: '  ', projectIds: [], tags: [] }), { rev: 3 });
  const cleared = rowOf('t_plan000001');
  for (const key of ['priority', 'due', 'list', 'details']) assert.equal(key in cleared, false, `${key} cleared`);
  assert.deepEqual([cleared.projectIds, cleared.tags, cleared.projectId], [[], [], 'p1']);
  assert.equal((await history('t_plan000001')).at(-1), 'priority high → none · list Up next → none · due 2026-12-24 → none · Changed projects · Changed tags · Changed description');

  // An empty patch, or one that changes nothing, answers the same rev and writes nothing.
  let was = written();
  assert.deepEqual(await update('t_plan000001', 3, {}), { rev: 3 });
  assert.deepEqual(await update('t_plan000001', 3, { priority: null, tags: [], projectIds: [], title: 'Plan the trip to Rome' }), { rev: 3 });
  assert.equal(written(), was);
  // A stale rev: null, nothing written.
  assert.equal(await update('t_plan000001', 2, { priority: 'low' }), null);
  assert.equal(written(), was);

  // Refused, and nothing written.
  for (const [patch, why] of [
    [{ due: '2026-02-30' }, /YYYY-MM-DD/],
    [{ due: '2026-12-24T10:00:00Z' }, /YYYY-MM-DD/],
    [{ priority: 'soon' }, /validators/],
    [{ state: 'archived' }, /validators/],
    [{ projectIds: ['p1', 'gone'] }, /project is gone/],
    [{ projectIds: ['unfiled'] }, /12 distinct projects/],
    [{ projectIds: Array.from({ length: 13 }, (_, i) => `p${i}`) }, /12 distinct projects/],
    [{ tags: ['x'.repeat(41)] }, /tags/],
    [{ tags: ['Rome', 'rome'] }, /distinct tags/],
    [{ tags: Array.from({ length: 13 }, (_, i) => `t${i}`) }, /tags/],
    [{ title: 'x'.repeat(81) }, /80 characters/],
    [{ title: ' . ' }, /needs a title/],
    [{ details: 'x'.repeat(2001) }, /2,000 characters/],
    [{ list: 'x'.repeat(41) }, /list name/],
  ] as const) {
    await assert.rejects(update('t_plan000001', 3, patch), why, JSON.stringify(patch).slice(0, 60));
  }
  await assert.rejects(update('t_gone000001', 1, { priority: 'low' }), /task is gone/);
  await assert.rejects(call(s.ctx, phone.updateTask, { ...auth, token: 'tbp_wrong', taskId: 't_plan000001', rev: 3, patch: { priority: 'low' } }), /token/);
  assert.equal(written(), was);

  // States: closedAt set on closing, kept fresh, gone on reopening.
  assert.deepEqual(await update('t_plan000001', 3, { state: 'doing' }), { rev: 4 });
  assert.equal('closedAt' in rowOf('t_plan000001'), false);
  await update('t_plan000001', 4, { state: 'waiting' });
  await update('t_plan000001', 5, { state: 'done' });
  assert.ok(rowOf('t_plan000001').closedAt);
  await update('t_plan000001', 6, { state: 'todo' });
  assert.equal('closedAt' in rowOf('t_plan000001'), false);
  assert.deepEqual((await history('t_plan000001')).slice(-4), ['To do → In progress', 'In progress → Waiting', 'Waiting → Done', 'Done → To do']);

  // Dropping one drops what's under it that's still open, a closed one's open subtasks too.
  const old = new Date(Date.now() - 24 * 3600_000).toISOString();
  await call(s.ctx, sync.putProjectTasks, {
    key: OWNER,
    runnerId: LAPTOP,
    tasks: [
      { task: task('t_kid0000001', { number: 3, parentId: 't_plan000001', state: 'doing' }) },
      { task: task('t_kid0000002', { number: 4, parentId: 't_plan000001', state: 'done', closedAt: old }) },
      { task: task('t_grandkid01', { number: 5, parentId: 't_kid0000002' }) },
    ],
  });
  const usage = () => s.rows('runnerStorage').find((r) => r.runnerId === LAPTOP)!;
  await s.ctx.db.patch(usage()._id, { taskRows: undefined, taskBytes: undefined });
  await call(s.ctx, phone.countTasksOf, { runnerId: LAPTOP });
  assert.deepEqual(await update('t_plan000001', 7, { state: 'dropped', priority: 'low' }), { rev: 8 });
  const dropped = rowOf('t_plan000001');
  assert.equal(dropped.state, 'dropped');
  for (const id of ['t_kid0000001', 't_grandkid01']) {
    const kid = rowOf(id);
    assert.deepEqual([kid.state, kid.closedAt, kid.updatedAt, kid.rev], ['dropped', dropped.closedAt, dropped.updatedAt, 2], id);
  }
  assert.deepEqual([rowOf('t_kid0000002').state, rowOf('t_kid0000002').closedAt, rowOf('t_kid0000002').rev], ['done', old, 1], 'a closed one stays as it was');
  assert.equal(rowOf('t_other00001').rev, 1);
  assert.deepEqual(await history('t_kid0000001'), ['In progress → Dropped']);
  assert.deepEqual(await history('t_grandkid01'), ['To do → Dropped']);
  assert.equal((await history('t_plan000001')).at(-1), 'To do → Dropped · priority none → low');

  // Its runner's kept counts follow every row that grew or shrank.
  const stored = s.rows('projectTasks').filter((r) => r.runnerId === LAPTOP).map(({ _id, _creationTime, runnerId: _r, changedMs: _c, ...t }) => t);
  assert.deepEqual([usage().taskRows, usage().taskBytes], [stored.length, stored.reduce((n, t) => n + taskBytes(t), 0)]);

  // A field picked by hand leaves the row's autoFill, so the runner's model
  // doesn't fill it over Mike's choice; the rest still ask.
  const made = (await call(s.ctx, phone.createTask, { ...auth, projectId: 'unfiled', projectIds: [], title: 'Call the bank', details: 'Call the bank by friday', autoFields: ['title', 'priority', 'tags', 'due', 'list'] })) as { id: string };
  assert.deepEqual(await update(made.id, 1, { priority: 'urgent', tags: ['Money'] }), { rev: 2 });
  assert.deepEqual(rowOf(made.id).autoFill, ['title', 'due', 'list']);
  // Picked as it already was: no new value, but it's Mike's now, so the row is written (no history).
  was = JSON.stringify(await history(made.id));
  assert.deepEqual(await update(made.id, 2, { list: 'Backlog' }), { rev: 3 });
  assert.deepEqual(rowOf(made.id).autoFill, ['title', 'due']);
  assert.equal(JSON.stringify(await history(made.id)), was);
  await update(made.id, 3, { title: 'Call the bank about the mortgage', due: null });
  assert.equal('autoFill' in rowOf(made.id), false, 'none left to fill');
  // A state change leaves the fill alone.
  const other = (await call(s.ctx, phone.createTask, { ...auth, projectId: 'unfiled', projectIds: [], title: 'Book the dentist', autoFields: ['due'] })) as { id: string };
  await update(other.id, 1, { state: 'doing' });
  assert.deepEqual(rowOf(other.id).autoFill, ['due']);

  // Tasks off: the fields any project task has still change (no history, as
  // setTaskState), projects and tags are refused.
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: beat });
  const entries = s.rows('taskActivity').length;
  assert.deepEqual(await update('t_other00001', 1, { priority: 'low', state: 'done' }), { rev: 2 });
  assert.equal(s.rows('taskActivity').length, entries);
  await assert.rejects(update('t_other00001', 2, { tags: ['x'] }), /Tasks is off/);
  await assert.rejects(update('t_other00001', 2, { projectIds: ['p1'] }), /Tasks is off/);
});

test('phone:updateTask counts against the same per sign-in allowance as setTaskState', async () => {
  const s = await setup();
  const auth = { token: s.token, runnerId: LAPTOP };
  const beat = { runnerId: LAPTOP, name: 'Laptop', version: '1', startedAt: new Date().toISOString(), draining: false, threadCount: 0 };
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { ...beat, taskWorkspace: true } });
  const made = (await call(s.ctx, phone.createTask, { ...auth, projectId: 'unfiled', projectIds: [], title: 'Busy one' })) as { id: string };
  const limit = (phone.SEND_LIMITS as { signIn: { max: number }[] }).signIn[0]!.max;
  let rev = 1;
  for (let i = 0; i < limit; i++) rev = (await call(s.ctx, phone.updateTask, { ...auth, taskId: made.id, rev, patch: { priority: i % 2 ? 'low' : 'high' } })).rev;
  const was = JSON.stringify([s.rows('projectTasks'), s.rows('taskActivity')]);
  await assert.rejects(call(s.ctx, phone.updateTask, { ...auth, taskId: made.id, rev, patch: { priority: 'urgent' } }), /Too many task changes for now/);
  await assert.rejects(call(s.ctx, phone.setTaskState, { ...auth, taskId: made.id, rev, state: 'done' }), /Too many task changes for now/);
  assert.equal(JSON.stringify([s.rows('projectTasks'), s.rows('taskActivity')]), was);
  // Nothing to change counts nothing, so still answers.
  assert.deepEqual(await call(s.ctx, phone.updateTask, { ...auth, taskId: made.id, rev, patch: {} }), { rev });
});

test('Task history keeps older changes across batches and rejects a mismatched task or an oversized comment', async () => {
  const s = await setup();
  const auth = { key: MINI_KEY, runnerId: MINI };
  const now = new Date().toISOString();
  const task = { id: 't_example', number: 1, projectId: 'unfiled', projectIds: [], type: 'task', title: 'Check train times', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: now, updatedAt: now };
  const item = { id: 'entry', taskId: task.id, kind: 'comment', body: 'Noon', by: 'agent', createdAt: now };
  const put = (activity: typeof item[], baseRev?: number) => call(s.ctx, sync.putProjectTasks, { ...auth, tasks: [{ task, baseRev, activity }] });
  await assert.rejects(put([{ ...item, taskId: 't_another' }]), /Invalid task activity/);
  await assert.rejects(put([{ ...item, body: 'x'.repeat(2001) }]), /2,000/);
  await assert.rejects(put(Array.from({ length: 21 }, () => item)), /20 changes/);
  for (let batch = 0; batch < 11; batch++) {
    const changes = Array.from({ length: 20 }, (_, i) => ({ ...item, id: 'entry-' + (batch * 20 + i) }));
    assert.equal((await put(changes, batch || undefined))[0].rev, batch + 1);
  }
  const args = { ...auth, taskId: task.id };
  const latest = await call(s.ctx, sync.taskActivity, args);
  assert.equal(latest.items.length, 200);
  assert.equal(latest.items[0].id, 'entry-20');
  const earlier = await call(s.ctx, sync.taskActivity, { ...args, before: latest.before });
  assert.equal(earlier.items.length, 20);
  assert.equal(earlier.items[19].id, 'entry-19');
  assert.equal(earlier.before, undefined);
  const usage = s.rows('runnerStorage').find((row) => row.runnerId === MINI)!;
  await s.ctx.db.patch(usage._id, { taskActivityBytes: 16 * 1024 * 1024 });
  assert.equal((await put([item], 11))[0].full, true);
  assert.equal(s.rows('projectTasks')[0].rev, 11);
  assert.equal(s.rows('taskActivity').length, 220);
});

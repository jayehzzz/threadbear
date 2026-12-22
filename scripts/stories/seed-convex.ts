#!/usr/bin/env node
// Seeds a throwaway local Convex backend with Threadbear's catalog UI states
// (threads, cards, messages, project, tasks, accounts, runner heartbeat) so the
// real Web (React) and Android (Compose) apps can be screenshotted without a
// live runner or cloud deployment.
//
// Usage:
//   node scripts/stories/seed-convex.ts --url <convex-url> --key <owner-key>
//                                       [--empty] [--out seed.json] [--serve-commands]
import crypto from 'node:crypto';
import fs from 'node:fs';

export type ConvexPost = (kind: 'query' | 'mutation', fn: string, args: Record<string, unknown>) => Promise<unknown>;

export function makeConvexPost(url: string): ConvexPost {
  const base = url.replace(/\/+$/, '');
  return async (kind, fn, args) => {
    const res = await fetch(`${base}/api/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: fn, args, format: 'json' }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json()) as { status?: string; value?: unknown; errorMessage?: string };
    if (!res.ok || body?.status !== 'success') {
      throw new Error(`Convex ${kind} ${fn} failed: ${body?.errorMessage ?? `HTTP ${res.status}`}`);
    }
    return body.value;
  };
}

export const STORIES_RUNNER_ID = 'stories0001';
export const STORIES_PROJECT_ID = 'p_threadbear';

const SAMPLE_SLASH_COMMANDS = [
  { name: 'compact', description: 'Clear conversation history but keep a summary in context', source: 'claude', argumentHint: '<optional custom summarization instructions>' },
  { name: 'context', description: 'Show current context usage', source: 'claude' },
  { name: 'cost', description: 'Show the total cost and duration of the current session', source: 'claude' },
  { name: 'code-review', description: 'Review the current diff for correctness bugs', source: 'skill', argumentHint: '[low|medium|high] [target]' },
  { name: 'config', description: 'Open or update session configuration', source: 'claude' },
  { name: 'clear', description: 'Start a fresh conversation in this thread', source: 'claude' },
];

export interface SeedResult {
  token: string;
  runnerId: string;
  projectId: string;
  empty: boolean;
  threads: Record<string, string>;
}

export async function seedConvex(url: string, key: string, opts: { empty?: boolean } = {}): Promise<SeedResult> {
  const post = makeConvexPost(url);
  const now = Date.now();
  const iso = (minsAgo = 0) => new Date(now - minsAgo * 60_000).toISOString();
  const ms = (minsAgo = 0) => now - minsAgo * 60_000;
  const runnerId = STORIES_RUNNER_ID;
  const projectId = STORIES_PROJECT_ID;

  // 32-byte X25519 public key (base64) for sealed secret requests on Android.
  const sealKey = crypto.randomBytes(32).toString('base64');

  await post('mutation', 'sync:heartbeat', {
    key,
    runner: {
      runnerId,
      name: 'MacBook Pro',
      version: '0.1.0+stories',
      startedAt: iso(120),
      draining: false,
      threadCount: opts.empty ? 0 : 7,
      usagePools: [
        { id: 'claude', title: 'Claude', accountIds: ['claude-main'] },
        { id: 'codex', title: 'Codex', accountIds: ['codex-main'] },
      ],
      defaults: {
        poolId: 'claude',
        accountId: 'claude-main',
        models: { claude: 'opus', codex: 'gpt-6.1-sol' },
        efforts: { claude: 'high', codex: 'medium' },
      },
    },
  });

  await post('mutation', 'sync:setAccounts', {
    key,
    runnerId,
    accounts: [
      {
        id: 'claude-main',
        provider: 'claude',
        title: 'Main',
        email: 'alex@example.com',
        plan: 'Max',
        defaultModel: 'opus',
        defaultEffort: 'high',
        models: [
          { id: 'opus', model: 'claude-opus-5-5', title: 'Opus 5.5', description: 'For complex work and everyday tasks', effortLevels: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
          { id: 'sonnet', model: 'claude-sonnet-5-5', title: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
        usage: {
          windows: [
            { kind: 'five_hour', title: '5-hour', remainingPercent: 84, resetsAt: new Date(now + 2 * 3_600_000).toISOString() },
            { kind: 'weekly', title: 'Weekly', remainingPercent: 72, resetsAt: new Date(now + 72 * 3_600_000).toISOString() },
          ],
          readAt: iso(1),
          source: 'tokenStats',
        },
      },
      {
        id: 'codex-main',
        provider: 'codex',
        title: 'Codex',
        email: 'alex@example.com',
        plan: 'Pro',
        defaultModel: 'gpt-6.1-sol',
        defaultEffort: 'medium',
        models: [
          { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', title: 'GPT-6.1-Sol', description: 'Frontier model for complex work', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
      },
    ],
  });

  const threads: Record<string, string> = {};

  if (!opts.empty) {
    await post('mutation', 'sync:setProjects', {
      key,
      runnerId,
      projects: [
        {
          id: projectId,
          title: 'Threadbear',
          folders: ['/Users/alex/code/threadbear'],
          goals: 'An agent app: a runner driving the Claude and Codex CLIs, and native apps plus web over it.',
          state: 'Cross-platform UI state gallery live on Mac, iPhone, Android, and Web; review polish under way.',
          notes: 'Keep captures opt-in and git-ignored so forks stay unaffected.',
          createdBy: 'librarian',
          archived: false,
          createdAt: iso(60 * 24 * 10),
          updatedAt: iso(12),
          threadCount: 5,
          lastActivityAt: iso(2),
        },
      ],
    });

    await post('mutation', 'sync:putProjectTasks', {
      key,
      runnerId,
      tasks: [
        {
          task: {
            id: 't_stories1',
            number: 1,
            projectId,
            type: 'question',
            title: 'Pick a sidebar layout for tasks',
            state: 'todo',
            owner: { kind: 'you' },
            options: [
              { label: 'Grouped by status', does: 'Shows Needs you, Doing, Waiting, and To do' },
              { label: 'Compact flat list', does: 'Single sorted list with inline pills' },
            ],
            threadIds: ['story_needs_you'],
            order: 1,
            by: 'agent',
            rev: 1,
            createdAt: iso(180),
            updatedAt: iso(20),
          },
        },
        {
          task: {
            id: 't_stories2',
            number: 2,
            projectId,
            type: 'task',
            title: 'Make uploads resume after a crash',
            state: 'doing',
            owner: { kind: 'agent' },
            threadIds: ['story_approval'],
            order: 2,
            by: 'you',
            rev: 1,
            createdAt: iso(160),
            updatedAt: iso(10),
          },
        },
        {
          task: {
            id: 't_stories3',
            number: 3,
            projectId,
            type: 'task',
            title: 'Relay keys rotation check',
            state: 'waiting',
            owner: { kind: 'person', name: 'Sam' },
            threadIds: [],
            order: 3,
            by: 'you',
            rev: 1,
            createdAt: iso(140),
            updatedAt: iso(35),
          },
        },
        {
          task: {
            id: 't_stories4',
            number: 4,
            projectId,
            type: 'task',
            title: 'Compare SQLite and plain files',
            state: 'todo',
            threadIds: [],
            order: 4,
            by: 'librarian',
            rev: 1,
            createdAt: iso(120),
            updatedAt: iso(60),
          },
        },
      ],
    });

    const baseThread = {
      runnerId,
      cwd: '/Users/alex/code/threadbear',
      accountId: 'claude-main',
      poolId: 'claude',
      provider: 'claude',
      model: 'opus',
      modelInUse: 'claude-opus-5-5',
      effort: 'high',
      effortInUse: 'high',
      view: 'inbox' as const,
      projects: [{ id: projectId, title: 'Threadbear' }],
    };

    await post('mutation', 'sync:upsertThreads', {
      key,
      threads: [
        {
          ...baseThread,
          threadId: 'story_approval',
          title: 'Make uploads resume after a crash',
          status: 'waiting',
          needsYou: true,
          unread: true,
          preview: 'Waiting for permission to run rm -rf .build DerivedData',
          createdAt: iso(55),
          lastActivityAt: iso(2),
          lastActivityMs: ms(2),
          waitState: 'approval',
          pendingApproval: {
            approvalId: 'ap_story_1',
            kind: 'approval',
            seq: 4,
            name: 'Bash',
            title: 'rm -rf .build DerivedData',
            options: ['allow', 'allowAlways', 'deny'],
            inputSummary: 'rm -rf .build DerivedData',
            reason: 'Removes local build directories before a clean archive.',
          },
        },
        {
          ...baseThread,
          threadId: 'story_question',
          title: 'Pick a colour for the new Share button',
          status: 'waiting',
          needsYou: true,
          unread: true,
          preview: 'Which colour should the Share button be?',
          createdAt: iso(48),
          lastActivityAt: iso(4),
          lastActivityMs: ms(4),
          waitState: 'question',
          pendingApproval: {
            approvalId: 'q_story_1',
            kind: 'question',
            seq: 3,
            questions: [
              {
                question: 'Which colour should the Share button be?',
                header: 'Colour',
                multiSelect: false,
                options: [
                  { label: 'Accent blue', description: 'Matches the other toolbar buttons' },
                  { label: 'Green', description: 'Stands out as the main action' },
                  { label: 'Plain grey' },
                ],
              },
            ],
          },
        },
        {
          ...baseThread,
          threadId: 'story_secret',
          title: 'Stop Keep Awake asking for my password',
          status: 'waiting',
          needsYou: true,
          unread: true,
          preview: 'Needs Mac administrator password',
          createdAt: iso(42),
          lastActivityAt: iso(6),
          lastActivityMs: ms(6),
          waitState: 'secret',
          pendingApproval: {
            approvalId: 'sec_story_1',
            kind: 'secret',
            seq: 3,
            label: 'Mac administrator password',
            reason: 'Install the Keep Awake rule that allows only the two fixed pmset sleep-toggle commands.',
            placeholder: 'Enter password',
            key: sealKey,
          },
        },
        {
          ...baseThread,
          threadId: 'story_needs_you',
          title: 'Ship the beta to TestFlight',
          status: 'idle',
          needsYou: true,
          unread: true,
          needs: 'you',
          asksSeq: 3,
          asks: [
            {
              action: 'Accept the new agreement in App Store Connect',
              reply: 'done',
              options: ['Done', 'Remind me later'],
              optionNotes: ['I retry the TestFlight upload right away', 'Wait until you tell me to upload'],
              suggested: 0,
            },
            {
              action: 'Check who gets the beta build first',
              why: 'Internal testers get it immediately; external review takes about a day.',
              options: ['Internal first', 'Both groups'],
              suggested: 0,
            },
          ],
          preview: 'Build 42 is archived and signed. Accept the new agreement in App Store Connect.',
          createdAt: iso(35),
          lastActivityAt: iso(8),
          lastActivityMs: ms(8),
          waitState: 'asks',
        },
        {
          ...baseThread,
          threadId: 'story_review',
          title: 'Compare account picker designs',
          status: 'idle',
          needsYou: true,
          unread: true,
          pendingReviews: 1,
          preview: 'Two layouts are ready to compare. Pick an option or leave notes.',
          createdAt: iso(30),
          lastActivityAt: iso(10),
          lastActivityMs: ms(10),
          waitState: 'review',
        },
        {
          ...baseThread,
          threadId: 'story_running',
          title: 'Why is the build slow on CI?',
          status: 'running',
          needsYou: false,
          unread: false,
          working: 'Comparing build timing logs across Mac and Linux runners',
          preview: 'Looking at the two CI logs now.',
          createdAt: iso(25),
          lastActivityAt: iso(1),
          lastActivityMs: ms(1),
        },
        {
          ...baseThread,
          threadId: 'story_dark_mode',
          title: 'Add dark mode to the dashboard',
          status: 'idle',
          needsYou: false,
          unread: false,
          needs: 'nothing',
          next: [
            'Check chart contrast in light and dark mode',
            'Add a manual theme toggle in Settings so people can override the system appearance',
            'Ship it to the beta testers',
          ],
          // The reason line under each row (API 163).
          nextNotes: [
            'The line chart greys were picked by eye and never measured against the dark background',
            'Two beta testers asked for it, and the dashboard follows the system setting only',
            'Builds and passes its tests, but nobody has opened it on a real phone yet',
          ],
          preview: 'Added. Colours come from the asset catalogue, so they follow the system setting.',
          createdAt: iso(90),
          lastActivityAt: iso(15),
          lastActivityMs: ms(15),
        },
      ],
    });

    await post('mutation', 'sync:appendMessages', {
      key,
      messages: [
        // story_approval
        { threadId: 'story_approval', seq: 1, role: 'user', text: 'Clear out the old build folders too, they are taking up space.', at: iso(5) },
        { threadId: 'story_approval', seq: 2, role: 'tool', toolKind: 'command', turn: 'turn_ap1', text: 'Check the size of the build folders', at: iso(4) },
        { threadId: 'story_approval', seq: 3, role: 'assistant', turn: 'turn_ap1', text: '`.build` is 2.1 GB and `DerivedData` is 6.4 GB. Ready to clear both folders before archiving.', at: iso(3) },

        // story_question
        { threadId: 'story_question', seq: 1, role: 'user', text: 'Update the toolbar Share button so it stands out cleanly.', at: iso(8) },
        { threadId: 'story_question', seq: 2, role: 'assistant', turn: 'turn_q1', text: 'I found the toolbar button in `Toolbar.swift`. Pick the colour direction you prefer:', at: iso(5) },

        // story_secret
        { threadId: 'story_secret', seq: 1, role: 'user', text: 'Stop Keep Awake from asking for my password every time I toggle it.', at: iso(10) },
        { threadId: 'story_secret', seq: 2, role: 'assistant', turn: 'turn_sec1', text: 'I can add a scoped sudoers rule for just those two `pmset` commands. I need your Mac password once to install it.', at: iso(7) },

        // story_needs_you
        { threadId: 'story_needs_you', seq: 1, role: 'user', text: 'Ship build 42 to TestFlight with release notes from this week.', at: iso(14) },
        { threadId: 'story_needs_you', seq: 2, role: 'tool', toolKind: 'command', turn: 'turn_ny1', text: 'Archive and sign Threadbear build 42', at: iso(11) },
        { threadId: 'story_needs_you', seq: 3, role: 'assistant', turn: 'turn_ny1', text: 'Build 42 is archived and signed, with release notes drafted from this week’s commits.\n\nThe upload stopped at App Store Connect: there is a new agreement to accept before uploading.', at: iso(8) },

        // story_review
        { threadId: 'story_review', seq: 1, role: 'user', text: 'Show me two layout directions for the account picker.', at: iso(15) },
        { threadId: 'story_review', seq: 2, role: 'assistant', turn: 'turn_rev1', text: 'The options are ready to compare. Open the review to pick one or leave notes.', at: iso(10) },

        // story_running
        { threadId: 'story_running', seq: 1, role: 'user', text: 'Why is the build taking 9 minutes on CI today?', at: iso(3) },
        { threadId: 'story_running', seq: 2, role: 'tool', toolKind: 'command', turn: 'turn_run1', text: 'Fetch timing breakdown from the last two CI runs', at: iso(2) },
        { threadId: 'story_running', seq: 3, role: 'assistant', turn: 'turn_run1', text: 'Looking at the two CI logs now — checking whether the dependency cache key changed.', at: iso(1) },

        // story_dark_mode
        { threadId: 'story_dark_mode', seq: 1, role: 'user', text: 'Add dark mode to the dashboard.', at: iso(20) },
        { threadId: 'story_dark_mode', seq: 2, role: 'tool', toolKind: 'edit', turn: 'turn_dm1', text: 'Update dashboard theme tokens and colour assets', at: iso(17) },
        { threadId: 'story_dark_mode', seq: 3, role: 'assistant', turn: 'turn_dm1', text: 'Added. Colours come from the asset catalogue, so they follow the system setting automatically.', at: iso(15) },
      ],
    });

    Object.assign(threads, {
      'inbox/default': 'story_dark_mode',
      'thread/approval': 'story_approval',
      'thread/question': 'story_question',
      'thread/secret': 'story_secret',
      'thread/needs-you': 'story_needs_you',
      'thread/running': 'story_running',
      'thread/review': 'story_review',
      'thread/done': 'story_dark_mode',
    });
  }

  const { code } = (await post('mutation', 'sync:issuePairingCode', {
    key,
    kind: 'browser',
    name: 'stories capture',
  })) as { code: string };
  const { token } = (await post('mutation', 'tokens:claim', { code })) as { token: string };

  return { token, runnerId, projectId, empty: Boolean(opts.empty), threads };
}

export async function drainStoryCommands(post: ConvexPost, key: string, runnerId: string): Promise<void> {
  const pending = (await post('query', 'sync:pendingCommands', { key, runnerId })) as Array<{
    commandId: string;
    kind: string;
    threadId?: string;
    args?: Record<string, unknown>;
  }>;
  for (const cmd of pending) {
    const taken = await post('mutation', 'sync:takeCommand', {
      key,
      commandId: cmd.commandId,
      attempt: `stories_${crypto.randomBytes(6).toString('hex')}`,
    });
    if (!taken) continue;
    if (cmd.kind === 'slashCommands') {
      await post('mutation', 'sync:finishCommand', {
        key,
        commandId: cmd.commandId,
        ok: true,
        result: JSON.stringify(SAMPLE_SLASH_COMMANDS),
      });
    } else if (cmd.kind === 'designReviews') {
      const reviewId = typeof cmd.args?.reviewId === 'string' ? cmd.args.reviewId : undefined;
      const result = reviewId
        ? {
            review: {
              id: 'review_account_picker',
              title: 'Compare account picker designs',
              note: 'Pick a layout direction for the account picker.',
              recommended: 'A',
              revision: 1,
              options: [
                { id: 'A', title: 'Compact list with usage bars', note: 'Shows remaining 5-hour and weekly headroom inline.', shots: [] },
                { id: 'B', title: 'Grouped cards by provider', note: 'Separates Claude and Codex accounts into cards.', shots: [] },
              ],
            },
          }
        : { reviews: [{ id: 'review_account_picker', title: 'Compare account picker designs' }], truncated: false };
      await post('mutation', 'sync:finishCommand', {
        key,
        commandId: cmd.commandId,
        ok: true,
        result: JSON.stringify(result),
      });
    } else {
      await post('mutation', 'sync:finishCommand', {
        key,
        commandId: cmd.commandId,
        ok: true,
      });
    }
  }
}

// CLI entry point
if (process.argv[1] && new URL(import.meta.url).pathname === fs.realpathSync(process.argv[1])) {
  const argv = process.argv.slice(2);
  let url = '';
  let key = '';
  let empty = false;
  let out = '';
  let serveCommands = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url') url = argv[++i] ?? '';
    else if (argv[i] === '--key') key = argv[++i] ?? '';
    else if (argv[i] === '--empty') empty = true;
    else if (argv[i] === '--out') out = argv[++i] ?? '';
    else if (argv[i] === '--serve-commands') serveCommands = true;
  }
  if (!url || !key) {
    console.error('Usage: seed-convex.ts --url <convex-url> --key <owner-key> [--empty] [--out FILE] [--serve-commands]');
    process.exit(2);
  }
  const result = await seedConvex(url, key, { empty });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (out) fs.writeFileSync(out, json);
  else process.stdout.write(json);

  if (serveCommands) {
    const post = makeConvexPost(url);
    let stopped = false;
    const stop = () => { stopped = true; };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    while (!stopped) {
      try {
        await drainStoryCommands(post, key, result.runnerId);
      } catch {
        // Ignore transient shutdown errors.
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

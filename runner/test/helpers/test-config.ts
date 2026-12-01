// Minimal runner Config for unit tests that do not need Runner or makeHarness
// (kept separate from fakes.ts so those tests do not pull runner.ts into
// check-cache's dependency closure, #138).
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../src/config.ts';

export function testConfig(home: string, extra: Partial<Config> = {}): Config {
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  return {
    home,
    userHome: home,
    pathEnv: '',
    port: 0,
    host: '127.0.0.1',
    logFile: path.join(home, 'runner.log'),
    claudePath: '/nonexistent/claude',
    idleMs: 30 * 60_000,
    maxLive: 6,
    defaults: { cwd },
    claudeMainDir: path.join(home, 'no-claude-main'),
    claudeMainJson: path.join(home, 'no-claude-main.json'),
    tokenStatsAccountsDir: path.join(home, 'no-accounts'),
    // Nothing under the real ~/.codex or Token Stats, and no CLI installs.
    codexArgs: [],
    codexMainDir: path.join(home, 'no-codex-main'),
    tokenStatsLimitsFile: path.join(home, 'no-limits.json'),
    cliUpdates: { claude: 'off', codex: 'off', checkMinutes: 60, keepCodexVersions: 2 },
    accountNotes: {},
    followMain: false,
    bulletReplies: true,
    oneReply: false,
    // On for real runners (config.ts); off here so a test's code change
    // doesn't start a review it isn't about. lab-review.test.ts turns it on.
    labReview: false,
    labPanelLines: 150,
    keepAwake: true,
    models: { pool: 'claude', privateFolders: [] },
    // Never the real Convex project from a test (sync.test.ts passes a fake).
    sync: { enabled: false },
    ...extra,
  };
}

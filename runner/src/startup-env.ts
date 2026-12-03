// The runner's environment as it was before any patch's code ran in this
// process, which commands bound to a patch's hash start from (Daybreak 221).
//
// A trusted project patch runs in the runner's own process (patches.ts) and
// can set process.env from data no hash covers (`LD_PRELOAD`, `NODE_OPTIONS`,
// `GIT_SSH_COMMAND`), which every program the runner started afterwards
// would inherit. So the first time a patch's code is about to be imported
// here, the environment is copied (sealStartupEnv), and trust-bound hooks,
// actions, worktree setup and teardown, live commands and schedule checks
// start from that copy instead (script-trust.ts trustBoundEnv). The runner
// sets its own variables at startup, before any patch loads.
import { isMainThread } from 'node:worker_threads';

let sealed: Readonly<Record<string, string | undefined>> | undefined;

// Under node --test (as this process started, before any patch), tests
// change process.env as they go (a git wrapped on PATH) and expect what
// runs to see it, so the copy is only taken in a test that asks for it.
const UNDER_TEST = process.env.NODE_TEST_CONTEXT !== undefined;
let sealInTests = false;

// Copies the environment now, once: from then on startupEnv is that copy.
// Called just before the first patch is imported in this process.
export function sealStartupEnv(): void {
  if (UNDER_TEST && !sealInTests) return;
  sealed ??= Object.freeze({ ...process.env });
}

// Tests only: whether sealStartupEnv copies (off by default there), and
// forgetting the copy.
export function sealsInTests(on: boolean): void {
  if (!UNDER_TEST) return;
  sealInTests = on;
  sealed = undefined;
}

// In a trust worker (trust-worker.ts): the runner's copy, sent with each
// look, as a worker's process.env is the runner's own, live (SHARE_ENV), and
// a patch's changes would reach the git it runs (Codex's review).
export function adoptStartupEnv(env: Record<string, string | undefined>): void {
  if (!isMainThread) sealed = Object.freeze({ ...env });
}

// A copy of the environment to start a trust-bound command from: the sealed
// one once a patch has run here, before that process.env as it is (no
// patch has had a chance to change it).
export function startupEnv(): Record<string, string | undefined> {
  return { ...(sealed ?? process.env) };
}

// How long a test waits for something that should happen.
//
// Agents' builds and tests run at background priority (taskpolicy -b, Mike's
// rule for the M5), which keeps them on the efficiency cores with every other
// thread's check. There a test's node child can take 20 s just to start, so
// limits of 3 to 20 s failed tests that were fine, a different handful each
// run, and `tb land` refused for no real reason (2 Nov).
//
// Every wait here ends the moment its condition holds, so a long limit costs
// nothing when a test passes, only time on one that's really broken. Waits
// that expect nothing to happen, like f.next(800), keep their short limits.
import fs from 'node:fs';
import os from 'node:os';
import type { TestContext } from 'node:test';

export const PATIENCE_MS = 60_000;

// For a test of a real file watch. On Linux a user's inotify instances run
// out (128 by default) and fs.watch throws, which the code takes as "no
// watch" and relies on its timed look. The test can't tell anything then, so
// it skips and says why, rather than failing a deploy (9 Nov). On a Mac the
// watch starts, and its 'error' event says EMFILE a moment later once the
// user's FSEvents streams have run out (other projects' dev servers), which
// a try/catch alone missed, failing tb land's check (Niko, 20 Nov).
export async function noFileWatches(t: TestContext): Promise<boolean> {
  let code: string | undefined;
  try {
    const w = fs.watch(os.tmpdir());
    code = await new Promise<string | undefined>((resolve, reject) => {
      const quiet = setTimeout(() => resolve(undefined), 500);
      w.on('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(quiet);
        if (e.code === 'EMFILE' || e.code === 'ENOSPC') resolve(e.code);
        else reject(e);
      });
    }).finally(() => w.close());
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EMFILE' && code !== 'ENOSPC') throw e;
  }
  if (!code) return false;
  t.skip(`this machine has no file watches left (${code})`);
  return true;
}

// Waits until cond holds or `ms` is up. It doesn't throw: the assert
// after it says what went wrong better than "timed out" would.
export async function patiently(cond: () => boolean, pollMs = 20, ms = PATIENCE_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, pollMs));
}

// A shell loop that waits for `file`, for a check a test holds open. It also
// gives up once this test process has gone: a test that failed or timed out
// before writing the file used to leave the check, and the `tb land` waiting
// on it, running for days on the check host (Tinker Desk, 7 to 11 Nov).
export const holdUntil = (file: string): string =>
  `while ! test -f '${file}' && kill -0 ${process.pid} 2>/dev/null; do sleep 0.05; done`;

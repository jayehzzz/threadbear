// The bring-in thread knows which public highlights the fork actually gained.
// Keep only their picture names and a link back to the thread, outside history.
//   --pending  the release has no pictures yet: the runner starts a
//              thread to look once it does
//   --late     that thread's answer, taken only while the same record waits
import fs from 'node:fs';
import path from 'node:path';
import { git, gitResult } from '../runner/scripts/deploy-git.mjs';
import { atomicWriteFileSync } from '../runner/src/fsutil.ts';

const args = process.argv.slice(2);
const pending = args.includes('--pending');
const late = args.includes('--late');
const [date, commit, ...pictures] = args.filter(a => a !== '--pending' && a !== '--late');
const threadId = process.env.THREADBEAR_THREAD_ID;
if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  || !pictures.every(p => /^[a-z0-9][a-z0-9-]*\.(webp|png|jpg)$/.test(p)) || pictures.length > 6
  || (pending && (late || pictures.length))
  || !threadId || !/^[a-f0-9-]{36}$/.test(threadId)) {
  throw new Error('In the bring-in thread, run node scripts/record-tour.mjs YYYY-MM-DD <full landed commit> [--late] [kept.webp ...] with up to six pictures, or --pending with none.');
}
const cwd = process.cwd();
git(cwd, ['merge-base', '--is-ancestor', commit, 'refs/heads/main']);
// Its signed release, so a mistyped date can't outrank the real ones below.
git(cwd, ['merge-base', '--is-ancestor', 'refs/threadbear/upstream/' + date, commit]);
const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
const file = path.join(common, 'threadbear-tour.json');

// Held only for the read and the write below, so a late answer can't land on
// top of a newer update's record. Never cleared here: taking one for stale
// could remove another thread's.
const lock = file + '.lock';
try {
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
} catch (e) {
  if (e.code !== 'EEXIST') throw e;
  throw new Error(`Another thread is recording its highlights. Try again in a minute; if ${lock} is still there, a crash left it, so delete it.`);
}
try {
  let was;
  try {
    was = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // None yet, or not JSON: this record replaces it.
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
  }
  // The tour links back to the thread that brought the release in, so a late
  // answer keeps that one's id.
  if (late && !(was?.pending === true && was.date === date && was.commit === commit)) {
    throw new Error('The record has moved on: it no longer waits for this release. Nothing was changed.');
  }
  // Only a real release's: an older script took any date.
  const landed = (d) => gitResult(cwd, ['rev-parse', '--verify', '--quiet', 'refs/threadbear/upstream/' + d]).ok;
  if (typeof was?.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(was.date) && was.date > date && landed(was.date)) {
    throw new Error(`The record has moved on to ${was.date}. Nothing was changed.`);
  }
  atomicWriteFileSync(file, JSON.stringify({ date, commit, threadId: late ? was.threadId : threadId, pictures, ...(pending ? { pending } : {}) }), 0o600);
} finally {
  fs.rmSync(lock, { force: true });
}

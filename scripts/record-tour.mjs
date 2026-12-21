// The bring-in thread knows which public highlights the fork actually gained.
// Keep only their picture names and a link back to the thread, outside history.
import path from 'node:path';
import { git } from '../runner/scripts/deploy-git.mjs';
import { atomicWriteFileSync } from '../runner/src/fsutil.ts';

const [date, commit, ...pictures] = process.argv.slice(2);
const threadId = process.env.THREADBEAR_THREAD_ID;
if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  || !pictures.every(p => /^[a-z0-9][a-z0-9-]*\.(webp|png|jpg)$/.test(p)) || pictures.length > 6
  || !threadId || !/^[a-f0-9-]{36}$/.test(threadId)) {
  throw new Error('In the bring-in thread, run node scripts/record-tour.mjs YYYY-MM-DD <full landed commit> [kept.webp ...] with up to six pictures.');
}
const cwd = process.cwd();
git(cwd, ['merge-base', '--is-ancestor', commit, 'refs/heads/main']);
const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
atomicWriteFileSync(path.join(common, 'threadbear-tour.json'), JSON.stringify({ date, commit, threadId, pictures }), 0o600);

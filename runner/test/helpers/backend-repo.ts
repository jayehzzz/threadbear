// A small git repo holding only the files deploy-backend.mjs reads at this
// checkout's HEAD (EXPORT_PATHS, MIGRATIONS_FILE, and .gitattributes), for
// dry-run and non-deploying tests. Passing the whole checkout makes every run
// verify thousands of git objects first, taking 20s+ per run under load.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpDir } from './tmp.ts';

const scriptsDir = path.join(import.meta.dirname, '..', '..', 'scripts');
const { EXPORT_PATHS } = (await import(pathToFileURL(path.join(scriptsDir, 'backend-snapshot.mjs')).href)) as { EXPORT_PATHS: string[] };
const { MIGRATIONS_FILE } = (await import(pathToFileURL(path.join(scriptsDir, 'backend-stones.mjs')).href)) as { MIGRATIONS_FILE: string };
const { snapshotCommit } = (await import(pathToFileURL(path.join(scriptsDir, 'deploy-git.mjs')).href)) as {
  snapshotCommit: (root: string, prefix: string, commit: string, dest: string, releasePaths: string[]) => string;
};

const checkout = path.resolve(import.meta.dirname, '../../..');
let made: string | undefined;

function git(dir: string, args: string[]): string {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

// Built once per test process; cleaned up when the process exits.
export function backendRepo(): string {
  if (made) return made;
  const dir = tmpDir('backend-repo-');
  const head = git(checkout, ['rev-parse', 'HEAD']).trim();
  const paths = [...new Set<string>([...EXPORT_PATHS, MIGRATIONS_FILE, '.gitattributes'])];
  const present = git(checkout, ['ls-tree', '--name-only', head, '--', ...paths]).split('\n').filter(Boolean);
  snapshotCommit(checkout, '', head, dir, present);
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'backend files']);
  made = dir;
  return dir;
}

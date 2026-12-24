// desktop/scripts/remote.sh over a connection that drops. On 14 Nov a network
// drop to Tinker Desk left a run's ssh sitting on a dead connection after
// "Waiting for another build or measurement...", for over half an hour, as
// nothing told it the host had gone. Every ssh it makes now sends keep-alives,
// so a drop ends it with ssh's 255, and it says the connection went rather
// than leaving the lock wait as the last word.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedTmpParent } from '../helpers/closed-tmp.ts';

const root = path.resolve(import.meta.dirname, '../../..');

test('a responsive ssh with a blocked build folder cannot hold up an update indefinitely', (t) => {
  const home = fs.mkdtempSync(path.join(closedTmpParent(), '.tb-remote-stall-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'ssh'), `#!/bin/bash
case "$*" in
  *gpui-update/*) cd "$HOME"; exec /bin/bash -c "\${@: -1}" ;;
  *gpui/*) [ -n "$THREADBEAR_REMOTE_TRY" ] && exit 124; exec sleep 6 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'df'), "#!/bin/bash\necho 'fake 0 0 1048576 0% /'\n", { mode: 0o755 });
  const run = (update: boolean) => spawnSync('/bin/bash', [path.join(root, 'desktop/scripts/remote.sh'), 'host', '--', 'true'], {
    env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, THREADBEAR_REMOTE_SETUP_SECONDS: update ? '30' : '1',
      THREADBEAR_REMOTE_BUILD: '', THREADBEAR_REMOTE_TRY: update ? '1' : '' },
    encoding: 'utf8', timeout: 60_000,
  });
  const ordinary = run(false);
  assert.equal(ordinary.status, 255, ordinary.stderr);
  assert.match(ordinary.stderr, /timed out/i);
  const update = run(true);
  assert.equal(update.status, 3, update.stderr);
  assert.match(update.stderr, /Too little free space/);
  const fallback = path.join(home, '.cache/threadbear-check/gpui-update');
  assert.deepEqual(fs.readdirSync(fallback), []);
  fs.mkdirSync(path.join(fallback, 'shared-1/target'), { recursive: true });
  const interrupted = run(true);
  assert.equal(interrupted.status, 3, interrupted.stderr);
  fs.rmSync(fallback, { recursive: true });
  fs.symlinkSync('..', fallback);
  const unsafe = run(true);
  assert.equal(unsafe.status, 255, unsafe.stderr);
  assert.match(unsafe.stderr, /isn't a folder of this account's own/);
});

test('remote.sh sends keep-alives on every ssh and says when the connection drops mid-run', (t) => {
  const work = fs.mkdtempSync(path.join(closedTmpParent(), '.tb-remote-drop-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const home = path.join(work, 'home');
  const bin = path.join(work, 'bin');
  const calls = path.join(work, 'calls');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  // The run itself (perf-lock.pl starting run-<tag>-tools/run.sh) waits for a lock and
  // then loses its connection, as ssh does once 4 keep-alives go unanswered.
  // Everything before it runs here.
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
printf 'ssh %s\\n' "\${*:1:$#-2}" >>${JSON.stringify(calls)}
case "\${@: -1}" in
  *perf-lock.pl\\ -\\ bash\\ .cache/*/run-*/run.sh*)
    echo "Waiting for another build or measurement on desk (lock)..." >&2
    echo "Timeout, server host not responding." >&2
    exit 255 ;;
esac
cd "$HOME"
exec /bin/bash -c "\${@: -1}"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'rsync'), `#!/bin/bash
printf 'rsync %s\\n' "\${*:1:$#-2}" >>${JSON.stringify(calls)}
dest="$HOME/\${!#}"
mkdir -p "\${dest/host:/}"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'df'), "#!/bin/bash\necho 'Filesystem 1024-blocks Used Available Capacity Mounted'\necho 'fake 0 0 41943040 0% /'\n", { mode: 0o755 });
  const r = spawnSync('/bin/bash', [path.join(root, 'desktop/scripts/remote.sh'), 'host', '--', 'true'], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, THREADBEAR_PERF_LOCK_OWNER: '' },
    encoding: 'utf8',
    // Hang guard, not a speed check: 20 s cut remote.sh short on a heavily loaded Mac.
    timeout: 180_000,
  });
  assert.equal(r.status, 255, r.stderr);
  assert.match(r.stderr, /Waiting for another build or measurement[^]*remote\.sh: lost the ssh connection to host/);
  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
  assert.ok(lines.filter((l) => l.startsWith('ssh ')).length >= 4, lines.join('\n'));
  for (const line of lines) assert.match(line, /ServerAliveInterval=30 -o ServerAliveCountMax=4/, line);
  assert.ok(lines.some((l) => /^rsync .*-e ssh -o ServerAliveInterval=30/.test(l)), 'rsync goes over the same keep-alive ssh');
});

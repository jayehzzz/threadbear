#!/bin/bash
# Start a personal cloud runner from the release on its disk. The machine's
# own boot step (convex/cloudFly.ts) puts the release there and runs this as
# an ordinary user. See docs/cloud-runner.md.
set -euo pipefail
umask 077
export HOME=/data THREADBEAR_HOME=/data/.threadbear
mkdir -p "$THREADBEAR_HOME/secrets" /data/work
cd "$THREADBEAR_HOME"
# The runner's key is made here and never leaves the disk. The first boot gives
# the backend its hash, on the machine's boot token. That can be asked again
# until the runner's up, and isn't once it's known to have worked.
node <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RUNNER_ID: runnerId, SYNC_URL: url, RUNNER_BOOT_TOKEN: bootToken } = process.env;
const save = (file, text) => {
  // On the disk before it has its name, so a crash never leaves an empty one.
  const f = fs.openSync(file + '.tmp', 'w', 0o600);
  fs.writeSync(f, text);
  fs.fsyncSync(f);
  fs.closeSync(f);
  fs.renameSync(file + '.tmp', file);
  // The name too: a key the backend has and the disk lost can't be made again.
  const dir = fs.openSync(path.dirname(file), 'r');
  fs.fsyncSync(dir);
  fs.closeSync(dir);
};
(async () => {
  if (fs.existsSync('runner.json')) {
    const { sync } = JSON.parse(fs.readFileSync('runner.json', 'utf8'));
    if (sync.runnerId !== runnerId || sync.url !== url) throw Error('Different runner on disk');
  } else {
    save('runner.json', JSON.stringify({ sync: { runnerId, url, name: 'Cloud' } }));
  }
  if (fs.existsSync('secrets/enrolled')) return;
  if (!fs.existsSync('secrets/convex-key')) save('secrets/convex-key', 'tbr_' + crypto.randomBytes(32).toString('hex') + '\n');
  const keyHash = crypto.createHash('sha256').update(fs.readFileSync('secrets/convex-key', 'utf8').trim()).digest('hex');
  const r = await fetch(url + '/api/mutation', {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ path: 'cloudHost:exchange', args: { bootToken, keyHash }, format: 'json' }),
  });
  if ((await r.json().catch(() => null))?.status !== 'success') throw Error(`The backend didn't take this machine (${r.status})`);
  save('secrets/enrolled', keyHash + '\n');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
JS
unset RUNNER_BOOT_TOKEN
release="/data/release-$RUNNER_COMMIT"
# A runner without a CLI can still say so in the app, and the next boot tries
# again, so a download that fails doesn't stop it.
export PATH="$HOME/.local/bin:$PATH"
bash "$release/runner/scripts/cloud-tools.sh" || echo "Starting without every tool"
cd /data/work
exec node "$release/runner/src/main.ts"

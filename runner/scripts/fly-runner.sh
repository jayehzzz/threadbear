#!/bin/bash
# Boot a regular Linux runner on the mounted home. See docs/cloud-runner.md.
set -euo pipefail
umask 077
mountpoint -q /data || { echo "Missing persistent disk"; exit 1; }
if [[ $EUID == 0 ]]; then
  chown node:node /data
  exec setpriv --reuid=node --regid=node --init-groups bash "$0"
fi

export HOME=/data THREADBEAR_HOME=/data/.threadbear
mkdir -p "$THREADBEAR_HOME/secrets" /data/work
cd "$THREADBEAR_HOME"
node <<'JS'
const fs = require('node:fs');
const { RUNNER_ID: runnerId, SYNC_URL: url, TB_RUNNER_KEY: key } = process.env;
if (!/^tbr_[a-f0-9]{64}$/.test(key || '')) throw Error('Missing per-runner key');
if (fs.existsSync('runner.json')) {
  const { sync } = JSON.parse(fs.readFileSync('runner.json', 'utf8'));
  if (sync.runnerId !== runnerId || sync.url !== url) throw Error('Different runner on disk');
} else {
  fs.writeFileSync('runner.json.tmp', JSON.stringify({ sync: { runnerId, url, name: runnerId } }));
  fs.renameSync('runner.json.tmp', 'runner.json');
}
fs.writeFileSync('secrets/convex-key.tmp', key + '\n', { mode: 0o600 });
fs.renameSync('secrets/convex-key.tmp', 'secrets/convex-key');
JS
unset TB_RUNNER_KEY
release="/data/release-$RUNNER_COMMIT"
if [[ ! -d "$release" ]]; then
  staging=$(mktemp -d /data/install.XXXXXX)
  trap 'rm -rf -- "$staging"' EXIT
  curl -fsSL --retry 2 --max-time 120 "https://codeload.github.com/mikecann/threadbear/tar.gz/$RUNNER_COMMIT" |
    tar -xz --strip-components=1 -C "$staging"
  (cd "$staging/runner" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  mv "$staging" "$release"
  trap - EXIT
fi
cd /data/work
exec node "$release/runner/src/main.ts"

#!/bin/bash
# On macOS, hide only the personal rules from the eval and its children.
# --ignore-user-config alone still picks up the login's global AGENTS.md.
set -euo pipefail
script="$(dirname "$0")/run.ts"
export THREADBEAR_HOME="$(mktemp -d)"
trap 'rmdir "$THREADBEAR_HOME" 2>/dev/null || true' EXIT
unset THREADBEAR_THREAD_KEY THREADBEAR_THREAD_ID
if [[ "$(uname)" == Darwin ]]; then
  profile=$(node --input-type=module <<'JS'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
console.log('(version 1)(allow default)');
for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) continue;
  for (const target of new Set([file, fs.realpathSync(file)])) {
    console.log('(deny file-read* (literal ' + JSON.stringify(target) + '))');
  }
}
JS
)
  /usr/bin/sandbox-exec -p "$profile" node "$script" "$@"
else
  node "$script" "$@"
fi

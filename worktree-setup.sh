#!/bin/bash
# Sets up a thread's own worktree of Threadbear (docs/thread-worktrees.md):
# node_modules for the repo root (the Convex functions), the runner and
# the mock runner. The runner runs it in
# the new worktree before the thread's first turn
# (.threadbear/patches/checks.ts); it's safe to run again.
#
# Where the main checkout has the same package-lock.json and has installed
# it, node_modules is a symlink to the main checkout's: a moment, rather
# than an npm ci of some 350 MB for every thread. The symlinks are
# gitignored (.gitignore's node_modules matches them). Otherwise, or if the
# main checkout has nothing installed, it's a real npm ci here.
#
# A thread that changes a package.json or package-lock.json replaces the
# link with its own install first: `rm runner/node_modules` (no trailing
# slash: that removes the link, not the main checkout's files), then
# `npm ci` there. Never npm install through the link.
set -euo pipefail

# THREADBARE_* was the old name for these variables: each stands in for its new name.
for v in $(compgen -e | grep '^THREADBARE_' || true); do n="THREADBEAR_${v#THREADBARE_}"; [ -n "${!n+x}" ] || export "$n=${!v}"; done
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Node: THREADBEAR_NODE, else the node on PATH, else nvm's newest
# Node 24 or newer, else Homebrew's (runner/scripts/find-node.sh).
. "$ROOT/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || exit 1
NPM="${THREADBEAR_NPM:-$(dirname "$NODE")/npm}"
[ -x "$NPM" ] || NPM="npm"

# The checkout with main checked out, from git's own list.
MAIN="$(git -C "$ROOT" worktree list --porcelain | awk '
  /^worktree / { path = substr($0, 10) }
  /^branch refs\/heads\/main$/ && !found { print path; found = 1 }
')"

# Brings the main checkout's install in `$1` up to its package-lock.json
# when it's behind (runner/src/main-installs.ts: npm ci of main's commit in
# the runner's data dir, swapped in; npm never runs in the checkout). tb
# land and scripts/sync-main.sh do the same after moving main; this covers
# anything else that moved it (a git pull by hand). A failure here gives
# this worktree an install of its own instead.
refresh_main() {
  THREADBEAR_NPM="$NPM" "$NODE" "$ROOT/runner/src/main-installs.ts" "$MAIN" "$1"
}
own_install() {
  echo "$1: npm ci (nothing matching in the main checkout to link to)"
  (cd "$ROOT/$1" && "$NPM" ci --no-audit --no-fund --loglevel=error)
}
real() { (cd "$1" 2>/dev/null && pwd -P); }

for dir in . runner mock-runner; do
  here="$ROOT/$dir"
  there="${MAIN:+$MAIN/$dir}"
  # A link to a folder that's gone (main's install removed) goes.
  if [ -L "$here/node_modules" ] && [ ! -e "$here/node_modules" ]; then rm "$here/node_modules"; fi
  linked="$( [ -L "$here/node_modules" ] && real "$here/node_modules" || true)"
  if [ -n "$linked" ] && [ -n "$there" ] && [ "$linked" = "$(real "$there/node_modules")" ]; then
    # Linked before main moved on: the link is the same, what it points at
    # may not be. With a lock of its own, it's the thread's to install.
    echo "$dir: node_modules is already linked to $there/node_modules"
    if cmp -s "$here/package-lock.json" "$there/package-lock.json" && ! refresh_main "$there"; then
      rm "$here/node_modules"
      own_install "$dir"
    fi
  elif [ -e "$here/node_modules" ] || [ -L "$here/node_modules" ]; then
    echo "$dir: node_modules is already there"
  elif [ -n "$there" ] && [ "$MAIN" != "$ROOT" ] && [ -d "$there/node_modules" ] && [ ! -L "$there/node_modules" ] \
    && cmp -s "$here/package-lock.json" "$there/package-lock.json" && refresh_main "$there"; then
    ln -s "$there/node_modules" "$here/node_modules"
    echo "$dir: node_modules linked to $there/node_modules"
  else
    own_install "$dir"
  fi
done

# Until the Swift app went (2 Dec 2026), this put its freeze in as git's
# pre-commit hook, in the shared .git/hooks. That hook falls back to main's
# copy of the script and lets the commit through without it, but says so on
# every commit, so it's taken out here. Only ours, by its marker: someone
# else's pre-commit hook is left alone.
hooks="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/hooks"
if [ -f "$hooks/pre-commit" ] && grep -q threadbear-swift-freeze "$hooks/pre-commit"; then
  rm -f "$hooks/pre-commit"
  echo "pre-commit: took out the old Swift app freeze hook"
fi

# A hand push of main to origin is refused by git's pre-push hook, and an
# agent's hand move of the local main by its reference-transaction and
# pre-rebase hooks (each file in scripts/git-hooks says why and what it lets
# through), which scripts/git-hooks/install.sh puts in the shared
# .git/hooks: one copy there serves the main checkout and every worktree.
if [ -f "$ROOT/scripts/git-hooks/install.sh" ]; then
  env -u THREADBEAR_HOOKS_FROM bash "$ROOT/scripts/git-hooks/install.sh"
fi

# docs/experiments.md merges line by line (.gitattributes' merge=lines,
# scripts/merge-lines.mjs), so a rebase in `tb land` neither conflicts on
# two threads' new experiments nor brings back one either side took out,
# as union merging did (17 Nov). Git's config is shared by every worktree,
# so this covers them all; rewritten each time, so it follows node moving.
# A relative script path, as git runs a merge driver from the worktree's
# top, and each worktree uses its own copy.
if [ -f "$ROOT/scripts/merge-lines.mjs" ]; then
  git -C "$ROOT" config merge.lines.name "one-line entries, in any order (scripts/merge-lines.mjs)"
  git -C "$ROOT" config merge.lines.driver "'$NODE' scripts/merge-lines.mjs %O %A %B"
fi
# eslint-suppressions.json merges by count the same way
# (scripts/merge-suppressions.mjs), so two landings that each fix or record
# lint problems don't stop each other on a text conflict.
if [ -f "$ROOT/scripts/merge-suppressions.mjs" ]; then
  git -C "$ROOT" config merge.suppressions.name "lint suppressions, by count (scripts/merge-suppressions.mjs)"
  git -C "$ROOT" config merge.suppressions.driver "'$NODE' scripts/merge-suppressions.mjs %O %A %B"
fi

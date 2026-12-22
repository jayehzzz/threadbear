#!/bin/bash
# threadbear-git-hooks-install
#
# Puts this repo's hooks into its shared .git/hooks, where they run for the
# main checkout and every worktree. Each says why at its top:
#
#   pre-push                refuses a hand push of main to origin
#   reference-transaction   refuses an agent moving main here by hand
#   pre-rebase              refuses an agent rebasing main itself
#
# worktree-setup.sh runs this for each new thread and borrow, and tb land
# and scripts/sync-main.sh run main's own copy of it after main moves, so a
# landed change to a hook is in place at once. It's safe to run again, and
# by hand:
#
#   scripts/git-hooks/install.sh             from any checkout of this repo
#   scripts/git-hooks/install.sh <checkout>  for that checkout's repo
#
# What goes in is main's committed copy of each hook (refs/heads/main), not
# the file in whichever checkout runs this. Main moves only by landing, so
# its copy is the checked one. A copy is made again whenever its bytes
# differ from the installed hook, whichever is "newer". It used to be the
# running checkout's file, with the number on its marker line saying which
# was newer, and that went wrong both ways: an older worktree with the same
# number and other bytes put its older hook back for every worktree (a
# council reproduced it), and a thread that edited a tracked hook and ran
# setup put its unlanded edit in the shared hook. The number stays on the
# marker line for the older copies of this script in older worktrees, which
# never replace a hook whose number is higher than theirs; here only the
# marker's presence counts, and nobody needs to raise the number.
#
# When main has no copy of a hook (a repo from before it was added), that
# hook is skipped, never taken from the checkout: the checkout's file would
# be one no landing has checked, perhaps a thread's work in progress. Only
# a repo with no main at all, where nothing is ever landed to read from,
# uses the checkout's own files, as this always did. THREADBEAR_HOOKS_FROM
# names a folder to take them from instead, for the tests' fixtures only:
# worktree-setup.sh and scripts/sync-main.sh clear it. After a landing,
# runner/src/main-hooks.ts puts main's hooks in by the same rules without
# running this. Main's blobs are read as committed, with no replace refs.
#
# A copy rather than a stub that runs a checkout's file at the time: what
# git runs is then only what was put there, not whatever a checkout's
# working tree holds at that moment, which any thread can edit.
#
# Only ours is ever replaced, and ours is a plain file whose second line is
# exactly the marker, `# threadbear-<hook> <number>`, nothing else. A hook
# that only mentions the name, or that calls scripts/git-hooks/<hook> as the
# note below tells its owner to, is someone else's (it was "the name
# anywhere in the file" at first, which would have overwritten both: Codex's
# review, 10 Dec 2026). A hook without the marker is never put in, as it
# could never be replaced. Someone else's hook is left alone, and so is a
# core.hooksPath of the owner's (git then reads no hook from .git/hooks), and
# a hooks folder or a hook that is a link: that's an arrangement of the
# owner's, perhaps a folder shared with other repos, and writing through it
# would put this hook in all of them. Each is said once, and noted beside
# the hooks so the next setup doesn't say it again.
#
# Not a lock: whoever can run this can write .git/hooks directly. It stops
# accidents, an old worktree or a thread's draft, not someone set on it.
set -euo pipefail

# Run from inside a git hook of another repo, git's own variables would
# point every git below at that repo, and the hooks would go there.
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_PREFIX GIT_NAMESPACE

if [ $# -gt 0 ]; then
  REPO="$1"
  OWN="$1/scripts/git-hooks"
else
  OWN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  REPO="$OWN"
fi
hooks="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)/hooks"
FROM="${THREADBEAR_HOOKS_FROM:-}"
# Read once, so every hook comes from the same commit even if main moves.
MAIN_AT=""
[ -n "$FROM" ] || MAIN_AT="$(git --no-replace-objects -C "$REPO" rev-parse -q --verify 'refs/heads/main^{commit}' 2>/dev/null || true)"

# The number on a marker line read from stdin, or nothing when its second
# line isn't one.
version() { sed -n "2s/^# $1 \([0-9][0-9]*\)\$/\1/p" 2>/dev/null || true; }

# source <hook>: prints the bytes that should be installed for it.
# has_source <hook>: whether there are any.
has_source() {
  if [ -n "$FROM" ]; then [ -f "$FROM/$1" ]
  elif [ -n "$MAIN_AT" ]; then [ "$(git --no-replace-objects -C "$REPO" cat-file -t "$MAIN_AT:scripts/git-hooks/$1" 2>/dev/null || true)" = blob ]
  else [ -f "$OWN/$1" ]
  fi
}
source_of() {
  if [ -n "$FROM" ]; then cat "$FROM/$1"
  elif [ -n "$MAIN_AT" ]; then git --no-replace-objects -C "$REPO" cat-file blob "$MAIN_AT:scripts/git-hooks/$1"
  else cat "$OWN/$1"
  fi
}

# install <hook> <what it refuses from here on> <what nothing here stops without it>
install() {
  local name="$1" does="$2" without="$3"
  local hook="$hooks/$name" marker="threadbear-$name"
  local note
  note="$(dirname "$hooks")/threadbear-$name-not-installed"
  has_source "$name" || return 0
  # Ours only: a hook with no marker could never be replaced afterwards.
  [ -n "$(source_of "$name" | version "$marker")" ] || return 0

  local why=""
  if [ -n "$(git -C "$REPO" config --get core.hooksPath || true)" ]; then
    why="git reads its hooks from core.hooksPath here, not .git/hooks"
  elif [ -L "$hooks" ]; then
    why="$hooks is a link to a folder of your own, and was left as it is"
  elif [ -L "$hook" ]; then
    why="$hook is a link of your own, and was left as it is"
  elif [ -e "$hook" ] && { [ ! -f "$hook" ] || [ -z "$(version "$marker" <"$hook")" ]; }; then
    why="$hook is someone else's, and was left as it is"
  fi
  if [ -n "$why" ]; then
    if [ ! -e "$note" ]; then
      echo "$name: not installed ($why). Main still lands only through tb land, but nothing here stops $without. To have that too, run scripts/git-hooks/$name from your own hook."
      : >"$note"
    fi
    return 0
  fi
  rm -f "$note"

  if ! source_of "$name" | cmp -s - "$hook"; then
    mkdir -p "$hooks"
    # Whole or not at all: git meanwhile runs the old one or the new.
    local tmp="$hook.new.$$"
    if ! source_of "$name" >"$tmp"; then
      rm -f "$tmp"
      echo "$name: couldn't read main's copy, so the installed hook was left as it is" >&2
      return 1
    fi
    chmod +x "$tmp"
    # Main moved since it was read: the landing or sync that moved it puts
    # in its own hooks, and this older copy mustn't go back over them. Only
    # over one that's there: a landing never adds one, so a first setup
    # still puts it in (it's brought up to date at the next landing).
    if [ -e "$hook" ] && [ -n "$MAIN_AT" ] && [ "$(git --no-replace-objects -C "$REPO" rev-parse -q --verify 'refs/heads/main^{commit}' 2>/dev/null || true)" != "$MAIN_AT" ]; then
      rm -f "$tmp"
      return 0
    fi
    mv -f "$tmp" "$hook"
    echo "$name: $does is refused from here on (scripts/git-hooks/$name); tb land is how main moves"
  elif [ ! -x "$hook" ]; then
    # Ours to the byte, with its run bit taken off: git was skipping it.
    chmod +x "$hook"
    echo "$name: $does is refused again (its run bit was off)"
  fi
}

install pre-push "a hand push of main to origin" "a hand push of it"
install reference-transaction "an agent moving main here by hand" "an agent moving it here by hand"
install pre-rebase "an agent rebasing main itself" "an agent rebasing it"

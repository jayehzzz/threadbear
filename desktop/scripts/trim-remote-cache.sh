#!/bin/bash
# Run by remote.sh on the host, from its gpui folder, under the host's lock and
# before it builds anything: gives disk back when the host is short, and refuses
# the run when it still is. The age limit below doesn't help when several
# checkouts are all in use, and these folders filled the cloud box on 9 Nov,
# which runs a runner too: its saves started failing (THREADBEAR-1R).
#
#   trim-remote-cache.sh <this checkout's key> [active target folder] [mark]
#   trim-remote-cache.sh - [held]
#
# Exit 3: too little disk left to build on. With - (scripts/check-remote.sh,
# finding the host short for a check of its own) there's no checkout of ours
# here: it only gives room back, and never refuses. "held": a check that has
# this host's check lock already, so it isn't waited for (its --on-host part,
# about to build Rust on a host that's short).
#
# "mark": only marks this checkout's own folders as used, before its copy, once
# any run from it still going here has stopped. It deletes nothing, so it needs
# none of the host's locks. Exit 4: a full trim, under them, has to come before
# the copy, and it says why.
#
# Exit 9, from either: this checkout's copy couldn't be marked to build again
# and may hold a stale build, so the run mustn't go on.
set -u
own="${1:?usage: trim-remote-cache.sh <key>|-}"
held=0
mark=0
if [ "$own" = - ]; then
  [ "${2:-}" != held ] || held=1
  active_target="target--"
else
  active_target="${2:-target-$own}"
  [ "${3:-}" != mark ] || mark=1
fi

# Under this, idle checkouts lose their target folders: room for a build from
# nothing (a debug target has reached 7 GiB) with some to spare.
TRIM_GIB=12
# Under these a run isn't started at all: it would take the last of the disk
# from whatever else runs on the host. A first build writes far more than one
# with a target to build on.
REFUSE_GIB=5
REFUSE_COLD_GIB=8
# Under this a checkout isn't even copied here before a trim. A copy is about
# 150 MiB, and a run already going fails if it ends with under 1 GiB free.
COPY_GIB=3
# A target with anything changed this recently is in use. Cargo writes as it
# compiles, and remote.sh touches .in-use inside it every minute of a run, so
# this also covers a run that's only driving a built binary.
BUSY_MINUTES=15
# At most this many checkouts keep a target here, however much room there is.
# Room is only looked at when a run starts, and on 12 Nov seven targets of 5
# to 7 GiB had grown between runs until Tinker Desk had 1.8 GiB left and no
# check could run there. Idle ones past this go, longest unused first.
MAX_TARGETS=4

free_gib() {
  local kb
  kb="$(df -Pk "${1:-.}" | awk 'NR==2 {print $4}')"
  case "$kb" in
    # A filesystem past its reserved blocks can report less than nothing.
    -[0123456789]*) echo 0; return ;;
    # A df we can't read says nothing: don't delete or refuse on it.
    ""|*[!0123456789]*) echo 999999; return ;;
  esac
  echo $((kb / 1048576))
}

# Whether anything in a folder changed lately. Look inside it, not at it: a
# checkout's own time only moves when rsync writes into it, and cargo working
# inside a folder doesn't change that folder's. A folder that isn't there isn't.
recent() {
  [ -n "$(find "$1" -mmin -"$BUSY_MINUTES" 2>/dev/null | head -1)" ]
}

# Removes a target folder and its checkout's copy if the host is short and
# nothing's using either. The copy counts too: a run touches it as it starts
# and rsync writes into it, before the run's marker in the target begins, so a
# long copy still looks in use (Codex's review, 12 Nov). With "always" they go
# even with room to spare (one past MAX_TARGETS).
evict() {
  [ "${2:-}" = always ] || [ "${2:-}" = old ] || [ "$(free_gib)" -lt "$TRIM_GIB" ] || return 0
  [ -d "$1" ] || return 0
  local key="${1#target}"
  key="${key#-}"
  local src=""
  [ -z "$key" ] || src="src-$key"
  # This source is active on perf-target, not its old normal target. Count
  # and evict that old target normally, while keeping the live source.
  [ "$key" != "$own" ] || [ "$active_target" != perf-target ] || src=""
  recent "$1" && return 0
  [ -n "$src" ] && recent "$src" && return 0
  if [ "${2:-}" = old ]; then
    echo "Removing $1, a whole build from before checkouts shared this host's build folders, which nothing has used lately." >&2
  elif [ "${2:-}" = always ]; then
    echo "More than $MAX_TARGETS build folders on this host, so removing $1, which nothing has used lately. Its checkout rebuilds next time it runs." >&2
  else
    echo "Short of disk on this host, so removing $1, which nothing has used lately. Its checkout rebuilds next time it runs." >&2
  fi
  # Both moved aside before either is deleted, as the deleting takes a while
  # and a run that starts in that time should find no folders rather than half
  # of one, and must never have its new copy deleted under it. The names stay
  # target-* and src-*, so ones left by a crash here go another time.
  local gone="target-gone-$$-${key:-shared}"
  mv "$1" "$gone" || return 0
  local src_gone=""
  # Looked at again once the target's gone: a run that started in between has
  # touched its copy (remote.sh does as it starts), and keeps it, building
  # from cold. A lock on the host would close the last instant too; a run that
  # loses that race fails its copy and works the next time (Codex, 12 Nov).
  if [ -n "$src" ] && [ -d "$src" ] && ! recent "$src" && mv "$src" "src-gone-$$-$key"; then src_gone="src-gone-$$-$key"; fi
  rm -rf "$gone" ${src_gone:+"$src_gone"}
  return 0
}

# Called by check-remote.sh (-) to make room while it picks a host, outside
# the host's locks: then it gives nothing back while a build, measurement or
# check holds them (scripts/perf-lock.pl's two), as deleting GBs would skew a
# measurement there (9c00a5ed). It holds the ones it takes until it's done, so
# none starts mid-trim. remote.sh's own trim already runs inside them.
if [ "$own" = - ]; then
  fd=5
  for lockfile in "$HOME/.cache/threadbear-perf.lock" "$HOME/.cache/threadbear-check/lock"; do
    [ -e "$lockfile" ] || continue
    [ "$held" = 0 ] || [ "$lockfile" != "$HOME/.cache/threadbear-check/lock" ] || continue
    eval "exec $fd>>\"\$lockfile\"" || exit 0
    if command -v flock >/dev/null 2>&1; then got=0; flock -n "$fd" && got=1
    else got=0; perl -e 'use Fcntl ":flock"; open(my $f, ">&=", $ARGV[0]) or exit 1; flock($f, LOCK_EX | LOCK_NB) or exit 1' "$fd" && got=1; fi
    if [ "$got" = 0 ]; then
      echo "A build, measurement or check is running on this host, so no build folders are given back now." >&2
      exit 0
    fi
    fd=$((fd + 1))
  done
fi

# lock_fd <fd> [now]: locks the file or folder open on it, waiting unless "now".
# The lock is the open file's, so it stays after the child that takes it. perl
# for macOS, which has no flock command.
lock_fd() {
  if command -v flock >/dev/null 2>&1; then flock ${2:+-n} "$1"
  else perl -e 'use Fcntl ":flock"; open(my $f, "<&=", $ARGV[0]) or die "trim: no lock: $!\n"; flock($f, $ARGV[1] ? LOCK_EX | LOCK_NB : LOCK_EX) or exit 1' "$1" "${2:-}"; fi
}

# A run whose ssh dropped has given up this checkout's turn on the Mac, but its
# command here may still be stopping: perf-lock.pl keeps the copy locked until
# it has. Before the trim's lock, so nobody else waits for it too.
if [ "$mark" = 1 ]; then
  mkdir -p "src-$own" 2>/dev/null
  if [ -d "src-$own" ]; then
    exec 6<"src-$own"
    lock_fd 6 now || {
      echo "Waiting for this checkout's last run on this host to finish stopping..." >&2
      lock_fd 6 || { echo "Couldn't lock this checkout's copy on this host." >&2; exit 1; }
    }
  fi
fi

# One trim at a time on a host, holding a lock (fd 8, so it goes when this
# does, however it ends) from before it decides a folder is idle until it's
# gone, and this checkout's own folders are marked used under the same lock.
# That closes the instant the second look in evict leaves: a run starting
# between another trim's look and its move. For "mark" it's the only thing that
# does, as that holds none of the host's locks. A remote.sh from before this
# lock still has that instant, and one from before 22 Dec 2026 applies its age
# limit outside it: mark's look at the copy's age, below, is for that. The
# lock is on this folder itself, not a file in it, so a disk too full to make a
# file still takes turns.
exec 8<.
lock_fd 8 || { echo "trim-remote-cache.sh: couldn't take the trim's lock." >&2; exit 1; }
if [ "$own" != - ]; then
  # Old enough for the age limit of a remote.sh from before 22 Dec 2026, which
  # may be deleting it right now, holding the host's lock but not this one. A
  # turn under the host's lock waits for that. Its rm makes the folder look new
  # as it goes, so that's looked for too, second, in case it starts in between.
  # Not needed once no checkout has a remote.sh that old.
  if [ "$mark" = 1 ] && { [ -n "$(find "src-$own" -maxdepth 0 -mtime +3 2>/dev/null)" ] \
    || ps -ww -A -o args= 2>/dev/null | grep "^rm -rf .*/src-$own\$" >/dev/null; }; then
    echo "This checkout's copy on this host hasn't been used for days, and another run may be clearing it out." >&2
    exit 4
  fi
  # This checkout's target from before the shared ones (cargo's own folders in
  # it) is a whole build, many GB, that nothing reads any more: it goes, and the
  # folder's left for the programs builds hand back. Not on a --perf run, whose
  # own target is perf-target and whose old one the perf threads may still want.
  if [ "$mark" = 0 ] && [ "$active_target" != perf-target ] \
    && [ -n "$(find "$active_target" -maxdepth 3 -name .fingerprint -type d 2>/dev/null | head -1)" ]; then
    rm -rf "$active_target"
  fi
  mkdir -p "src-$own" "$active_target" 2>/dev/null
  # A target with no .synced-by-content was built from copies made with rsync -a
  # (remote.sh), and may hold a build cargo wrongly calls fresh that a copy by
  # content would never fix, as nothing in it changes. Its sources are touched
  # once, so its own crates build again, and a run that can't do that doesn't go
  # on. Not node_modules, which is never copied, and many files to go through
  # beside someone's measurement. Any other failure here is let go (a marker not written, on a full disk,
  # just means touching them again next time).
  if [ ! -e "$active_target/.synced-by-content" ]; then
    if [ -d "src-$own" ] && ! find "src-$own" -name node_modules -prune -o -type f -exec touch -c {} +; then
      echo "Couldn't mark this checkout's copy on this host to build again, so it may hold a stale build. Not running." >&2
      exit 9
    fi
    touch "$active_target/.synced-by-content" 2>/dev/null
  fi
  # The target as well as the copy, because cargo working inside it doesn't
  # change its time, and a folder in daily use would otherwise look days old.
  touch "src-$own" "$active_target" 2>/dev/null
  if [ "$mark" = 1 ]; then
    [ "$(free_gib)" -lt "$COPY_GIB" ] || exit 0
    echo "This host has under $COPY_GIB GiB free, too little to copy a checkout onto." >&2
    exit 4
  fi

  # A checkout that hasn't been run for a few days gives its folders back: a
  # target is many GB and the machines are short of disk. The bare src and
  # target are from before each checkout had its own. The age limit goes by the
  # folder's own time, which a long run inside it doesn't move: one with
  # anything changed inside lately (a run's .in-use marker, perf-lock.pl's
  # heartbeat) stays (9c00a5ed, 13 Nov).
  find . -mindepth 1 -maxdepth 1 \( -name 'src-*' -o -name 'target-*' -o -name src -o -name target \) \
    -mtime +3 ! -name "src-$own" ! -name "$active_target" 2>/dev/null | while IFS= read -r d; do
    recent "$d" || rm -rf "$d"
  done
  # What runs that never tidied up left: their scripts and tools folders.
  find . -mindepth 1 -maxdepth 1 -name 'run-*' -mmin +720 -exec rm -rf {} + 2>/dev/null
fi

# Runs' temp files (TMPDIR for every remote.sh run) that nothing has touched for
# a couple of days: 19,000 of them on Tinker Desk, 12 Nov. SwiftPM's lock files
# are kept while the copy they're named for is here: one is reused by every
# Swift build in that copy, and only holding it open shows it's in use, not its
# time, so deleting it would let two builds each take a lock of their own.
if [ -d tmp ]; then
  find tmp -mindepth 1 -maxdepth 1 -mtime +2 2>/dev/null | while IFS= read -r f; do
    case "$f" in
      *.lock)
        k="${f#*_gpui_src-}"
        if [ "$k" != "$f" ]; then [ -e "src-${k%%_*}" ] && continue
        else case "$f" in *_gpui_src_*) [ -e src ] && continue ;; esac; fi ;;
    esac
    rm -rf "$f"
  done
fi

# Cargo target folders in the check folder itself (one up from here) that
# no script of ours makes: ones agents built into by hand, with a
# CARGO_TARGET_DIR of their own (kit-target, kx-target and the like, 13 GiB of
# them on the cloud box on 21 Nov, which nothing gave back). Told by cargo's
# CACHEDIR.TAG at the top. The check's own is a level down (build/), so it's
# never one. Idle ones go when that disk is short, longest unused first, and
# any nothing has touched for three days whatever the room. Idle is two
# hours here, not BUSY_MINUTES: nothing of ours marks these in use, and a
# long test run can leave its target untouched for a while (Codex's review).
# They're moved aside beside where they are, as gpui/ can be another disk
# (Tinker Desk's SSD), where a move would be a copy (Gemini's review).
STRAY_IDLE_MINUTES=$((3 * 24 * 60))
STRAY_BUSY_MINUTES=120
if [ "${PWD##*/}" = gpui ]; then
  find .. -mindepth 1 -maxdepth 1 -name 'stray-gone-*' -exec rm -rf {} + 2>/dev/null
  ls -dtr ../*/ 2>/dev/null | while IFS= read -r t; do
    t="${t%/}"
    name="${t##*/}"
    case "$name" in gpui|build|deps|mirror|runs|web-runtimes|*[!A-Za-z0-9._-]*) continue ;; esac
    [ -f "$t/CACHEDIR.TAG" ] && [ ! -L "$t" ] || continue
    [ -z "$(find "$t" -mmin -"$STRAY_BUSY_MINUTES" 2>/dev/null | head -1)" ] || continue
    if [ -n "$(find "$t" -mmin -"$STRAY_IDLE_MINUTES" 2>/dev/null | head -1)" ]; then
      [ "$(free_gib ..)" -lt "$TRIM_GIB" ] || continue
      echo "Short of disk on this host, so removing ~/.cache/threadbear-check/$name, a cargo build folder made by hand that nothing has used lately." >&2
    else
      echo "Removing ~/.cache/threadbear-check/$name, a cargo build folder made by hand that nothing has used for three days." >&2
    fi
    gone="../stray-gone-$$-$name"
    mv "$t" "$gone" && rm -rf "$gone"
  done
fi

# The one folder every checkout shared before they each got their own.
evict target
# Past the cap first, whatever the room: the newest MAX_TARGETS stay (this
# checkout's always among them), and of the rest, those idle go.
# This checkout's own counts as one of them whether or not it's built yet.
limit=$MAX_TARGETS
own_target=""
if [ "$own" != - ] && [ "$active_target" != perf-target ]; then
  own_target="target-$own"
  limit=$((MAX_TARGETS - 1))
fi
n=0
for t in $(ls -dt target-* 2>/dev/null); do
  case "$t" in target-gone-*|"$own_target") continue ;; esac
  n=$((n + 1))
  [ "$n" -le "$limit" ] || evict "$t" always
done
# A checkout's target with cargo's own folders in it is a whole build from
# before builds shared this host's few (shared-cargo/cargo), 1 to 9 GB that
# nothing from this remote.sh reads: idle ones go, whatever the room. A
# checkout still on an older remote.sh builds its own again next time.
for t in $(ls -d target-* 2>/dev/null); do
  case "$t" in target-gone-*|"target-$own") continue ;; esac
  [ -z "$(find "$t" -maxdepth 3 -name .fingerprint -type d 2>/dev/null | head -1)" ] || evict "$t" old
done
# Longest since a run first: remote.sh touches each target as a run starts.
# Names are target-<hex>, so the unquoted list is safe.
for t in $(ls -dtr target-* 2>/dev/null); do
  [ "$t" = "$own_target" ] || evict "$t"
done

# The shared targets builds take turns in (shared-cargo/cargo): one goes only
# when the host is too short to build even on a warm target, and no build
# holds it (its lock, taken here without waiting and held while it's moved
# aside). Last, and not just to get back to TRIM_GIB, as each is warm for
# every checkout: losing one makes the next builds cold, and wanting more
# room. Its copy of the source is small and stays.
for lockfile in $(ls shared-*.lock 2>/dev/null); do
  [ "$(free_gib)" -lt "$REFUSE_GIB" ] || break
  slot="${lockfile%.lock}"
  [ -d "$slot/target" ] || continue
  (
    exec 7>>"$lockfile"
    if command -v flock >/dev/null 2>&1; then flock -n 7 || exit 0
    else perl -e 'use Fcntl ":flock"; open(my $f, ">&=", 7) or exit 1; flock($f, LOCK_EX | LOCK_NB) or exit 1' || exit 0; fi
    echo "Short of disk on this host, so removing $slot/target, a shared build folder no build is using. The next build there starts from cold." >&2
    gone="target-gone-$$-$slot"
    mv "$slot/target" "$gone" && rm -rf "$gone"
  )
done

# A copy whose target has gone (deleted by hand, or by an older trim that left
# copies) is up to 2.4 GiB of node_modules nothing uses: a run makes its target
# before it copies anything. Not one with anything changed lately, in case
# it's mid-start.
for c in $(ls -d src-* 2>/dev/null); do
  [ "$c" != "src-$own" ] && [ ! -e "target-${c#src-}" ] || continue
  recent "$c" || rm -rf "$c"
done

[ "$own" != - ] || exit 0
need="$REFUSE_GIB"
# By size, not whether it's empty: a first build that died early leaves a
# folder with next to nothing to build on.
# A shared target counts: ordinary builds go there now, and a checkout's own
# holds only what they hand back. A --perf run's is its own.
# With more than one shared folder (a host that runs builds side by side,
# shared-cargo/cargo), this build may get a cold one while another build is
# in a warm one, so it counts as warm only when every one of them is.
# Added up only until it's enough: du read all of it, 700,000 files in a shared
# one on Tinker Desk (23 Dec 2026), before every run, with the host's lock held.
WARM_KB="${THREADBEAR_WARM_KB:-1048576}"
warm_kb() {
  [ -d "$1" ] && perl -MFile::Find -e 'my ($dir, $want) = @ARGV; my ($kb, %seen) = 0;
    find({ no_chdir => 1, wanted => sub { my @s = lstat $_ or return; -f _ or return;
      return if $s[3] > 1 && $seen{$s[1]}++; $kb += $s[12] / 2; exit 0 if $kb >= $want } }, $dir);
    exit 1' "$1" "$WARM_KB" 2>/dev/null # a build there may be removing files
}
# A checkout's own target only holds the programs builds hand back, which
# cargo builds nothing from; perf-target is a whole build of its own.
warm=0
if [ "$active_target" = perf-target ]; then warm_kb perf-target && warm=1
else
  slots="${THREADBEAR_REMOTE_SLOTS:-$(head -1 ../builds-at-once 2>/dev/null | tr -d ' ')}"
  case "$slots" in ""|*[!0123456789]*|0) slots=1 ;; esac
  warm=1
  for ((n = 1; n <= slots; n++)); do warm_kb "shared-$n/target" || { warm=0; break; }; done
fi
[ "$warm" = 1 ] || need="$REFUSE_COLD_GIB"
free="$(free_gib)"
if [ "$free" -lt "$need" ]; then
  echo "This host has only $free GiB free and this run wants $need, with every other build folder in use, so it won't start. Free some space there and run it again." >&2
  exit 3
fi

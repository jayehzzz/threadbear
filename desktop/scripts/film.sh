#!/bin/bash
# Films the GPUI app for a clip (the "Things that just make sense in
# Threadbear" X posts, the site's clips): the scripted app on the mock runner,
# on Tinker Desk's desktop, recorded at 2x. Run it from the M5; everything
# that shows a window happens on Tinker Desk, never here.
#
#   desktop/scripts/film.sh start [--turns FILE] [--fixtures DIR]... [--live-page FILE] [--mock-env K=V]... [--size 1240x820]
#                                 [--appearance dark|light] [--no-build]
#   desktop/scripts/film.sh do '<json>'...        (dev-app.sh's commands)
#   desktop/scripts/film.sh dump | shot <file.png> | log [--mock]
#   desktop/scripts/film.sh record <out.mov> [--seconds N] [--window ID]
#   desktop/scripts/film.sh cut                   (ends a recording)
#   desktop/scripts/film.sh relaunch              (the app quits and starts again on the same mock)
#   desktop/scripts/film.sh relaunch --arm        (then quit it yourself, ⌘W or ⌘Q, in a take)
#   desktop/scripts/film.sh relaunch --caught     (after that quit: the stage takes the new window)
#   desktop/scripts/film.sh stop
#
# start   builds the app with the scripted control on the host (remote.sh),
#         copies over what dev-app.sh needs and the turns file
#         (MOCK_SCRIPTED_TURNS, the mock's made-up replies), and starts
#         `dev-app.sh start --film --mock` there through Desk Runner: a normal
#         window, in front and drawing every frame, with no test-copy label,
#         at 1240x820 and dark unless told otherwise. Then the stage
#         (film/stage.m) makes a 2x virtual display, 1600x1000 points, and
#         centres the window on it, so the video is Retina-sharp: Tinker
#         Desk's own screen is 1080p at 1x. While it's up macOS shows only the
#         virtual display there (its own screen goes dark); it comes back at
#         stop. The window is on its own there, so nothing covers it (a
#         covered GPUI window gets no frames).
# record  records the window with site/scripts/record-window.swift
#         (ScreenCaptureKit, no cursor, at the window's pixel size: 2480x1640
#         for 1240x820) until `cut` or --seconds (default 120), then copies
#         the .mov back here. Run it in the background and drive the app
#         while it records:
#
#           desktop/scripts/film.sh start --turns turns.json
#           desktop/scripts/film.sh do '{"cmd":"open","id":"demo_tidy_imports"}'
#           desktop/scripts/film.sh record /tmp/take1.mov &
#           desktop/scripts/film.sh do '{"cmd":"type","text":"..."}' '{"cmd":"send"}'
#           desktop/scripts/film.sh cut; wait
#           desktop/scripts/film.sh stop
#
# The app keeps every other safety dev-app.sh gives it: the mock's own data
# folder, never the real one, and a pasteboard of its own. dev-app.sh's
# --film refuses to start without THREADBEAR_FILM_HOST=1, which only this
# sets, on the host. FILM_HOST picks another Mac (default tinker-desk, in Mike's copy only) and
# FILM_DIR the folder there (default /Volumes/TinkerSSD/threadbear-film, as
# Tinker Desk's own disk is nearly full). When Desk Runner can't open the SSD
# (an unanswered macOS prompt there, below) and FILM_DIR isn't set, start
# films from ~/threadbear-film on the host's own disk instead and says so.
# start remembers the folder it picked (film-dir in this checkout's git
# folder), so the other commands use it without FILM_DIR; FILM_DIR on any
# command still wins.
#
# While it's filming it holds the host's build-and-measurement lock (the one
# remote.sh's runs and checks take, film/hold.pl), so the stage never swaps
# the screen under another thread's --desk run. Other threads' builds and
# checks there wait meanwhile, so stop as soon as the takes are done. The
# app quits after 20 minutes with no command, which ends the stage and frees
# the lock too.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
# tinker-desk is Mike's own Mac: only his copy defaults to it. A fork's agent
# read the default and tried to ssh there (21 Nov 2026).
case "$(git -C "$root" remote get-url origin 2>/dev/null)" in
  *mikecann/threadbear*) host="${FILM_HOST:-tinker-desk}" ;;
  *) host="${FILM_HOST:-}" ;;
esac
key="$(printf '%s' "$root" | shasum | cut -c1-10)"
default_dir=/Volumes/TinkerSSD/threadbear-film
SSH=(ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -o BatchMode=yes)
# The folder start picked when it isn't the default: "<host> <folder>
# [fallback]" in this checkout's own git folder (each worktree has its own,
# as each has its own key), so do, shot, record, cut and stop find a take on
# the host's own disk without FILM_DIR (23 Nov: it had to go on every call).
state="$(git -C "$root" rev-parse --absolute-git-dir 2>/dev/null)/film-dir" || state=""
remembered() {
  local h d rest
  [ -n "$state" ] && [ -f "$state" ] || return 0
  read -r h d rest <"$state" || true
  [ "$h" != "$host" ] || printf '%s\n' "$d${rest:+ $rest}"
}
remember() {
  [ -n "$state" ] || return 0
  if [ "$1" = "$default_dir" ]; then rm -f "$state"; else printf '%s %s%s\n' "$host" "$1" "${2:+ $2}" >"$state"; fi
}
# Sets the take's folder there, and with it what every command there starts
# with: dev-app.sh's state in the account's own temp folder, named outright
# so ssh's commands and Desk Runner's agree (ssh has no TMPDIR, Desk Runner
# the per-user one; not the SSD, whose root any account can write to, which
# dev-app.sh refuses), the build film.sh made, and the turns.
use_dir() {
  base="$1/$key"
  env_there="cd $base/checkout && export TMPDIR=\$(getconf DARWIN_USER_TEMP_DIR) THREADBEAR_FILM_HOST=1 DEV_APP_IDLE_QUIT_SECONDS=1200 TB_GPUI_BIN=$base/bin/threadbear-gpui; [ ! -f $base/turns.json ] || export MOCK_SCRIPTED_TURNS=$base/turns.json; [ ! -f $base/live-page.html ] || export TB_MOCK_LIVE_PAGES=$base/live-page.html; [ ! -f $base/mock.env ] || . $base/mock.env"
}
q() { printf '%q ' "$@"; }
there() { "${SSH[@]}" "$host" "$env_there; $1"; }
desk() { "${SSH[@]}" "$host" "~/.local/bin/desk $(q "$env_there; $1")"; }
devapp() { there "desktop/scripts/dev-app.sh $(q "$@") --id film"; }
get_film_instance_field() (
  local field="$1" result errors fallback status=0 unsupported
  errors="$(mktemp -t film-instance)" || return 1
  trap 'rm -f -- "$errors"' EXIT
  unsupported="dev-app: unknown command instance-$field (--help lists them)"
  result="$(devapp "instance-$field" 2>"$errors")" || status=$?
  if [ "$status" -eq 0 ]; then
    cat "$errors" >&2
    printf '%s\n' "$result"
  elif [ "$status" -eq 1 ] && grep -Fxq -- "$unsupported" "$errors"; then
    grep -Fxv -- "$unsupported" "$errors" >&2 || true
    # An active take can still be running the old checkout. Its dev-app
    # already exports the helpers for the exact, account-owned state folder.
    fallback=". runner/scripts/find-node.sh && film_node=\$(threadbear_find_node) &&
      FILM_INSTANCE_FIELD=$(q "$field") \"\$film_node\" --input-type=module -e $(q '
        import { join } from "node:path";
        import { alive, CHECKOUT, readInstance, running, stateRoot } from "./desktop/scripts/dev-app.ts";
        const instance = readInstance("film");
        if (!instance || instance.checkout !== CHECKOUT || !running(instance)) process.exit(1);
        if (process.env.FILM_INSTANCE_FIELD === "dir") {
          console.log(join(stateRoot(), "film"));
        } else {
          if (!alive(instance.app, instance.appSince)) process.exit(1);
          console.log(instance.app);
        }
      ')"
    there "/bin/bash -c $(q "$fallback")"
  else
    cat "$errors" >&2
    return "$status"
  fi
)
format_film_app_pid_command() {
  printf 'sed -nE %s %s' "$(q 's/.*"app":([0-9]+).*/\1/p')" "$(q "$1/app.json")"
}
clear_failed_film_handoff() {
  # If --caught was called early, the old window and its armed relaunch
  # are still usable. Once it quits, these files refer to a dead window.
  there "if ! kill -0 $(q "$1") 2>/dev/null; then
    rm -f -- $(q "$base/stage.json" "$base/relaunch.pid" "$base/relaunch.old")
  fi" || true
}
die() { echo "film: $*" >&2; exit 1; }
lock_film_start() {
  local status=0 lock_file
  if [ -n "$state" ]; then
    lock_file="${state%/*}/film-start.lock"
  else
    lock_file="${XDG_CACHE_HOME:-$HOME/.cache}/threadbear/film-start/$key.lock"
    (umask 077 && mkdir -p "${lock_file%/*}") || die "couldn't make the folder for the start lock"
  fi
  # Perl locks the file descriptor inherited from Bash. Bash keeps it open
  # through the whole start, including any SSH retries. Stop needs no lock.
  exec 9>>"$lock_file" || die "couldn't open this checkout's start lock"
  perl -MFcntl=:flock -e '
    open(my $lock, ">&=9") or die "open inherited start lock: $!\n";
    exit 0 if flock($lock, LOCK_EX | LOCK_NB);
    exit 1 if $!{EWOULDBLOCK} || $!{EAGAIN};
    die "lock this checkout: $!\n";
  ' || status=$?
  case "$status" in
    0) ;;
    1) die "another start for this checkout is already running" ;;
    *) die "couldn't lock this checkout for filming" ;;
  esac
}
[ -n "$host" ] || die "set FILM_HOST to an ssh host of yours (a Mac with a screen to film on); tinker-desk is Mike's own"
# Check by opening a file. The SSD can still answer stat while macOS holds
# opens behind a removable-volume prompt. Test both actors before sourcing
# anything from the folder, and bound the open in each actor's own process.
probe_film_dir() {
  local probe status=0
  probe="$(q perl -MFile::Path=make_path -MFile::Temp=tempfile -e '
    $SIG{ALRM} = sub { die "timed out opening the film directory\n" };
    alarm 15;
    my ($dir) = @ARGV;
    make_path(map { "$dir/$_" } qw(bin rec fixtures));
    my ($file, $temp) = tempfile(".film-probe.XXXXXX", DIR => $dir, UNLINK => 1);
    close $file or die "close $temp: $!\n";
    unlink $temp or die "remove $temp: $!\n";
  ' -- "$1")"
  if [ "$2" = desk ]; then probe="~/.local/bin/desk $(q "$probe")"; fi
  # A Perl failure can itself return 255. Normalize the remote exit so SSH
  # can use 255 exclusively to say it could not run the command.
  "${SSH[@]}" "$host" "$probe || exit 1" >/dev/null 2>&1 || status=$?
  [ "$status" -ne 255 ] || die "lost the SSH connection to $host while checking $1"
  return "$status"
}
# Keep an executable already on the home disk if the SSD can't be read.
# Desk Runner may still be able to read it when SSH's own process can't.
copy_cached_film_bins() {
  local copy
  copy="$(q perl -MFile::Copy=copy -MFile::Temp=tempfile -e '
    $SIG{ALRM} = sub { die "timed out reading the cached film build\n" };
    alarm 15;
    my ($source_dir, $dest_dir) = @ARGV;
    for my $name (qw(threadbear-gpui threadbear-web-helper)) {
      my $source = "$source_dir/$name";
      my $dest = "$dest_dir/$name";
      my @source = stat $source;
      unless (@source) {
        next if $!{ENOENT};
        die "stat $source: $!\n";
      }
      next unless -f _ && -x _;
      my @dest = stat $dest;
      next if @dest && -f _ && -x _ && $dest[9] >= $source[9];

      my ($file, $temp) = tempfile("$name.XXXXXX", DIR => $dest_dir, UNLINK => 1);
      close $file or die "close $temp: $!\n";
      copy($source, $temp) or die "copy $source: $!\n";
      chmod($source[2] & 0777, $temp) or die "chmod $temp: $!\n";
      utime($source[8], $source[9], $temp) or die "utime $temp: $!\n";
      rename($temp, $dest) or die "replace $dest: $!\n";
    }
  ' -- "$1/bin" "$2/bin")"
  if [ "$3" = desk ]; then copy="~/.local/bin/desk $(q "$copy")"; fi
  "${SSH[@]}" "$host" "$copy"
}
has_cached_film_build() {
  local binary
  binary="$(q "$base/bin/threadbear-gpui")"
  "${SSH[@]}" "$host" "[ -f $binary ] && [ -x $binary ]"
}
# Check for a previous take without opening its checkout or its mock.env.
film_path_pattern() {
  printf '%s' "$base" | sed 's/[][\\.^$*+?(){}|]/\\&/g'
}
active_stage_check() {
  printf 'pgrep -f %s >/dev/null' "$(q "^$(film_path_pattern)/[s]tage ")"
}
active_take_check() {
  local path_pattern
  path_pattern="$(film_path_pattern)"
  printf '%s || pgrep -f %s >/dev/null || pgrep -f %s >/dev/null' \
    "$(active_stage_check)" \
    "$(q "^perl desktop/scripts/film/hold[.]pl $path_pattern ")" \
    "$(q "$path_pattern/checkout/desktop/scripts/[d]ev-app[.]ts supervise film$")"
}
has_active_take() {
  local status=0
  "${SSH[@]}" "$host" "$(active_take_check)" || status=$?
  [ "$status" -le 1 ] || die "couldn't check whether the previous take on $host was still running"
  return "$status"
}
# Who has the host's screen: with fast user switching another account's
# session can be on the console while ours sits behind it, and then the
# stage's virtual display comes up 0x0 (19 Nov: an ADEMark run's ademark
# session had it, and start failed only after the whole build). Empty when
# it's ours, otherwise why not.
console_not_ours() {
  local who
  # The window server's list of sessions, not /dev/console's owner: that
  # stays on the last user to log in after a fast switch away (19 Nov it
  # said mikeysee while ademark's session had the screen).
  who="$("${SSH[@]}" "$host" 'p=$(mktemp) && ioreg -n Root -d1 -a >"$p" && i=0 on= && while u=$(plutil -extract IOConsoleUsers.$i.kCGSSessionUserNameKey raw -o - "$p" 2>/dev/null); do [ "$(plutil -extract IOConsoleUsers.$i.kCGSSessionOnConsoleKey raw -o - "$p" 2>/dev/null)" != true ] || on=$u; i=$((i + 1)); done; rm -f "$p"; echo "${on:-loginwindow} $(id -un)"')" || { echo "couldn't ask $host who has its screen"; return; }
  set -- $who
  [ "${1:-}" != "${2:-}" ] || return 0
  case "${1:-}" in
    ademark) echo "$host's screen is on the ademark user's session (an ADEMark run?); film again when it's back on ${2:-}" ;;
    root|loginwindow|"") echo "$host is at the login window, so no session has its screen; film again once ${2:-} is logged in there and on screen" ;;
    *) echo "$host's screen is on the ${1} user's session, not ${2:-}'s; film again when it's back on ${2:-}" ;;
  esac
}

cmd="${1:-help}"
[ $# -eq 0 ] || shift
if [ "$cmd" = start ]; then lock_film_start; fi
read -r last_dir last_how <<<"$(remembered)" || true
use_dir "${FILM_DIR:-${last_dir:-$default_dir}}"
case "$cmd" in
  start)
    turns="" size=1240x820 appearance=dark build=1 fixtures=() fix_src=() live_page="" mock_env=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --turns) turns="$2"; shift 2 ;;
        --fixtures) fix_src+=("$2"); shift 2 ;;
        --size) size="$2"; shift 2 ;;
        --appearance) appearance="$2"; shift 2 ;;
        --no-build) build=0; shift ;;
        # A live page for the mock's demo_live_page thread (the livePages experiment).
        --live-page) live_page="$2"; shift 2 ;;
        # The mock's demo switches (TB_MOCK_RECIPES=1, TB_MOCK_NESTED=1...),
        # which the changelog's clips of an experiment need.
        --mock-env) [[ "$2" =~ ^[A-Z_][A-Z0-9_]*= ]] || die "--mock-env takes NAME=value"; mock_env+=("$2"); shift 2 ;;
        *) die "unknown start option $1" ;;
      esac
    done
    [ -z "$turns" ] || [ -f "$turns" ] || die "no turns file $turns"
    # Before anything slow: the stage needs our session on the screen.
    why="$(console_not_ours)"
    [ -z "$why" ] || die "$why"
    w="${size%x*}" h="${size#*x}"
    # The display has room round the window, so it's never pushed off an edge.
    stage_size="$(( w + 360 > 1600 ? w + 360 : 1600 ))x$(( h + 180 > 1000 ? h + 180 : 1000 ))"
    # FILM_DIR selects the new take. Stop the previous take in the directory
    # recorded by its own start, even when the new one goes somewhere else.
    use_dir "${last_dir:-$default_dir}"
    if "${SSH[@]}" "$host" "pgrep -f '/[[:xdigit:]]{10}/[s]tage [0-9]+ /' >/dev/null && ! $(active_stage_check)"; then
      die "another checkout is filming on $host (one at a time, as there's one stage)"
    fi
    # Stop a live take before taking the lock again. A leftover checkout by
    # itself never needs stopping, and may no longer be readable.
    if has_active_take; then
      probe_film_dir "$base" ssh || die "can't open the folder of the active take on $host: $base"
      # The stage can take up to a minute to make the display, find the
      # app's window and move it. Let the holder release the lock itself.
      "${SSH[@]}" "$host" "cd $base/checkout && export TMPDIR=\$(getconf DARWIN_USER_TEMP_DIR) && touch $base/stage.stop || exit
        desktop/scripts/dev-app.sh stop --id film >/dev/null 2>&1
        for i in \$(seq 1 130); do if ! ($(active_take_check)); then exit 0; fi; sleep 0.5; done
        exit 1" || die "the previous take on $host didn't stop"
    fi
    last_base="$base"
    last_active_check="$(active_take_check)"
    # Each take tries the SSD (or FILM_DIR) again, as the prompt may have
    # been answered since.
    use_dir "${FILM_DIR:-$default_dir}"
    # Desk Runner has to be able to open $base. On 19 Nov an unanswered
    # "would like to access files on a removable volume" prompt for another
    # app (bun, 18 Nov 19:23) had macOS hold every later removable-volume
    # request on Tinker Desk, Desk Runner's included, behind it, with the
    # screen asleep so nobody saw it, and start waited 20 minutes on a
    # hold.pl that never ran (23 Nov: ruby's). Checked first, so it fails in
    # seconds rather than after the build.
    how="" failed_probe=""
    if ! probe_film_dir "$base" ssh; then
      failed_probe=SSH
    elif ! probe_film_dir "$base" desk; then
      failed_probe="Desk Runner"
    fi
    if [ -n "$failed_probe" ]; then
      ssd_base="$base"
      why="$failed_probe on $host can't open $base (gave up after 15 seconds). Most likely macOS has an unanswered \"would like to access files on a removable volume\" prompt on its screen, for Desk Runner or any other app, and every later request for that disk waits behind it. See it with ssh $host '~/.local/bin/desk \"screencapture -x /tmp/s.png\"' and copy /tmp/s.png back, then answer it on $host."
      [ -z "${FILM_DIR:-}" ] || die "$why Or leave FILM_DIR out, and film.sh films from $host's own disk"
      # Its own disk is small (about 47 GB free on Tinker Desk): only the
      # binaries, the scripts and the takes go there, never cargo's target.
      home="$("${SSH[@]}" "$host" 'printf %s "$HOME"')"
      use_dir "$home/threadbear-film"
      probe_film_dir "$base" ssh && probe_film_dir "$base" desk || die "$why Its own disk's $base didn't open either"
      how=fallback
      if [ "$build" = 0 ]; then
        copy_first=ssh copy_other=desk
        if [ "$failed_probe" = SSH ]; then copy_first=desk copy_other=ssh; fi
        if ! copy_cached_film_bins "$ssd_base" "$base" "$copy_first" || ! has_cached_film_build; then
          copy_cached_film_bins "$ssd_base" "$base" "$copy_other" ||
            echo "film: couldn't refresh the cached build from $ssd_base, checking for one in $base" >&2
        fi
      fi
      echo "film: $why Meanwhile it films from $base on $host's own disk, and the other film.sh commands find it there." >&2
    elif [ "$last_how" = fallback ] && [ "$base" = "$default_dir/$key" ] && [ "$last_base" != "$base" ]; then
      # Back on the SSD: the copy on the small disk goes.
      "${SSH[@]}" "$host" "if ! ($last_active_check); then rm -rf -- $(q "$last_base"); fi"
    fi
    # A failed earlier start may have left markers even without a checkout.
    # Only clear them on the selected, tested disk, with one last active check.
    rc=0
    "${SSH[@]}" "$host" "if ($(active_take_check)); then exit 10; fi; rm -f -- $(q "$base/stage.stop" "$base/stage.json" "$base/locked" "$base/go")" || rc=$?
    case "$rc" in
      0) ;;
      10) die "another take for this checkout started on $host while checking $base" ;;
      *) die "couldn't prepare the take's stage files in $base on $host" ;;
    esac
    remember "${base%/"$key"}" "$how"
    [ "$build" = 1 ] || has_cached_film_build || die "no build in $base yet: film.sh start without --no-build"
    if [ "$build" = 1 ]; then
      echo "Building on $host..." >&2
      log="$(mktemp -t film-build)"
      if ! "$root/desktop/scripts/remote.sh" "$host" -- bash -c "cd desktop && nice cargo build -p threadbear-gpui --features automation && for b in threadbear-gpui threadbear-web-helper; do [ ! -f \"\$CARGO_TARGET_DIR/debug/\$b\" ] || { cp \"\$CARGO_TARGET_DIR/debug/\$b\" $base/bin/.\$b.new && mv $base/bin/.\$b.new $base/bin/\$b; }; done" >"$log" 2>&1; then
        tail -30 "$log" >&2
        die "the build failed; the whole log: $log"
      fi
      rm -f "$log"
    fi
    # What dev-app.sh needs there, and the recorder.
    (cd "$root" && rsync -rlpcR --delete -e "${SSH[*]}" --exclude node_modules \
      desktop/scripts scripts/perf-lock.pl runner/scripts/find-node.sh runner/src mock-runner site/scripts/record-window.swift "$host:$base/checkout/")
    "${SSH[@]}" "$host" "rm -f $base/live-page.html"
    if [ ${#mock_env[@]} -gt 0 ]; then printf 'export %q\n' "${mock_env[@]}" | "${SSH[@]}" "$host" "cat > $base/mock.env"; else "${SSH[@]}" "$host" "rm -f $base/mock.env"; fi
    [ -z "$live_page" ] || rsync -c -e "${SSH[*]}" "$live_page" "$host:$base/live-page.html"
    for f in "${fix_src[@]+"${fix_src[@]}"}"; do
      fixture="$base/fixtures/$(basename "$f")"
      rsync -rlpc --delete -e "${SSH[*]}" "${f%/}/" "$host:$fixture/"
      fixtures+=(--fixtures "$fixture")
    done
    if [ -n "$turns" ]; then scp -q "$turns" "$host:$base/turns.json"; else "${SSH[@]}" "$host" "rm -f $base/turns.json"; fi
    # The pictures a turns file's threads name (a review's options, paths
    # relative to the file), from a mockups folder beside it.
    if [ -n "$turns" ] && [ -d "$(dirname "$turns")/mockups" ]; then
      rsync -rlpc --delete -e "${SSH[*]}" "$(dirname "$turns")/mockups/" "$host:$base/mockups/"
    fi
    there "[ -d mock-runner/node_modules ] || (. runner/scripts/find-node.sh && n=\"\$(threadbear_find_node)\" && PATH=\"\${n%/*}:\$PATH\" npm ci --silent --prefix mock-runner)
      clang -fobjc-arc -O -framework AppKit -framework ApplicationServices -framework CoreGraphics -framework IOKit desktop/scripts/film/stage.m -o $base/stage"
    # The watchdog probes the gate even if hold.pl stalls before its first
    # instruction. On a fresh --no-build host the directory may not exist.
    there 'mkdir -p "$HOME/.cache/threadbear-check"' || die "could not prepare the build queue"
    there "rm -f -- $(q "$base/relaunch.old" "$base/relaunch.pid")" || die "couldn't clear the previous relaunch markers"
    # The host's build-and-measurement lock first (film/hold.pl), so the app's
    # window and the stage never land in another thread's --desk run.
    # Bash defers a signal trap while a foreground ssh is waiting. Wait on
    # its pid instead, so cancelling a queued take can tell the holder now.
    poll_pid=""
    cancel_film_start() {
      [ -z "$poll_pid" ] || kill "$poll_pid" 2>/dev/null || true
      "${SSH[@]}" -o ConnectTimeout=5 "$host" "touch $(q "$base/stage.stop")" </dev/null || true
    }
    trap cancel_film_start EXIT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    trap 'exit 130' INT
    desk "(perl desktop/scripts/film/hold.pl $base $base/stage $stage_size >$base/stage.log 2>&1 </dev/null &)"
    # Wait for hold.pl in one SSH session instead of polling over fresh
    # connections (4 per 5s tripped macOS sshd's connection limit, exit 255,
    # and falsely reported that hold.pl had stopped). Retry transient SSH
    # drops instead of abandoning hold.pl on the host.
    wait_tries=0
    while :; do
      rc=0
      "${SSH[@]}" "$host" "sh -s -- $(q "$base" "$host")" <<'EOF' &
set -eu
base="$1"
host="$2"
# Only the perl itself: the shell Desk Runner started it from has
# "hold.pl <base>" in its command line too, and stays if perl never runs.
pat="^perl desktop/scripts/film/hold.pl $base "
said=""
announced=0
free=0
until [ -f "$base/locked" ]; do
  if ! pgrep -f "$pat" >/dev/null; then
    # Brief grace in case the backgrounded subshell is still exec'ing perl,
    # or hold.pl wrote locked right as we checked.
    sleep 1
    [ -f "$base/locked" ] && exit 0
    if ! pgrep -f "$pat" >/dev/null; then
      [ ! -f "$base/stage.log" ] || cat "$base/stage.log" >&2 || true
      exit 10
    fi
  fi
  # Whether anyone holds the gate or locks (a moment's try for them, let go
  # at once): if nobody does, hold.pl should have had it already.
  # Free for 30 seconds while hold.pl hasn't said it has it: it's stuck
  # on something else (opening $base, say), not waiting its turn.
  if perl -MFcntl=:flock -e '
    for my $path (qw(threadbear-check/gate threadbear-perf.lock threadbear-check/lock)) {
      open(my $l, q(>>), "$ENV{HOME}/.cache/$path") or exit 1;
      flock($l, LOCK_EX|LOCK_NB) or exit 1;
      push @locks, $l;
    }
  '; then
    free=$((free + 1))
  else
    free=0
  fi
  [ -f "$base/locked" ] && exit 0
  if [ "$free" -ge 6 ]; then
    pkill -f "$pat" || true
    [ ! -f "$base/stage.log" ] || cat "$base/stage.log" >&2 || true
    exit 11
  fi
  if [ "$free" -eq 0 ]; then
    # No holder file when nobody holds the lock (or during a shared build,
    # whose note lives in .holder.build-*): sed's failure would end the
    # script silently under set -e.
    note=""
    for f in "$HOME/.cache/threadbear-perf.lock.holder" "$HOME"/.cache/threadbear-perf.lock.holder.build-*; do
      [ -f "$f" ] || continue
      line="$(sed -n 3p "$f" 2>/dev/null || true)"
      [ -n "$line" ] || continue
      note="${note:+$note; }$line"
    done
    if [ "$announced" -eq 0 ] || [ "$note" != "$said" ]; then
      printf "Waiting for %s's build-and-measurement lock, held by: %s\n" "$host" "${note:-someone}" >&2
      said="$note"
      announced=1
    fi
  fi
  sleep 5
done
EOF
      poll_pid=$!
      wait "$poll_pid" || rc=$?
      poll_pid=""
      case "$rc" in
        0) break ;;
        10) die "the lock holder stopped (above says why)" ;;
        11) die "hold.pl on $host hasn't taken the build-and-measurement lock in 30 seconds though nobody holds it, so it's stuck, not waiting (stopped it). Check Desk Runner can open $base: desk \"ls $base\" there should answer at once" ;;
        255)
          wait_tries=$((wait_tries + 1))
          [ "$wait_tries" -le 3 ] || die "lost ssh to $host while waiting for its build-and-measurement lock (hold.pl may still be running there; run film.sh stop to clean it up)"
          echo "film: ssh to $host dropped while waiting for the lock; reconnecting ($wait_tries/3)..." >&2
          sleep 5
          ;;
        *) die "waiting for $host's build-and-measurement lock failed (exit $rc)" ;;
      esac
    done
    if ! desk "desktop/scripts/dev-app.sh start --film --mock --id film --no-build --appearance $(q "$appearance") --size $(q "$size") ${fixtures[*]+${fixtures[*]}}"; then
      die "the app didn't start"
    fi
    if ! pid="$(get_film_instance_field pid)" || ! [[ "$pid" =~ ^[0-9]+$ ]]; then
      devapp stop >/dev/null 2>&1 || true
      die "couldn't find the app's pid"
    fi
    there "echo $pid > $base/go"
    trap - EXIT TERM HUP INT
    # Long enough for all the stage's own waits (making the display 20s, the
    # window on it 30s, moving it 10s), as an error line ends it at once.
    there "for i in \$(seq 1 375); do [ -f $base/stage.json ] && break; grep -q '^error' $base/stage.log && break; sleep 0.2; done; cat $base/stage.log"
    if ! there "[ -f $base/stage.json ]"; then
      there "desktop/scripts/dev-app.sh stop --id film >/dev/null 2>&1; touch $base/stage.stop"
      # Its own words, in the message itself: on 19 Nov all that showed was
      # "film", and the reason sat in stage.log on the host.
      said_log="$(there "grep -v '^[[:space:]]*\$' $base/stage.log 2>/dev/null | tail -5" || true)"
      why="$(console_not_ours)"
      die "the stage didn't come up.${said_log:+ The stage said:
$said_log}${why:+
$why.}
The whole log: $host:$base/stage.log"
    fi
    devapp do '{"cmd":"focus"}' >/dev/null
    # The real pointer to the stage's bottom right corner, off the window: left
    # where it was, it hovered a thread's row in every take (2 Dec). Scripted
    # clicks don't move it.
    there "printf 'import CoreGraphics\nCGWarpMouseCursorPosition(CGPoint(x: %s, y: %s))\n' $(( ${stage_size%x*} - 4 )) $(( ${stage_size#*x} - 4 )) > $base/park.swift"
    desk "swift $base/park.swift" || echo "film: couldn't move the pointer off the window; a row under it shows as hovered" >&2
    echo "Filming on $host: the app's up at $size $appearance on a 2x stage. Drive it with film.sh do, record with film.sh record."
    ;;
  do) devapp do "$@" ;;
  dump) devapp dump "$@" ;;
  log) devapp log "$@" ;;
  shot)
    out="${1:?shot needs a file}"
    devapp shot "$base/rec/shot.png" >/dev/null
    scp -q "$host:$base/rec/shot.png" "$out"
    echo "$out"
    ;;
  record)
    out="${1:?record needs a file, like take1.mov}"; shift
    seconds=120 win="" only=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --seconds) seconds="$2"; shift 2 ;;
        # Another of the app's windows (a review's: its number from
        # `do '{"cmd":"window","review":"<id>"}'`), alone, so the main
        # window doesn't cover it.
        --window) win="$2"; only=(--window-only); shift 2 ;;
        *) die "unknown record option $1" ;;
      esac
    done
    [ -n "$win" ] || win="$(there "cat $base/stage.json" | sed -E 's/.*"window":([0-9]+).*/\1/')"
    [[ "$win" =~ ^[0-9]+$ ]] || die "nothing to record: film.sh start first"
    there "rm -f $base/rec/take.mov $base/rec/take.mov.stop"
    desk "swift site/scripts/record-window.swift $win $base/rec/take.mov $(q "$seconds") ${only[*]+${only[*]}}"
    scp -q "$host:$base/rec/take.mov" "$out"
    echo "$out"
    ;;
  cut) there "touch $base/rec/take.mov.stop" ;;
  relaunch)
    # The app quits and starts again on the same mock (dev-app.sh rebuild
    # --no-build), its threads carrying on meanwhile, for a clip of a thread
    # picking up after a quit. The stage keeps its display for the new app
    # (relaunch.pid) and puts its window where the old one was; record again
    # afterwards, as a recording follows one window.
    # --arm is for a quit the take does itself (⌘W closing the window quits
    # the app, window_menu.rs): the supervisor starts it again instead of
    # ending the mock with it, and --caught then hands the new window to the
    # stage. Unarmed, a quit takes the mock and the stage down with the app.
    mode="${1:-}"
    if [ "$mode" = "--caught" ]; then
      if ! old="$(there "cat $(q "$base/relaunch.old") 2>/dev/null")" || ! [[ "$old" =~ ^[0-9]+$ ]]; then
        die "relaunch --arm first"
      fi
      trap 'clear_failed_film_handoff "$old"' EXIT
    fi
    instance_dir="$(get_film_instance_field dir)" || die "couldn't find the running film instance"
    if [ "$mode" = "--caught" ]; then
      read_app_pid="$(format_film_app_pid_command "$instance_dir")"
      there "for i in \$(seq 1 150); do
        p=\$($read_app_pid 2>/dev/null)
        if [ -n \"\$p\" ] && [ \"\$p\" != $old ] && [ -f $(q "$instance_dir/automation.json") ]; then exit 0; fi
        sleep 0.2
      done; exit 1" || die "the new app didn't become ready after the quit"
      # The supervisor's relaunch skips what dev-app.sh's start and rebuild
      # do once it's up (ready()): the look and the window size it was given.
      inst="$(there "cat $(q "$instance_dir/instance.json")")"
      look="$(sed -nE 's/.*"appearance": *"([a-z]+)".*/\1/p' <<<"$inst")"
      size="$(sed -nE 's/.*"size": *"([0-9]+)x([0-9]+)".*/\1 \2/p' <<<"$inst")"
      devapp do '{"cmd":"waitFor","ready":true,"timeout":30}' >/dev/null
      [ -z "$look" ] || devapp do "{\"cmd\":\"appearance\",\"mode\":\"$look\"}" >/dev/null
      [ -z "$size" ] || devapp do "{\"cmd\":\"resize\",\"w\":${size% *},\"h\":${size#* }}" >/dev/null
    else
      if ! old="$(get_film_instance_field pid)" || ! [[ "$old" =~ ^[0-9]+$ ]]; then
        die "couldn't find the app's pid"
      fi
      there "echo 0 > $base/relaunch.pid"
      if [ "$mode" = "--arm" ]; then
        there "echo $old > $base/relaunch.old; touch $(q "$instance_dir/relaunch")"
        exit 0
      fi
      trap 'clear_failed_film_handoff "$old"' EXIT
      there "desktop/scripts/dev-app.sh rebuild --no-build --id film" || { there "rm -f $base/relaunch.pid"; die "the app didn't start again"; }
    fi
    if ! pid="$(get_film_instance_field pid)" || ! [[ "$pid" =~ ^[0-9]+$ ]] || [ "$pid" = "$old" ]; then
      die "couldn't find the new app's pid"
    fi
    there "rm -f -- $(q "$base/relaunch.old" "$base/stage.json") && echo $pid > $base/relaunch.pid || exit; for i in \$(seq 1 375); do [ -f $base/stage.json ] && break; grep -q '^error' $base/stage.log && break; sleep 0.2; done; tail -2 $base/stage.log"
    there "[ -f $base/stage.json ]" || die "the stage didn't take the new window (film.sh stop, then start again)"
    trap - EXIT
    devapp do '{"cmd":"focus"}' >/dev/null
    ;;
  stop)
    # The stage goes when the app does, and the lock with it. Also clean up
    # an orphaned holder from an older checkout that cannot see stage.stop
    # while waiting for the lock.
    there "desktop/scripts/dev-app.sh stop --id film; [ ! -d $base ] || touch $base/stage.stop; for i in \$(seq 1 20); do pgrep -f '[t]hreadbear-film/$key/stage ' >/dev/null || break; sleep 0.5; done; if [ -f $base/locked ]; then for i in \$(seq 1 10); do pgrep -f '^perl desktop/scripts/film/hold.pl $base ' >/dev/null || break; sleep 0.2; done; fi; pkill -f '^perl desktop/scripts/film/hold.pl $base ' || true; rm -f $base/stage.stop $base/stage.json $base/locked $base/go; rm -rf $base/rec/*" || true
    ;;
  help|--help|-h) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed -E 's/^# ?//' ;;
  *) die "unknown command $cmd (--help lists them)" ;;
esac

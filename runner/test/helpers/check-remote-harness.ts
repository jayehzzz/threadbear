// scripts/check-remote.sh losing the race for a free check host. On 6 Nov
// an app check's copy took 22 minutes over a slow uplink, another check took
// Tinker Desk meanwhile, and the run deleted its finished copy and copied
// again. Now a lost race keeps the copy: after a slow copy it waits on that
// host, after a quick one it chooses again and only copies if it moves.
// Runs the real script from a temp checkout, with a fake ssh that answers
// the probe and the lock from files and runs everything else locally, and
// an rsync that copies to "host:path" as plain local paths.
// The fake hosts behind the check-remote tests, shared by the
// check-remote-*.test.ts files. It's one suite split across files because each
// test spawns the real script and waits for it, so in one file they ran one
// after another: 222 s of the unit suite's 227 s on Tinker Desk (9 Nov), with
// its other cores idle, and that was most of what every landing waited for.
import { after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir } from './tmp.ts';
import { testSkippedOnWindows } from './platform.ts';
import { copyCheckGitFiles } from './check-git-files.ts';

// scripts/check-remote.sh copies a checkout to another machine with ssh and
// rsync and names hosts with `hostname -s`: the check hosts are Macs and Linux.
export const test = testSkippedOnWindows("check-remote.sh runs checks on another machine over ssh and rsync, and Windows' hostname has no -s");

export const SCRIPT = path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'check-remote.sh');

// ssh: drops its -o options, takes the host, and answers the probe and
// the lock from files: a host's state file says free or busy, its "lose"
// file how many lock-without-waiting tries to refuse (75), each of which
// leaves the host busy, as another check has it. Each host's home is a
// folder under $FAKE, and everything else (mkdir, the copy from the
// mirror, rm -rf, find) really runs there. A run says whether its copy is there.
// rsync: drops -e and its command, takes host:path as path, and logs an
// upload to a host's mirror as that host's copy.
const FAKE_RSYNC = `#!/bin/bash
for arg in "$@"; do
  case "$arg" in *:/*) echo "$arg" >>"$FAKE/transfers.log" ;; esac
done
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -e) shift ;;
    *:/*) h="\${1%%:*}"; p="\${1#*:}"; case "$p" in */mirror/*) echo "$h" >>"$FAKE/copies.log"; [ -z "$RSYNC_PEEK" ] || bash -c "$RSYNC_PEEK" >>"$FAKE/rsync-peek"; [ "$RSYNC_FAILS_ON" != "$h" ] || { [ ! -f "$FAKE/$h/df-after" ] || cp "$FAKE/$h/df-after" "$FAKE/$h/df-out"; exit 11; } ;; esac; args+=("$p") ;;
    *) args+=("$1") ;;
  esac
  shift
done
exec /usr/bin/rsync "\${args[@]}"
`;

// date: the real one, but the seconds since 1970 moved on by $FAKE/clock-offset
// once something writes it, as after this Mac sleeps.
const FAKE_DATE = `#!/bin/bash
if [ "$1" = +%s ] && [ -f "$FAKE/clock-offset" ]; then echo $(( $(/bin/date +%s) + $(cat "$FAKE/clock-offset") )); else exec /bin/date "$@"; fi
`;

const FAKE_SSH = `#!/bin/bash
mux=0
while [ "$1" = -o ]; do echo "$2" >>"$FAKE/ssh-opts.log"; [ "$2" != ControlMaster=auto ] || mux=1; shift 2; done
host="$1"; shift
cmd="$*"
d="$FAKE/$host"
# Write each call to its own file so concurrent split_run ssh calls carrying
# multi-KB inlined scripts cannot interleave in a shared log.
set -C
while :; do
  f="$FAKE/ssh-log/$$-$RANDOM-$RANDOM"
  printf '%s %s\\n' "$host" "$cmd" >"$f" 2>/dev/null && break
  [ -d "$FAKE/ssh-log" ] || break
done
set +C
[ -d "$d" ] || exit 255
# The watch's ping: fails once the host's "dead" file is there.
if [ "$cmd" = true ]; then [ -f "$d/dead" ] && exit 255; exit 0; fi
# The last check's fresh connection: the same, with a marker, and a host's
# "login-124" file has its shell exit 124 after printing it.
if [ "$cmd" = "echo tb-answers" ]; then [ -f "$d/dead" ] && exit 255; echo tb-answers; [ ! -f "$d/login-124" ] || exit 124; exit 0; fi
run_copy() {
  # A host's "hang" file: it stops answering as the check starts.
  if [ -f "$d/hang" ]; then : >"$d/dead"; sleep 300; exit 0; fi
  # "stubborn": the same, but the hung check ignores SIGTERM.
  if [ -f "$d/stubborn" ]; then : >"$d/dead"; trap '' TERM; sleep 300; exit 0; fi
  # A host's "drop" file: the connection goes during the check (ssh's 255),
  # every time, or the number of times it says.
  if [ -f "$d/drop" ]; then
    n="$(cat "$d/drop")"
    if [ -z "$n" ] || [ "$n" -gt 0 ]; then
      [ -z "$n" ] || echo $((n - 1)) >"$d/drop"
      [ ! -f "$d/drop-dead" ] || : >"$d/dead"
      # "drop-sleeps": this Mac slept for 5.5 hours first (the clock jumps).
      [ ! -f "$d/drop-sleeps" ] || echo 20000 >"$FAKE/clock-offset"
      exit 255
    fi
  fi
  script="$(printf '%s' "$cmd" | grep -oE "$d/home/[^ \\\\']*/scripts/check-remote.sh" | head -1)"
  if [ -n "$script" ] && [ -f "$script" ] && [ -f "$(dirname "$script")/../.check-changed" ]; then
    # A host's "slow" file: the check takes that many seconds, its copy moved
    # out of runs/ meanwhile, as --on-host does once it has the lock.
    if [ -f "$d/slow" ]; then
      run="$(cd "$(dirname "$script")/.." && pwd)"
      mv "$run" "$run.started" || { echo "no copy on $host for: $cmd"; exit 1; }
      sleep "$(cat "$d/slow")"
      mv "$run.started" "$run"
    fi
    echo "ran on $host $1 from $script"
    [ -z "$PEEK" ] || (cd "$(dirname "$script")/.." && bash -c "$PEEK") >"$FAKE/peek"
    # A failed step's log path, as check.sh prints it there, and one that
    # only looks like it.
    if [ -n "$PRINT_LOG" ]; then
      id="$(printf '%s' "$cmd" | grep -oE 'runs/[0-9]+-[0-9]+-[0-9]+/' | head -1 | cut -d/ -f2)"
      b="$d/home/.cache/threadbear-check"
      echo "log at $b/tmp-$id/threadbear-check.Ab12/step.log"
      echo "near $d/home/Xcache/threadbear-check/tmp-$id/threadbear-check.Ab12/step.log"
    fi
    # A host's "says" file: what its check prints, as check.sh would; its
    # "exits" file: what the check exits with.
    [ ! -f "$d/says" ] || cat "$d/says"
    [ ! -f "$d/exits" ] || exit "$(cat "$d/exits")"
    # A host's "out-of-disk" file: its next that many checks fail, with the
    # lowest the disk went during each (the sampler's file) under 1 GiB.
    n="$(cat "$d/out-of-disk" 2>/dev/null || echo 0)"
    if [ "$n" -gt 0 ]; then
      echo $((n - 1)) >"$d/out-of-disk"
      id="$(printf '%s' "$cmd" | grep -oE 'runs/[0-9]+-[0-9]+-[0-9]+/' | head -1 | cut -d/ -f2)"
      mkdir -p "$d/home/.cache/threadbear-check/kept-$id"
      printf '%015d' 104857 >"$d/home/.cache/threadbear-check/kept-$id/min-free-kb"
      echo "FAIL  desktop app check       12s"
      echo 'To run only what failed again: --only "desktop app check"'
      exit 1
    fi
    # The check failing, and the disk as a host's "df-after" file has it then.
    if [ -n "$RUN_FAILS" ]; then
      [ ! -f "$d/df-after" ] || cp "$d/df-after" "$d/df-out"
      # What keep_logs wrote there, as it failed.
      if [ -n "$KEPT_KB$KEPT_EMPTY" ]; then
        id="$(printf '%s' "$cmd" | grep -oE 'runs/[0-9]+-[0-9]+-[0-9]+/' | head -1 | cut -d/ -f2)"
        mkdir -p "$d/home/.cache/threadbear-check/kept-$id"
        printf '%s' "$KEPT_KB" >"$d/home/.cache/threadbear-check/kept-$id/free-kb"
      fi
      exit 1
    fi
  else echo "no copy on $host for: $cmd"; exit 1; fi
}
# A host's "queue" file: a check waiting in line there waits for the number
# of seconds in it (another check, or a build, holding the lock).
wait_line() {
  [ -f "$d/queue" ] || return 0
  echo "$host waiting" >>"$FAKE/waits.log"
  sleep "$(cat "$d/queue")"
}
# The host's commands find a df that prints its "df-out" file; the real awk
# reads that, from the script's own command.
PATH="$d/bin:$PATH"
case "$cmd" in
  *"mkdir -p"*mirror*)
    # A host's "hang-copy" file: it stops answering during the copy.
    if [ -f "$d/hang-copy" ]; then : >"$d/dead"; sleep 300; exit 0; fi
    bash -c "$cmd" ;;
  *"uname -s"*)
    # A host's "probe-fails" file: it answers, but the probe's mkdir fails.
    [ ! -f "$d/probe-fails" ] || exit 1
    # "probe-255": the probe's connection fails as ssh's own 255, though a
    # fresh one (the ping) still gets in: every time, the number of times
    # the file says (a network not back yet as this Mac wakes), or "mux"
    # while it goes through the shared connection (one that's gone stale).
    if [ -f "$d/probe-255" ]; then
      n="$(cat "$d/probe-255")"
      case "$n" in
        "") exit 255 ;;
        mux) [ "$mux" = 0 ] || exit 255 ;;
        *) [ "$n" -le 0 ] || { echo $((n - 1)) >"$d/probe-255"; exit 255; } ;;
      esac
    fi
    # A host's "base" file says what folder it reports, if not its own.
    b="$d/home/.cache/threadbear-check"; [ -f "$d/base" ] && b="$(cat "$d/base")"
    # A host's "free-after" file: busy for that many more probes, then free.
    if [ -f "$d/free-after" ]; then
      n="$(cat "$d/free-after")"
      if [ "$n" -le 0 ]; then echo free >"$d/state"; else echo $((n - 1)) >"$d/free-after"; fi
    fi
    # A host's "os" file says what system it is, if not a Mac.
    printf '%s\\n%s\\n%s\\n' "$b" "$(cat "$d/os" 2>/dev/null || echo Darwin)" "$(cat "$d/state")"
    # What the probe runs after the lock's "fi && ", for real.
    (cd "$d/home" && bash -c "\${cmd##*fi && }") ;;
  # The check's turn (scripts/host-turn.sh, which host-turn.test.ts runs for
  # real): taken at once, 75 if another check got there first (the host's
  # "lose" file), or waited for. Which kind of turn goes in turns.log.
  *"/scripts/host-turn.sh' "*)
    turn="$(printf '%s' "$cmd" | grep -oE 'host-turn[.]sh. (first|after) (now|wait)' | head -1 | cut -d' ' -f2-)"
    echo "$host $turn" >>"$FAKE/turns.log"
    case "$turn" in
      "first now" | "after now")
        n="$(cat "$d/lose" 2>/dev/null || echo 0)"
        if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$d/lose"; [ ! -f "$d/df-after" ] || cp "$d/df-after" "$d/df-out"; [ -f "$d/looks-free" ] || echo busy >"$d/state"; exit 75; fi
        run_copy now ;;
      *) wait_line; run_copy "after waiting" ;;
    esac ;;
  # A host's "lose-ack" file: a withdrawal's rename happens, but its answer
  # never comes back.
  "mv '"*) bash -c "$cmd"; [ ! -f "$d/lose-ack" ] || sleep 30 ;;
  *) bash -c "$cmd" ;;
esac
`;

// looksFree: the probe still says free after each lost race (another check
// keeps grabbing it between the probe and the lock).
// This Mac's home for the run: short and under /tmp, so the ssh socket's
// folder fits (a socket's path is short), and never the real one. Its
// TMPDIR is a folder of the test's own, to see what's left there.
const homes: string[] = [];
after(() => homes.forEach((h) => fs.rmSync(h, { recursive: true, force: true })));
export function shortHome(): string {
  const h = fs.mkdtempSync('/tmp/tbcr-');
  homes.push(h);
  return h;
}

// df -Pk as each system prints it, the lines copied from Tinker Desk and the
// cloud box on 7 Nov, with the given KiB available.
const whole = (kb: number | string) => (typeof kb === 'number' ? Math.ceil(kb) : kb);
export const macDf = (kb: number | string) => `Filesystem   1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s5   482797652 383744568 ${whole(kb)}    84%    /System/Volumes/Data\n`;
export const linuxDf = (kb: number | string) => `Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/sda1         78397936 52179404  ${whole(kb)}      70% /\n`;
export const GiB = 1024 * 1024;

// df: what the host's df prints (plenty free, if not given). dfAfter: what it
// prints once a copy or a run has failed there. os: Linux, if not a Mac.
type Host = { state: string; lose?: number; looksFree?: boolean; base?: string; df?: string; dfAfter?: string; os?: string; hang?: boolean; hangCopy?: boolean; drop?: boolean; dropDead?: boolean; stubborn?: boolean; queue?: number; loseAck?: boolean; freeAfter?: number; slow?: number; outOfDisk?: number; says?: string; exits?: number };
export function setup(hosts: Record<string, Host>, opts: { home?: string } = {}) {
  const tmp = tmpDir('check-remote-');
  const home = opts.home ?? shortHome();
  const tmpdir = path.join(tmp, 'tmpdir');
  fs.mkdirSync(tmpdir);
  const fake = path.join(tmp, 'fake');
  const bin = path.join(tmp, 'bin');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(fake, 'ssh-log'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'rsync'), FAKE_RSYNC, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'date'), FAKE_DATE, { mode: 0o755 });
  for (const [h, s] of Object.entries(hosts)) {
    fs.mkdirSync(path.join(fake, h, 'home'), { recursive: true });
    fs.writeFileSync(path.join(fake, h, 'state'), s.state);
    if (s.lose) fs.writeFileSync(path.join(fake, h, 'lose'), String(s.lose));
    if (s.looksFree) fs.writeFileSync(path.join(fake, h, 'looks-free'), '');
    if (s.base !== undefined) fs.writeFileSync(path.join(fake, h, 'base'), s.base);
    if (s.os) fs.writeFileSync(path.join(fake, h, 'os'), s.os);
    if (s.hang) fs.writeFileSync(path.join(fake, h, 'hang'), '');
    if (s.stubborn) fs.writeFileSync(path.join(fake, h, 'stubborn'), '');
    if (s.drop) fs.writeFileSync(path.join(fake, h, 'drop'), '');
    if (s.dropDead) fs.writeFileSync(path.join(fake, h, 'drop-dead'), '');
    if (s.queue !== undefined) fs.writeFileSync(path.join(fake, h, 'queue'), String(s.queue));
    if (s.freeAfter !== undefined) fs.writeFileSync(path.join(fake, h, 'free-after'), String(s.freeAfter));
    if (s.loseAck) fs.writeFileSync(path.join(fake, h, 'lose-ack'), '');
    if (s.slow !== undefined) fs.writeFileSync(path.join(fake, h, 'slow'), String(s.slow));
    if (s.outOfDisk !== undefined) fs.writeFileSync(path.join(fake, h, 'out-of-disk'), String(s.outOfDisk));
    if (s.says !== undefined) fs.writeFileSync(path.join(fake, h, 'says'), s.says);
    if (s.exits !== undefined) fs.writeFileSync(path.join(fake, h, 'exits'), String(s.exits));
    if (s.hangCopy) fs.writeFileSync(path.join(fake, h, 'hang-copy'), '');
    if (s.dfAfter !== undefined) fs.writeFileSync(path.join(fake, h, 'df-after'), s.dfAfter);
    fs.writeFileSync(path.join(fake, h, 'df-out'), s.df ?? macDf(100 * GiB));
    fs.mkdirSync(path.join(fake, h, 'bin'));
    fs.writeFileSync(path.join(fake, h, 'bin', 'df'), `#!/bin/bash\n[ "$*" = "-Pk ." ] || exit 9\ncat "${path.join(fake, h, 'df-out')}"\n`, { mode: 0o755 });
  }
  fs.copyFileSync(SCRIPT, path.join(repo, 'scripts', 'check-remote.sh'));
  // What it runs the check under on the host (hangup-guard.sh).
  for (const f of ['remote-guard-lib.sh', 'hangup-guard.sh', 'host-turn.sh']) fs.copyFileSync(path.join(path.dirname(SCRIPT), f), path.join(repo, 'scripts', f));
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'fix-link-kinds.sh'), path.join(repo, 'scripts', 'fix-link-kinds.sh'));
  copyCheckGitFiles(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  return {
    fake,
    repo,
    home,
    tmpdir,
    // peek: a command run in the copy as its check starts, its output kept.
    // env: more for the script's environment (PRINT_LOG, RSYNC_PEEK).
    run(hostList: string, staySecs: number, peek = '', env: Record<string, string> = {}, flags: string[] = []) {
      const base: NodeJS.ProcessEnv = { ...process.env };
      delete base.XDG_CACHE_HOME;
      delete base.THREADBEAR_CHECK_PREFER;
      delete base.THREADBEAR_CHECK_GROUP;
      delete base.THREADBEAR_CHECK_FIRST;
      const r = spawnSync('bash', [path.join(repo, 'scripts', 'check-remote.sh'), hostList, '--quick', ...flags], {
        encoding: 'utf8',
        env: { ...base, HOME: home, TMPDIR: tmpdir, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, PEEK: peek, THREADBEAR_CHECK_STAY_SECS: String(staySecs), ...env },
      });
      const read = (f: string) => (fs.existsSync(path.join(fake, f)) ? fs.readFileSync(path.join(fake, f), 'utf8') : '');
      const readSsh = () => {
        const dir = path.join(fake, 'ssh-log');
        if (!fs.existsSync(dir)) return '';
        return fs
          .readdirSync(dir)
          .sort()
          .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
          .map((s) => (s.endsWith('\n') ? s : `${s}\n`))
          .join('');
      };
      // The copies left on each host afterwards.
      const left = (h: string) => {
        const runs = path.join(fake, h, 'home', '.cache', 'threadbear-check', 'runs');
        return fs.existsSync(runs) ? fs.readdirSync(runs) : [];
      };
      return { ...r, waits: read('waits.log'), turns: read('turns.log'), ssh: readSsh(), sshOpts: read('ssh-opts.log'), rsyncPeek: read('rsync-peek'), transfers: read('transfers.log').trim().split('\n').filter(Boolean), copies: read('copies.log').trim().split('\n').filter(Boolean), left, peek: read('peek') };
    },
  };
}

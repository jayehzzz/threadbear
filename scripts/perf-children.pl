#!/usr/bin/perl
# Detached apps/mock runners must not outlive a failed measurement worker.
# --child registers its own process group before exec; --reap runs the hangup
# guard and stops registered groups before returning to the lock holder.
use strict;
use warnings;
use Fcntl qw(:flock :DEFAULT);
use File::Path qw(remove_tree);
use File::Basename qw(dirname);
use FindBin;
use POSIX qw(dup2 WNOHANG);
use IPC::Open3;
use IO::Select;
use Symbol qw(gensym);
use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC);
use Time::Local qw(timegm);
$SIG{CHLD} = 'DEFAULT';

my ($mode, $dir) = splice @ARGV, 0, 2;
my $log = dirname($dir) . '/perf-cleanup.log';
my $last_note = time;
# Cleanup's own timings use a clock that clock steps don't move and, on
# macOS, that stops while the Mac sleeps (CLOCK_MONOTONIC there counts
# sleep), so a lid closed mid-cleanup doesn't count towards giving up.
my $awake_clock = eval { Time::HiRes::CLOCK_UPTIME_RAW() } // CLOCK_MONOTONIC;
$awake_clock = CLOCK_MONOTONIC unless clock_gettime($awake_clock) > 0;
sub awake_now { return clock_gettime($awake_clock); }
# Set once the workload has ended and cleanup begins (--reap).
my ($cleanup_started, $backoff);
sub cleanup_age {
    return defined($cleanup_started) ? awake_now() - $cleanup_started : 0;
}
# Every process cleanup has known, pid => start time, kept across scans so
# one ps listing that leaves a process out can't make it forget (or stop
# killing) it. %probe_seen: carriers the descriptor probe reported, even
# from output it didn't finish or a pid that snapshot didn't list, kept
# until ps can say when each started (then they join %ever_known).
my (%ever_known, %probe_seen);
# The pause between scans that couldn't finish. Each scan starts ps and lsof,
# and under load lsof times out, so a stuck cleanup scanning every 50 ms
# never caught up: on Seth's Mac 33 of them ran for hours at a load of 159
# (20 Nov). For the first 30 s of cleanup it's the caller's short pause, then
# it doubles from 1 s up to 30 s. The confirming scan once everything is
# gone, and a scan that made progress, reset it.
sub blocked_pause {
    my ($short) = @_;
    my $wait = $short;
    if (cleanup_age() >= 30) {
        $backoff = $backoff ? ($backoff >= 15 ? 30 : $backoff * 2) : 1;
        $wait = $backoff;
    }
    select(undef, undef, undef, $wait);
}
sub note_if_stuck {
    return if time - $last_note < 30;
    $last_note = time;
    if (sysopen(my $out, $log, O_WRONLY | O_CREAT | O_APPEND, 0600)) {
        print {$out} scalar(gmtime) . " UTC: $_[0]\n";
        close $out;
    }
}
# A process's identity is its pid and when it started. On Linux ps works
# lstart out as the kernel's boot time plus the process's age, and the boot
# time moves whenever the clock is stepped: WSL resyncing with Windows moved
# it 75 s in 15 minutes (17 Nov), so an anchor's lstart stopped matching its
# record, the anchor was killed as a stranger and the locks were kept for
# good. Seconds since boot don't move. Read the boot time either side of ps
# and try again if it moved meanwhile. macOS's lstart is fixed at fork.
my %month;
@month{qw(Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec)} = (0 .. 11);
sub boot_time {
    return 0 unless $^O eq 'linux';
    open(my $stat, '<', '/proc/stat') or return 0;
    while (<$stat>) { return $1 if /^btime\s+(\d+)/; }
    return 0;
}
sub since_boot {
    my ($lstart, $boot) = @_;
    return $lstart unless $boot &&
        $lstart =~ /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d+)$/ && exists $month{$1};
    my $at = eval { timegm($5, $4, $3, $2, $month{$1}, $6) };
    return defined($at) ? 'boot+' . ($at - $boot) : $lstart;
}
# Runs ps with these arguments and hands back its output lines, each row's
# trailing lstart already turned into since_boot. Undef if ps failed.
sub ps_rows {
    my @args = @_;
    local $ENV{LC_ALL} = 'C';
    local $ENV{TZ} = 'UTC';
    # Never settle for rows read while the boot time moved: one converted
    # with the wrong boot time is off by the step, and that mismatch is
    # what killed anchors. A step is a moment, so the next read is clean;
    # pause after a few in case the clock is being slewed in small steps.
    for (my $try = 1; ; $try++) {
        my $boot = boot_time();
        open(my $ps, '-|', 'ps', @args) or return undef;
        my @lines = <$ps>;
        return undef unless close $ps;
        if (boot_time() != $boot) {
            select(undef, undef, undef, 0.1) if $try >= 3;
            next;
        }
        for (@lines) {
            s/\s+$//;
            s/(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d+)$/since_boot($1, $boot)/e;
        }
        return \@lines;
    }
}
sub started {
    my ($pid) = @_;
    my $rows = ps_rows('-p', $pid, '-o', 'lstart=') or return '';
    my $time = join('', @$rows);
    $time =~ s/^\s+|\s+$//g;
    return $time;
}
# One process table for ancestry; descriptor ownership is checked separately.
sub snapshot {
    for (;;) {
        if (my $lines = ps_rows('-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart=')) {
            my %rows;
            for (@$lines) {
                next unless /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;
                $rows{$1} = { parent => $2, group => $3, uid => $4, state => $5, born => $6 };
            }
            return %rows if %rows;
        }
        note_if_stuck('ps unavailable while finding performance children; locks retained');
        blocked_pause(0.2);
    }
}
my %probe_children;
my $probe_limit = 2;
sub carriers {
    my ($proof, $rows) = @_;
    # This descriptor is a lease capability, not a path/word in argv. Its
    # inode stays reserved until all copies close, even after retirement.
    if ($^O eq 'linux') {
        my %found;
        opendir(my $proc, '/proc') or return (0, {});
        while (my $pid = readdir($proc)) {
            next unless $pid =~ /^\d+$/;
            my @process = stat("/proc/$pid");
            next unless @process && $process[4] == $<;
            my @s = stat("/proc/$pid/fd/197");
            $found{$pid} = 1 if @s && $s[0] == $proof->[0] && $s[1] == $proof->[1];
        }
        closedir $proc;
        return (1, \%found);
    }
    $^O eq 'darwin' or die "perf-children: unsupported cleanup host\n";
    for my $pid (keys %probe_children) {
        my $done = waitpid($pid, WNOHANG);
        if ($done != 0) { delete $probe_children{$pid}; }
        else { kill 'KILL', $pid; } # our unreaped direct child cannot be reused
    }
    return (0, {}) if %probe_children;
    {
        my ($in, $out, $err) = (undef, undef, gensym());
        my $pid = eval { open3($in, $out, $err, '/usr/sbin/lsof', '-nPwb', '-a',
            '-u', "$<", '-d', '197', '-FpfDi') };
        if ($pid) {
            close $in;
            my $input = IO::Select->new($out, $err);
            my ($data, $errors) = ('', '');
            my $output_fd = fileno($out);
            # Under load lsof can need more than 2 s; double the limit on a
            # timeout up to 10 s (and give it 10 s once cleanup has run for
            # 30 s) so a slow lsof finishes on the next try rather than being
            # killed every 2 s for 30 s straight.
            my $deadline = clock_gettime(CLOCK_MONOTONIC) + (cleanup_age() >= 30 ? 10 : $probe_limit);
            my $timed_out = 0;
            while ($input->count) {
                my $left = $deadline - clock_gettime(CLOCK_MONOTONIC);
                if ($left <= 0) { kill 'KILL', $pid; $errors .= 'timeout'; $timed_out = 1; last; }
                for my $fh ($input->can_read($left)) {
                    my $n = sysread($fh, my $chunk, 8192);
                    if (defined($n) && $n == 0) { $input->remove($fh); close $fh; next; }
                    next unless defined $n;
                    if (fileno($fh) == $output_fd) { $data .= $chunk; }
                    else { $errors .= $chunk; }
                }
            }
            close $_ for $input->handles;
            my $done = waitpid($pid, WNOHANG);
            # EOF on the output pipes is not proof that the probe exited.
            while ($done == 0 && !$timed_out && clock_gettime(CLOCK_MONOTONIC) < $deadline) {
                select(undef, undef, undef, 0.01);
                $done = waitpid($pid, WNOHANG);
            }
            # A carrier the probe did list is live work, even if the probe
            # then failed: keep it, so failing probes can't erase it.
            my (%found, $process, $device);
            for my $line (split /\n/, $data) {
                if ($line =~ /^p(\d+)$/) { $process = $1; $device = undef; }
                elsif ($line =~ /^D(0x[0-9a-f]+)$/i) { $device = hex($1); }
                elsif ($line =~ /^i(\d+)$/ && defined($device) && defined($process) &&
                    $device == $proof->[0] && $1 == $proof->[1]) {
                    $found{$process} = 1;
                }
            }
            $probe_seen{$_} = 1 for keys %found;
            if ($timed_out || $done == 0) { $probe_limit = $probe_limit < 5 ? $probe_limit * 2 : 10; }
            if ($done == 0) { kill 'KILL', $pid; $probe_children{$pid} = 1; return (0, {}); }
            my $status = $?;
            # lsof exits 1 without diagnostics when no descriptor matches.
            return (1, \%found) if ($status == 0 || $status == 256) && !length($errors);
        }
        note_if_stuck('descriptor probe unavailable while finding performance children; locks retained');
        return (0, {});
    }
}
sub held_groups {
    my ($rows, $anchors, $groups) = @_;
    return map { $_ => $anchors->{$_} } grep {
        my $a = $anchors->{$_};
        my $p = $rows->{$a->{pid}};
        my $leader = $rows->{$_};
        $p && $a->{leader} eq $groups->{$_} && $a->{pid} != $_ && $p->{uid} == $< && $p->{state} !~ /^Z/ &&
            $p->{group} == $_ && $p->{born} eq $a->{born} &&
            (!$leader || $leader->{born} eq $groups->{$_});
    } keys %$anchors;
}
sub anchor_matches {
    my ($anchor, $group) = @_;
    my $rows = ps_rows('-p', $anchor->{pid}, '-o', 'pgid=,uid=,stat=,lstart=') or return 0;
    my $row = $rows->[0] // '';
    return $row =~ /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/ &&
        $1 == $group && $2 == $< && $3 !~ /^Z/ && $4 eq $anchor->{born};
}
sub owned_processes {
    my ($rows, $groups, $known, $marked, $held) = @_;
    my %tree;
    for my $pid (keys %$rows) {
        next if $pid == $$;
        my $p = $rows->{$pid};
        $tree{$pid} = 1 if $marked->{$pid} || exists($held->{$p->{group}}) ||
            (exists($groups->{$pid}) && $p->{group} == $pid && $groups->{$pid} eq $p->{born}) ||
            (exists($known->{$pid}) && $known->{$pid} eq $p->{born});
    }
    my $added = 1;
    while ($added) {
        $added = 0;
        for my $pid (keys %$rows) {
            next if $pid == $$;
            next if $tree{$pid};
            my $parent = $rows->{$pid}->{parent};
            next unless $tree{$parent} && exists($rows->{$parent});
            # A failed/old ps row must not claim a reused parent's subtree.
            next unless started($parent) eq $rows->{$parent}->{born};
            $tree{$pid} = 1;
            $added = 1;
        }
    }
    return map { $_ => $rows->{$_}->{born} }
        grep { $_ != $$ && $rows->{$_}->{uid} == $< && $rows->{$_}->{state} !~ /^Z/ } keys %tree;
}

sub anchor_alone {
    my ($group) = @_;
    my $query = open(my $ps, '-|', 'ps', '-axo', 'pid=,pgid=,stat=') or return 0;
    my ($self, $others) = (0, 0);
    while (<$ps>) {
        next unless /^\s*(\d+)\s+(\d+)\s+(\S+)/ && $2 == $group && $3 !~ /^Z/;
        $self = 1 if $1 == $$;
        $others = 1 if $1 != $$ && $1 != $query;
    }
    return 0 unless close $ps;
    return $self && !$others;
}
sub retire_anchor {
    my ($dir, $group, $identity) = @_;
    # Use a private open description: fd197 must never acquire a flock.
    open(my $gate, '<', "$dir/state") or return 0;
    my @s = stat($gate);
    return 0 unless @s && $s[0] == $identity->[0] && $s[1] == $identity->[1];
    return 0 unless flock($gate, LOCK_SH | LOCK_NB);
    return 0 if !-d $dir || -e "$dir/gone";
    # Keep numeric records stable for callers that count registrations. The
    # tombstone only retires the leader generation recorded by this anchor.
    return rename("$dir/anchor-$group", "$dir/retired-$group");
}
sub start_anchor {
    my ($dir, $state, $leader_born) = @_;
    seek($state, 0, 0) or die "perf-children: guardian identity: $!\n";
    chomp(my $guardian = <$state> // '');
    chomp(my $born = <$state> // '');
    # Old/direct --child callers may have an empty registry state file.
    return unless $guardian =~ /^\d+$/ && length($born);
    my $group = $$;
    if (open(my $record, '<', "$dir/anchor-$group")) {
        chomp(my $pid = <$record> // '');
        chomp(my $time = <$record> // '');
        chomp(my $leader = <$record> // '');
        close $record;
        return if $pid =~ /^\d+$/ && $leader eq $leader_born &&
            anchor_matches({ pid => $pid, born => $time }, $group);
    }
    my @s = stat($state);
    exit 129 unless @s;
    my $identity = [@s[0, 1]];
    pipe(my $ready_r, my $ready_w) or die "perf-children: anchor pipe: $!\n";
    my $intermediate = fork() // die "perf-children: anchor fork: $!\n";
    if ($intermediate) {
        close $ready_w;
        my $n = sysread($ready_r, my $ready, 1);
        close $ready_r;
        my $done = waitpid($intermediate, 0);
        my $status = $?;
        exit 129 unless $done == $intermediate && $status == 0 && defined($n) && $n == 1 && $ready eq '1';
        return;
    }
    close $ready_r;
    # It must not be in the guard's descendant tree, and the actual command
    # must inherit neither an unexpected child nor a zombie to wait for.
    my $anchor = fork();
    exit 129 unless defined $anchor;
    exit 0 if $anchor;
    $SIG{TERM} = $SIG{HUP} = $SIG{INT} = $SIG{PIPE} = 'IGNORE';
    open(STDIN, '<', '/dev/null');
    open(STDOUT, '>', '/dev/null');
    open(STDERR, '>', '/dev/null');
    # Never hold a command's output pipes, host locks, or an app-looking argv.
    POSIX::close(198); POSIX::close(199); POSIX::close(200);
    $0 = "threadbear-perf-anchor $group";
    @ARGV = ();
    my $time = started($$);
    exit 129 unless length($time);
    open(my $record, '>', "$dir/anchor-$group") or exit 129;
    print {$record} "$$\n$time\n$leader_born";
    close $record or exit 129;
    # The anchor keeps the original PGID reserved, even if Node drops fd197
    # in its children and then dies. It never leaves this group or execs.
    close $state;
    print {$ready_w} '1';
    close $ready_w;
    my $check_at = time + 30;
    my $group_check_at = 0;
    while (kill(0, $guardian)) {
        sleep 1;
        if (!kill(0, $group) && time >= $group_check_at) {
            if (anchor_alone($group)) {
                select(undef, undef, undef, 0.15);
                last if anchor_alone($group) && retire_anchor($dir, $group, $identity);
            }
            # When retirement already owns EX, stay alive to pin the group
            # until its cached registration has been consumed by cleanup.
            $group_check_at = time + 2;
        }
        if (time >= $check_at) {
            my $now = started($guardian);
            last if length($now) && $now ne $born;
            $check_at = time + 30;
        }
    }
    exit 0;
}
sub kill_owned {
    my ($owned, $rows, $groups, $anchors) = @_;
    $anchors //= {};
    # Leaves first. No inferred group signals: a child's group may include
    # processes that did not come from this lease.
    my %left = %$owned;
    while (%left) {
        my %parents = map { $rows->{$_}->{parent} => 1 } keys %left;
        my @leaves = grep { !$parents{$_} } keys %left;
        @leaves = keys %left unless @leaves;
        for my $pid (@leaves) {
            kill 'KILL', $pid if !$anchors->{$pid} && !exists($groups->{$rows->{$pid}->{group}}) &&
                started($pid) eq $left{$pid};
            delete $left{$pid};
        }
    }
}
sub collect_owned {
    my ($proof, $groups, $anchors, $known) = @_;
    my %rows = snapshot();
    my ($ok, $marked) = carriers($proof, \%rows);
    my %held = held_groups(\%rows, $anchors, $groups);
    my %owned = owned_processes(\%rows, $groups, $known, $marked, \%held);
    my $raced = grep { !exists($rows{$_}) } keys %$marked;
    my %active = map { $_->{group} => 1 }
        grep { $_->{uid} == $< && $_->{state} !~ /^Z/ } values %rows;
    my @uncertain = grep {
        my $leader = $rows{$_};
        $active{$_} && !exists($held{$_}) && (!$leader ||
            ($leader->{born} eq $groups->{$_} && ($leader->{state} =~ /^Z/ || $leader->{uid} != $<)));
    } keys %$groups;
    # If an anchor was killed alone, don't guess whether its leaderless group
    # is still ours or was reused. Neither signal it nor declare it quiet.
    note_if_stuck('unproven registered groups ' . join(',', @uncertain) . '; locks retained') if @uncertain;
    # $probed: the descriptor probe worked and found this reaper itself.
    # $raced: it also found a carrier this snapshot didn't list, which is
    # live work, not a failure to see.
    $probe_seen{$_} = 1 for keys %$marked;
    delete $probe_seen{$$};
    for my $pid (keys %probe_seen) {
        my $born = exists($rows{$pid}) ? $rows{$pid}->{born} : started($pid);
        if (length($born // '')) { $ever_known{$pid} = $born; delete $probe_seen{$pid}; }
        elsif (!kill(0, $pid)) { delete $probe_seen{$pid}; }
    }
    my $probed = $ok && $marked->{$$};
    return (\%rows, \%owned, \%held, $probed && !$raced && !@uncertain, $probed, \@uncertain, $raced);
}

if ($mode eq '--child') {
    # Shared while registering; cleanup marks the run gone under an exclusive
    # lock. A late child either registers before that or exits before exec.
    open(my $state, '<', "$dir/state") or exit 129;
    flock($state, LOCK_SH) or die "perf-children: registration lock: $!\n";
    exit 129 if -e "$dir/gone";
    die "perf-children: child must lead its own group\n" unless getpgrp(0) == $$;
    my $time = started($$);
    die "perf-children: can't identify child\n" unless length $time;
    unlink("$dir/retired-$$") or exit 129 if -e "$dir/retired-$$";
    open(my $record, '>', "$dir/$$") or exit 129;
    print {$record} $time;
    close $record or die "perf-children: record: $!\n";
    # A separate, unlocked open file description: keeping the registration's
    # flock alive here would deadlock retirement. dup2 clears close-on-exec.
    open(my $proof, '<', "$dir/state") or exit 129;
    my $source = fileno($proof);
    dup2($source, 197) >= 0 or die "perf-children: proof descriptor: $!\n";
    if ($source != 197) { close $proof; open($proof, '<&=', 197) or die $!; }
    fcntl($proof, F_SETFD, 0) or die "perf-children: inherit proof: $!\n";
    start_anchor($dir, $state, $time);
    close $state;
    exec { $ARGV[0] } @ARGV or die "perf-children: exec: $!\n";
}
$mode eq '--reap' or die "perf-children: unknown mode\n";
$SIG{PIPE} = 'IGNORE';
# Written before any workload starts; readers use it only to make their
# anchor exit if this reaper dies. The inode and registration gate stay put.
open(my $owner, '>', "$dir/state") or die "perf-children: guardian: $!\n";
my $born = started($$);
die "perf-children: can't identify guardian\n" unless length($born);
print {$owner} "$$\n$born\n";
close $owner or die "perf-children: guardian record: $!\n";
my $guard = fork() // die "perf-children: fork: $!\n";
if (!$guard) {
    $SIG{PIPE} = 'DEFAULT';
    exec '/bin/bash', "$FindBin::Bin/hangup-guard.sh", @ARGV;
    die "perf-children: guard: $!\n";
}
waitpid($guard, 0);
my $status = $?;
$cleanup_started = awake_now();
# How long cleanup may go on when the only thing stopping it is that lsof
# can't confirm the work is gone (below). Seconds; 0 means never give up.
my $limit = $ENV{THREADBEAR_PERF_REAP_LIMIT} // '';
my $give_up_after = $limit =~ /\A\d+\z/ ? 0 + $limit : 600;
# From here this process starts only ps and lsof, and they mustn't inherit
# the host locks (fds 198-200, from perf-lock.pl): a probe that was killed
# but hasn't exited yet would hold them after this reaper had gone. The
# handles stay open for the life of the process: closing one would unlock.
my @lock_handles;
for my $fd (198 .. 200) {
    my $handle;
    next unless open($handle, '>>&=', $fd) || open($handle, '<&=', $fd);
    my $flags = fcntl($handle, F_GETFD, 0);
    fcntl($handle, F_SETFD, ($flags || 0) | FD_CLOEXEC) if defined $flags;
    push @lock_handles, $handle;
}
# From here cleanup must survive the caller's stdout/stderr having gone.
open(STDERR, '>', '/dev/null');
open(my $state, '<', "$dir/state") or die "perf-children: no registry\n";
flock($state, LOCK_EX) or die "perf-children: cleanup lock\n";
open(my $gone, '>', "$dir/gone") or die "perf-children: mark gone\n";
close $gone;
# Retire the public name atomically before removing anything. A late child
# holding the old state fd can never recreate a record after the scan.
my $retired = "$dir.reaping";
my $renamed = rename($dir, $retired);
$dir = $retired if $renamed;
opendir(my $entries, $dir) or die "perf-children: registry\n";
my (%groups, %anchors, %retired_groups);
while (my $pid = readdir($entries)) {
    if ($pid =~ /^(anchor|retired)-(\d+)$/) {
        my ($kind, $group) = ($1, $2);
        open(my $record, '<', "$dir/$pid") or next;
        chomp(my $anchor = <$record> // '');
        chomp(my $time = <$record> // '');
        chomp(my $leader = <$record> // '');
        close $record;
        if ($anchor =~ /^\d+$/ && length($time) && length($leader)) {
            if ($kind eq 'retired') { $retired_groups{$group} = $leader; }
            else { $anchors{$group} = { pid => $anchor, born => $time, leader => $leader }; }
        }
        next;
    }
    next unless $pid =~ /^\d+$/;
    open(my $record, '<', "$dir/$pid") or next;
    my $time = do { local $/; <$record> } // '';
    close $record;
    $groups{$pid} = $time;
}
closedir $entries;
delete $groups{$_} for grep { exists($groups{$_}) && $groups{$_} eq $retired_groups{$_} } keys %retired_groups;
delete $anchors{$_} for grep { !exists($groups{$_}) } keys %anchors;

# The file identity is stable across rename, and cannot be reused while an
# inherited descriptor remains open. It carries no host-lock ownership.
my @proof_stat;
while (!(@proof_stat = stat($state))) {
    note_if_stuck('registry identity unavailable; locks retained');
    blocked_pause(0.2);
}
my $marker = [@proof_stat[0, 1]];
my $control;
for (;;) {
    if (open($control, '<', "$dir/state")) {
        my @s = stat($control);
        if (@s && $s[0] == $marker->[0] && $s[1] == $marker->[1]) {
            my $source = fileno($control);
            if (dup2($source, 197) >= 0) {
                my $opened = $source == 197;
                if (!$opened) { close $control; $opened = open($control, '<&=', 197); }
                last if $opened && fcntl($control, F_SETFD, FD_CLOEXEC);
            }
        }
        close $control if defined(fileno($control));
    }
    note_if_stuck('descriptor positive control unavailable; locks retained');
    blocked_pause(0.2);
}
# This unlocked, close-on-exec copy is a positive control for every scan.
# Query children never inherit it, and it is excluded before ancestry walks.
close $state;
my %known;
my $quiet = 0;
my $deadline;
my ($blocked_since, $last_failure);
my $failed_probes = 0;
my %last_known;
my $last_ending = '';
for (my $pass = 0; ; $pass++) {
    my ($rows, $owned, $held, $complete) = collect_owned($marker, \%groups, \%anchors, \%ever_known);
    %known = %$owned;
    $ever_known{$_} = $known{$_} for keys %known;
    my %anchor_pids = map { $_->{pid} => 1 } values %$held;
    kill_owned(\%known, $rows, \%groups, \%anchor_pids);
    # Registered apps/mock runners still get their graceful TERM interval:
    # 5 s, or THREADBEAR_STOP_GRACE_SECS for tests (as hangup-guard.sh), whose
    # stand-ins ignore TERM on purpose.
    if ($pass == 0) {
        for my $pid (keys %known) {
            kill 'TERM', $pid if !$anchor_pids{$pid} && exists($groups{$rows->{$pid}->{group}}) &&
                started($pid) eq $known{$pid};
        }
        my $grace = ($ENV{THREADBEAR_STOP_GRACE_SECS} // '') =~ /\A[1-9][0-9]?\z/ ? 0 + $ENV{THREADBEAR_STOP_GRACE_SECS} : 5;
        $deadline = clock_gettime(CLOCK_MONOTONIC) + $grace;
    }
    last unless grep { !$anchor_pids{$_} } keys %known;
    last if clock_gettime(CLOCK_MONOTONIC) >= $deadline;
    select(undef, undef, undef, 0.2);
}
# A live recorded anchor pins its original PGID, so the final group KILL
# catches forks even when Node closes fd197 in children. Never infer group
# ownership merely from a missing leader. Other sessions require proof or
# captured ancestry. Keep the locks until group KILLs are observed to stop.
my %ending;
for (;;) {
    my ($rows, $owned, $held, $complete, $probed, $uncertain, $raced) = collect_owned($marker, \%groups, \%anchors, \%ever_known);
    %known = %$owned;
    $ever_known{$_} = $known{$_} for keys %known;
    my %anchor_pids = map { $_->{pid} => 1 } values %$held;
    kill_owned(\%known, $rows, \%groups, \%anchor_pids);
    for my $group (keys %$held) {
        my $anchor = $held->{$group};
        next unless anchor_matches($anchor, $group);
        $ending{$group} = $groups{$group} if kill('KILL', -$group);
    }
    kill_owned(\%known, $rows, {}, \%anchor_pids);
    for my $group (keys %ending) {
        my $leader = $rows->{$group};
        delete $ending{$group} if ($leader && $leader->{born} ne $ending{$group}) ||
            !grep { $_->{group} == $group && $_->{state} !~ /^Z/ } values %$rows;
    }
    $quiet = $complete && !%known && !%ending ? $quiet + 1 : 0;
    last if $quiet >= 2;
    # Give up only when the one thing left is that the descriptor probe
    # can't confirm it: every process this cleanup knows of is gone, no
    # group's ownership is in doubt, and since that's been so the probe has
    # failed at least three times over the whole limit. Then the locks go,
    # so a cleanup whose probe never recovers can't hold the host forever.
    # Known or doubtful work keeps them, however long it takes.
    if (!$probed && !$raced && !%known && !%ending && !@$uncertain) {
        my $now = awake_now();
        # A long gap since the last failure (ps down, a stalled scan) means
        # the probe wasn't being tried: start the count again.
        if (defined($last_failure) && $now - $last_failure > 90) { undef $blocked_since; $failed_probes = 0; }
        $last_failure = $now;
        $blocked_since //= $now;
        $failed_probes++;
        give_up(sprintf('gave up after %d s of cleanup: the descriptor probe could not confirm the lease\'s ' .
            'processes were gone (%d tries), and none it knew of were still running; releasing the locks',
            cleanup_age(), $failed_probes))
            if $give_up_after && $failed_probes >= 3 &&
                $now - $blocked_since >= $give_up_after && !still_alive();
    } elsif ($raced || %known || %ending || @$uncertain) {
        # Work it knows of, or a carrier it just found: start the count again.
        # A probe that worked and found nothing doesn't: that scan counts
        # towards the two quiet ones, and a probe that only sometimes works
        # mustn't hold the host for good.
        undef $blocked_since;
        undef $last_failure;
        $failed_probes = 0;
    }
    note_if_stuck('still stopping performance children ' . join(',', keys %known) . '; locks retained');
    # Fast only for the confirming scan once everything is gone; otherwise
    # back off after 30 s, as finished scans of a process that won't die
    # (stuck on a hung disk) still run ps and lsof each time.
    # Progress: a process cleanup knew of has really gone (not just left out
    # of one ps listing), or the set of groups being killed changed. A group
    # that never empties (a member of another user's) is no progress, so it
    # backs off like any other stuck scan.
    my $ending_now = join(',', sort keys %ending);
    my $progress = $ending_now ne $last_ending ||
        grep { !exists($known{$_}) && !kill(0, $_) } keys %last_known;
    %last_known = %known;
    $last_ending = $ending_now;
    undef $backoff if $progress;
    # The confirming scan is quick, but it doesn't reset the backoff: a probe
    # that works now and then mustn't bring back the 50 ms polling.
    if ($quiet > 0 || $progress) { select(undef, undef, undef, 0.05); }
    else { blocked_pause(0.05); }
}
remove_tree($dir) if $renamed;
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);

# A check that doesn't trust one ps listing: a snapshot that left a process
# out mustn't be the reason the locks go. Anything that might still be the
# lease's counts as alive, and when ps can't say, it counts as alive too:
# - a process cleanup has known, or the probe reported, still at its pid
#   with the same start time and not a zombie;
# - a registered group with members, unless its number now belongs to an
#   unrelated leader (a different start time).
# What this can't see is a process only the probe could find (its own
# process group or session, its parent gone) that no probe ever listed
# because the probe kept failing: that's the trade for a cleanup that can't
# hold the host forever. (macOS ps won't show other processes'
# environments, which would otherwise have caught it.)
sub pid_state {
    my ($pid) = @_;
    return () unless kill(0, $pid);
    my $rows = ps_rows('-p', $pid, '-o', 'stat=,lstart=') or return ('?', '');
    my ($stat, $start) = (($rows->[0] // '') =~ /^\s*(\S+)\s+(.*?)\s*$/);
    return defined($stat) ? ($stat, $start) : ('?', '');
}
sub still_alive {
    # A carrier whose start time ps couldn't give yet.
    for my $pid (keys %probe_seen) {
        my ($stat) = pid_state($pid);
        return 1 if defined($stat) && $stat !~ /^Z/;
    }
    for my $pid (keys %ever_known) {
        my ($stat, $start) = pid_state($pid);
        next unless defined $stat;
        return 1 if $stat eq '?' || ($stat !~ /^Z/ && $start eq $ever_known{$pid});
    }
    for my $group (keys %groups) {
        next unless kill(0, -$group);
        my ($stat, $start) = pid_state($group);
        next if defined($stat) && $stat ne '?' && $stat !~ /^Z/ && $start ne $groups{$group};
        return 1;
    }
    return 0;
}
sub give_up {
    my ($why) = @_;
    # Probes this cleanup killed but hasn't reaped yet. They hold no host
    # lock (close-on-exec above); reaping them just leaves nothing behind.
    my $until = clock_gettime(CLOCK_MONOTONIC) + 2;
    while (%probe_children && clock_gettime(CLOCK_MONOTONIC) < $until) {
        for my $pid (keys %probe_children) {
            kill 'KILL', $pid;
            delete $probe_children{$pid} if waitpid($pid, WNOHANG) != 0;
        }
        select(undef, undef, undef, 0.05) if %probe_children;
    }
    remove_tree($dir) if $renamed;
    if (sysopen(my $out, $log, O_WRONLY | O_CREAT | O_APPEND, 0600)) {
        print {$out} scalar(gmtime) . " UTC: $why\n";
        close $out;
    }
    # The workload's own failure stands; a run that succeeded reports 1, as
    # its cleanup wasn't proven.
    exit($status & 127 ? 128 + ($status & 127) : ($status >> 8) || 1);
}

#!/usr/bin/perl
# Holds the host's build-and-measurement lock (scripts/perf-lock.pl's
# ~/.cache/threadbear-perf.lock) for a filming session, so the stage never
# swaps the screen under another thread's --desk run and theirs never starts
# mid-take. Waiters see "film.sh" as who holds it.
#
#   perl hold.pl <dir> <stage binary> <WxH>
#
# Once it has the lock it writes <dir>/locked, waits for film.sh to write the
# app's pid to <dir>/go, runs the stage for that app (a child, so it keeps
# Desk Runner's Accessibility) and lets the lock go when the stage ends. It
# gives up without a stage on <dir>/stage.stop or after 10 minutes with no go.
use strict;
use warnings;
use FindBin;

my ($dir, $stage, $size) = @ARGV;
die "usage: hold.pl <dir> <stage> <WxH>\n" unless $size;
# Use the same gate as a measurement. Polling just the perf lock let a
# stream of shared builds keep the stage waiting indefinitely (21 Dec).
# Keep our pid for film.sh to find, and the stage a child of Desk Runner.
my $stop = "$dir/stage.stop";
# On a stop between taking the locks and writing locked, still run the
# helper's END block to retire our holder note.
$SIG{TERM} = $SIG{HUP} = $SIG{INT} = sub { exit 0 };
my $locks;
{
    local @ARGV = ('--film', $stop, '-', 'film.sh: filming the GPUI app on its 2x stage (desktop/scripts/film.sh stop ends it)');
    local @SIG{qw(TERM INT HUP PIPE)};
    local %ENV = %ENV;
    delete @ENV{qw(THREADBEAR_PERF_LOCK_OWNER THREADBEAR_PERF_LOCK_SHARED THREADBEAR_PERF_LOCK_FIRST THREADBEAR_PERF_LOCK_LABEL)};
    $locks = do "$FindBin::Bin/../../../scripts/perf-lock.pl";
    die "hold: perf-lock: " . ($@ || $!) unless $locks;
}
exit 0 if -e $stop;
if (open(my $marker, '>', "$dir/locked")) { close $marker; }
my $pid;
for (1 .. 3000) {
    last if -e $stop;
    if (open(my $in, '<', "$dir/go")) { ($pid) = <$in> =~ /(\d+)/; close $in; last if $pid; }
    select(undef, undef, undef, 0.2);
}
system($stage, $pid, $dir, $size) if $pid && !-e $stop;
unlink "$dir/locked", "$dir/go";

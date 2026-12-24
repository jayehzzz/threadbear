#!/usr/bin/env perl
# Clears what cargo and rustc leave behind in a shared target and never use
# again. Run by the cargo beside this, after a build, holding the target's lock.
#
#   tidy-target.pl <target> [now]
#
# Nothing else gives these back, and on Tinker Desk (23 Dec 2026) they were most
# of the 282 GB in its two shared targets:
#
# - deps/<crate>-<hash>.<unit>.<build>.rcgu.o. On a Mac the debug info stays in
#   the object files, so rustc keeps them beside the program, under a name of
#   their own for each build. The next build of that crate writes a new set and
#   leaves the old: 163 sets of the app's, 550,000 files in one folder. The set
#   the program there names stays, and the newest. Cargo doesn't track them, so
#   nothing builds again without them; a program whose set has gone only loses
#   the line numbers in its backtraces. So a set made in the last few hours
#   stays too: another checkout may still be running its program.
# - incremental/<crate>-<hash>. One for every version of a crate's settings and
#   dependencies there has been. A build of the crate changes its folder, so one
#   that's a week old is for a version nothing builds any more. Were one wanted
#   after all, that crate would compile whole once.
#
# Not the compiled dependencies: cargo leaves no sign of using one, so an old
# one can't be told from one every build needs.
#
# Once in 12 hours for each target (.tidied in it), as it reads the whole of
# deps; "now" does it whatever that says. Never fails the build it follows.
use strict;
use warnings;
use Fcntl qw(O_CREAT O_EXCL O_WRONLY);
use File::Path qw(remove_tree);

my $RECENT_SET = 3 * 3600;
my $OLD_INCREMENTAL = 7 * 86400;
my $EVERY = 12 * 3600;

my ($target, $when) = @ARGV;
die "usage: tidy-target.pl <target> [now]\n" unless defined $target && -d $target;
# The lock is for this folder, not for one a link leads to.
$target =~ s{(?<=.)/+$}{};
exit 0 if -l $target;
my $now = time;
my $stamp = "$target/.tidied";
if (($when // '') ne 'now') {
  my $last = (stat $stamp)[9];
  exit 0 if defined $last && $last > $now - $EVERY;
}
# First, so one that's stopped partway isn't tried again by every build. Made
# anew, so it never writes through a link.
unlink $stamp;
if (sysopen(my $f, $stamp, O_CREAT | O_EXCL | O_WRONLY)) { close $f; utime $now, $now, $stamp; }

sub names {
  my ($dir) = @_;
  opendir(my $d, $dir) or return;
  my @names = grep { $_ ne '.' && $_ ne '..' } readdir $d;
  closedir $d;
  return @names;
}

my ($files, $folders) = (0, 0);
# A profile's folder is at the top (debug) or under a triple's.
for my $profile (glob_dirs($target), map { glob_dirs($_) } glob_dirs($target)) {
  tidy_objects("$profile/deps") if -d "$profile/deps" && !-l "$profile/deps";
  tidy_incremental("$profile/incremental") if -d "$profile/incremental" && !-l "$profile/incremental";
}
print STDERR "Cleared $files object files and $folders incremental folders that old builds left in $target.\n" if $files || $folders;

sub glob_dirs {
  my ($dir) = @_;
  return grep { -d $_ && !-l $_ } map { "$dir/$_" } names($dir);
}

sub tidy_objects {
  my ($deps) = @_;
  my %sets;
  for my $name (names($deps)) {
    # Built without incremental, a unit is <crate>.<hash>-cgu.<number> with no
    # build in its name: the next build writes over it, so there's no old set.
    next if $name =~ /-cgu\.\d+\.rcgu\.o$/;
    my ($crate, $build) = $name =~ /^([^.]+-[0-9a-f]{16})\..+\.([0-9a-z]+)\.rcgu\.o$/ or next;
    push @{ $sets{$crate}{$build} }, $name;
  }
  for my $id (keys %sets) {
    my $crate = $sets{$id};
    next if keys %$crate < 2;
    # By time alone, a build stopped before it linked would look like the one to
    # keep, and one made only of units that hadn't changed would look old.
    my $used = build_in("$deps/$id", $id, $crate) // build_in("$deps/lib$id.dylib", $id, $crate) // '';
    # A set is as old as its newest file: a unit that didn't change is a link to
    # the last set's file, with that one's time. Sets that tie all stay.
    my (%made, $newest);
    for my $build (keys %$crate) {
      for my $name (@{ $crate->{$build} }) {
        my $t = (lstat "$deps/$name")[9] // next;
        $made{$build} = $t if !defined $made{$build} || $t > $made{$build};
      }
      $newest = $made{$build} if defined $made{$build} && (!defined $newest || $made{$build} > $newest);
    }
    for my $build (keys %made) {
      next if $build eq $used || $made{$build} == $newest || $made{$build} > $now - $RECENT_SET;
      $files += unlink map { "$deps/$_" } @{ $crate->{$build} };
    }
  }
}

# Which of these builds' objects a program names, from the list near its end.
sub build_in {
  my ($program, $id, $builds) = @_;
  return if -l $program || !-f $program;
  open(my $f, '<:raw', $program) or return;
  my $size = 8 * 1024 * 1024;
  my $after = '';
  for (my $end = -s $f; $end > 0; $end -= $size) {
    my $start = $end > $size ? $end - $size : 0;
    seek($f, $start, 0) && read($f, my $chunk, $end - $start) or return;
    $chunk .= $after;
    for (my $at = length $chunk; $at > 0 && ($at = rindex($chunk, "/$id.", $at - 1)) >= 0;) {
      return $1 if substr($chunk, $at + 1, 400) =~ /^[^\0\/]+\.([0-9a-z]+)\.rcgu\.o\0/ && $builds->{$1};
    }
    $after = substr($chunk, 0, 400);
  }
  return;
}

sub tidy_incremental {
  my ($dir) = @_;
  for my $crate (glob_dirs($dir)) {
    next unless $crate =~ m{/[^/]+-[0-9a-z]+$};
    my $t = (lstat $crate)[9] // next;
    next if $t > $now - $OLD_INCREMENTAL;
    remove_tree($crate, { error => \my $errors });
    $folders++ unless -e $crate;
  }
}

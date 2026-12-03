# Runner protocol: What a trusted patch shares

## What a trusted patch shares

A trusted project patch runs in the runner's own process (in box mode, a
child of its own) and runs as you, so it shares Node's builtin modules,
JavaScript's own objects, the environment and every file you can write
with the code that checks it. That's the developer trust model ("Trusting
a repo's patches"): you trusted the repo's patches the way you'd install
an editor extension, so a trusted patch's code is trusted. It can read
or rewrite the runner's state, bend what the checks see, run programs or
get a hook it changed run; none of that is a finding (Daybreak 220 and
221, 1 Dec 2026, closed as by design on 2 Dec). What is a finding is
code you didn't approve running through a patch: an agent below Full
access writing a patch or a file a patch loads or runs by itself, or a
repo you never trusted loading at all.

Two things from before stay, as tidiness rather than a boundary:

- The trust code reads files through its own copy of `node:fs`'s
  functions, taken as the runner starts, before any patch is imported
  (`src/trusted-fs.ts`), freezes `node:path` and the `fs.Stats` and
  `fs.Dirent` prototypes then, and hashes through Node's one-shot
  `crypto.hash` taken then too, so a patch's own bug can't quietly break
  the checks of other repos' scripts and of a folder's Claude Code hooks.
- What runs by itself (hooks, worktree `setup` and `teardown`, live
  commands, schedule checks) starts from the environment as it was
  before any patch's code ran (`src/startup-env.ts`), with the thread's
  variables on top, and without anything that makes a program load other
  code (`RISKY_ENV`, the shells' startup variables, `NODE_OPTIONS`, any
  `LD_*`, `DYLD_*` or `BUN_CONFIG_*`, and the like for Python, Ruby, Perl
  and Java, in any case: `isLoaderEnv` in `src/script-trust.ts`). The
  trust code's own programs (git, `ls`, the shell it finds) start from
  it too.

What the runner starts that isn't one of those (the agents' CLIs, an
action you press, a home patch's commands) inherits `process.env` as it
is.

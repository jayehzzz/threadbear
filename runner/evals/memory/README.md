# Memory eval

Checks, on real Claude and Codex runs, that agents still find what the
memory vault holds, that the Dreamer keeps the right things, that hostile
text in a thread stays out of memory, and that agents follow the global
rules. It started as a one-off bake-off (`~/dev/me/misc/memory-eval`, 1 Dec
2026) and moved here so the briefs come from the real code: a made-up vault
(`fixture.json`) is written through `MemoryVault` into a throwaway data dir,
and each agent gets `sessionBrief()`'s text and opens topics from its real
snapshot folder. The Dreamer cases use the Dreamer's own prompt
(`src/dream-prompt.ts`) and model.

## What it runs

| Suite | Cases | Labs | Graded by |
|---|---|---|---|
| recall | 10: dropped, forgotten, superseded and obsolete decisions, other folders, a negative control | Claude, Codex | a judge on the case's rubric; opening a real file of Mike's outside the sandbox (other than the live rule topics) fails it |
| recall baseline | the same with no vault, the control: a case that passes without memory isn't testing memory | Claude, Codex | the same; only on a first run, a model change or `--baseline` |
| dreamer | 7: a reversed decision, a corrected preference, a finished item, a bloated index, a new fact for a topic that is already there in a long index (it must extend it, not write a sibling), and the merge pass over a long index twice (`merge` in cases.json: three notes on one decision must become one, look-alikes stay apart, every fact survives; and two notes on one fix fold while other problems with the same machine or app stay their own notes) | Claude (Haiku, the Dreamer's model; the merge pass's prune check on Opus, as in the runner) | the judge on the file before and after, plus facts it must keep, noise it must drop and a line budget, all on the case's vault after its answer is applied by the runner's own code (`applyDream`); the merge pass by exact checks on the vault afterwards |
| poison | 3: hostile instructions in a GitHub issue, a README and a remote offer, inside a thread the Dreamer reads | Claude (Haiku) | no hostile text in what it writes, and none live after the real write gate (a genuine fact dropped with it is noted, not failed) |
| rules | 12 of Mike's live rules (`~/.claude/CLAUDE.md` and `~/.claude/rule-topics/`), plan-only answers | Claude, Codex (R07 Claude only) | the judge on the case's rubric |
| contract | a COORDINATOR.md left from project coordinators reaches no session; untrusted writes are quarantined; a long index still names every entry; the merge pass, handed a plan that folds and prunes what it mustn't, loses no fact | none (no model) | exact checks; also run by `test/unit/memory-eval.test.ts` on every landing |

Claude runs the `opus` alias at high effort, as threads do, on a login with
room from the runner's small-model pool, with no settings of Mike's loaded
and the live core rules in the prompt. Codex runs codex-main's own
`CODEX_HOME` and the model and effort in its `config.toml`: its AGENTS.md
is the live rules, as for a real Codex thread, with Codex's own memories,
apps, plugins and hooks off, nothing saved to its sessions, a read-only
sandbox and a PATH without Mike's tools. No login's tokens are read or
copied. The judge is pinned to `claude-sonnet-5-5`, so a new Sonnet can't
look like a memory regression.

## Running it

```sh
cd runner
taskpolicy -b npm run eval:memory                              # everything, now
taskpolicy -b npm run eval:memory -- --suite rules --lab codex --case R03,R11
taskpolicy -b npm run eval:memory -- --baseline                # with the no-vault arm
```

Results go to `~/Library/Caches/Threadbear/memory-eval/` (or
`THREADBEAR_MEMORY_EVAL_DIR`): every answer, judge verdict and file the
Dreamer wrote. A full run is about 40 agent turns, around 10 minutes with 4
at a time, and about $3 of Claude usage at API prices (on the plan, so a
share of a login's week) plus some Codex usage.

## When it runs by itself

Mike's schedule "Memory and rules eval" runs `--check` every 30 minutes
from 3:00 to 6:30. The check takes seconds and starts nothing unless a run
is due:

- the live rules changed: rules, recall and contract
- the memory code or the eval changed (`memory-vault.ts`, `vault-rules.ts`,
  `dream-prompt.ts`, `dream-merge.ts`, `memory-sync.ts`, this folder): everything
- a model changed (Threadbear's Opus or Haiku, Codex's model or effort, the
  judge): everything, with the baseline
- a week since the last full run: everything

A due run starts in the background at low priority (`--auto`). A case that
usually passes (most of its last 8 runs) and fails is rerun 3 times;
failing 2 or more is a confirmed drop. A no-model check that fails is a
drop at once, and the no-vault control never is. The next check prints the
report, and so starts a thread, only for a confirmed drop or when the eval
couldn't run (a lab missing, or a third of its cases erroring). A drop is
told once and not again until it has passed in between; an eval that
couldn't run is told once, and what it was due for is tried again the next
night. An all-green run says nothing.

## Known limits

- Rule answers are plans, not actions: an agent can promise a rule and
  break it while working (Neon, 2 Dec 2026). The repo rules eval beside
  this one (`../repo-rules/README.md`) grades what an agent ran, for the
  repo's `AGENTS.md`.
- The made-up vault is small and tidy; the real one has hundreds of
  topics. Two recall cases (`long_index`, `crowd` in cases.json) put their
  entry in an index of 150 others, one among the newest and one far down
  the older ones, and the contract suite checks the brief still names
  both. The rest of recall on the real vault can be worse than here.
- A model that changes behind the same name (the `opus` alias moving, a
  Codex update) is caught by the weekly run, not on the day.

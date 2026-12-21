# Threadbear Archive: every word of every thread, searchable from any computer

Plan written 18 Dec 2026 (thread c9504ec5), and changed the same day
after an Opus review found thirteen problems. Stage 1 is built (see
"Stages"). It replaces the search parts of docs/convex-archive-plan.md
(11 Dec), and it changes that plan's "Agent Archive stays an add-on"
decision: Mike asked on 16
Dec for what Agent Archive does to be built into Threadbear instead,
like PlugBear and BrowserBear. "Threadbear Archive" is his working name
(see "Still to decide").

Agent Archive is his private program: a sync on each computer sends every
agent session to a server on Bruce (his always-on home machine) over
Tailscale, which indexes it and gives agents search tools. His agents
made 2,888 lookups in it in seven weeks. Nobody else can have it without
a private network, an always-on machine and a second program.

## What it has to do

Mostly in Mike's words, 16 to 18 Dec:

1. "Have everybody have the same power as Agent Archive": any user, as a
   switch they turn on, including someone with one laptop and nothing
   always on.
2. Threadbear is "one unified excellent tool": nothing else to install
   or run.
3. As much as possible "in one centralized place in Convex", the user's
   own deployment.
4. "Agents on different runners can search the archive", when the
   computer that ran a thread is asleep too.
5. The hard rule: "it might be okay that me searching for it... I can't
   find it, but it's not acceptable if the agent can't find it
   reliably." That covers tool output (commands, paths, error text,
   names), which is where a third of what agents went on to open was
   found.
6. "We shouldn't have another computer copying everything down ever
   really." The phone pulls a thread only when it's opened.
7. Cheap. He asked about upload, serving, database I/O and bandwidth
   costs himself.

Out of scope, his call: search by meaning (embeddings), sessions run
outside Threadbear, and a store other than Convex's files (18 Dec, once
he saw Convex's Starter plan is pay as you go: "don't worry about making
it swappable").

## The idea

Each runner uploads two kinds of file to Convex file storage as its
threads run: the scrubbed text of what happened, and a small search index
of that text. A search runs inside Convex: it reads only the parts of the
index files that belong to the words asked for, ranks the matches, and
returns the best ones with a snippet. No computer downloads the index or
the text whole, and none has to be awake.

```text
  runner A (laptop)          runner B (server)        runner C (cloud)
     |  scrub, then upload                               |
     |  text files + index files                         |
     v                           v                       v
  +------------------------------------------------------------------+
  |  the user's Convex deployment                                    |
  |  files: text (one compressed block per event)                    |
  |         index segments (words -> which events, how often)        |
  |  rows:  which files exist, how far each thread is uploaded,      |
  |         what was deleted, who may search, how much was fetched   |
  |  search action: reads the pieces it needs, ranks, answers        |
  +------------------------------------------------------------------+
     ^ one call: "search every thread for these words"
     |
  an agent on any runner the owner has allowed (later: phone, website)
```

Each runner also keeps an ordinary SQLite index of its own threads on
its own disk, which is all a one-computer user needs and is the first
stage.

## What was measured

On the M5 (Mike's laptop) and its own threads: 52 days, 4,505 threads,
1.37 million events, 2.05 GB of event text. 1,694 real searches agents
made in Agent Archive were replayed against each design. "Opened" is 79
threads agents went on to open after searching. "Agrees" is 491 searches
where Agent Archive's top result was a thread on this Mac. BM25 is the
usual way a search engine scores a match: rarer words count more, and so
does a word that turns up often in a short document.

| Design | Opened, in top 10 | In top 20 | Agrees, top 10 |
|---|---|---|---|
| SQLite full-text index on the computer (word positions, BM25) | 87% | 95% | 82% |
| This plan's index (which events hold a word and how often, no positions) | 87% | 95% | 82% |
| The same, leaning a little to recent threads | 92% | 95% | 83% |
| The same without the counts | 90% | 91% | 79% |
| Convex's own text search, one row an event, 90 days / 14 days | 87% / 84% | 90% / 85% | 74% / 68% |
| Convex's own text search, one row a turn | 62 to 68% | 67 to 73% | 53 to 57% |
| An index of commands, paths, error lines and names only | 86% | 89% | 75% |
| This plan's index without the counts, one entry a turn | 58% | 65% | 55% |
| A plain list of each thread's words, or each turn's | 63 to 71% | 77 to 80% | 53 to 54% |

- Where the answer was only in tool output (144 searches): the full
  index 74%, this plan's with the recency lean 74%, Convex's own search
  62%, the names-only index 60%.
- Agents search more than once: of 69 opened threads, 64 were in the top
  ten of at least one of the searches made before the open.
- Fetching the text of the top 50 to 1,000 hits to rank them again added
  1 to 3 points for 1 to 22 MB a search. Not worth it.
- One search against all 52 days, held as two segments, reads a median
  of 600 KB of index, 3.9 MB at the 95th percentile and 7.2 MB at worst,
  in 12, 30 and 48 fetches. Leaving out words that are in more than one
  event in ten, when the query has rarer ones, makes that 273 KB and 841
  KB for 1 to 2 points. Keeping only the newest 20,000 entries of each
  word is cheaper still but loses 15 points on threads 7 to 30 days old.
- Sizes, as a share of the event text: the text gzipped 26.5%, this
  plan's index about 12.5%, SQLite's index with positions 28.8%.
- Tool results over 64 KB are cut in `events.ndjson` and kept whole in
  the thread's `blobs/` (280 MB on the M5). Indexing them changed no
  result, and adds 7.5% to the stored text.

What the test can't say: the right answers come from what Agent Archive
itself surfaced, so a design can match it here and never beat it. 79
opened threads is a small sample (one is 1.3 points). No target was older
than 30 days. This plan's index was simulated from SQLite's own figures,
not built as files and served, and with two segments where the real
thing will have twenty or thirty (see "Building and tidying the index").
The harness and both reports are on the M5 in `~/.cache/tb-archive-eval`
(`report.txt`, `report2.txt`).

## How the design was chosen

Three other AI models (Gemini Neon, Claude Opus and GPT Astra) were each
asked for their own designs before seeing ours, and all three proposed
text and index as files in Convex, read in pieces. Two more rounds, with
the numbers above, settled the rest:

- **Nothing ready-made fits.** SQLite read over HTTP, Tantivy and
  Quickwit, Pagefind, DuckDB over Parquet and trigram code search each
  need a native program, a server or a browser, and none runs inside a
  Convex function. SQLite can't rank an index that leaves out word
  positions at all (its `bm25()` returns 0 on tables made with
  `detail=none` or `detail=column`, the two compact kinds). So the
  uploaded index is a small format of our own, in TypeScript, shared by
  the runner and Convex.
- **The index is files, not database rows.** Rows would be simpler
  (deleting a word is a mutation), and Opus argued for them, then
  withdrew: 1.8 GB a year doesn't fit the free plan's 0.5 GB database,
  Convex bills each database index as another copy, and every search
  would be database I/O, the cost that took Agent Archive's own Convex
  to 137 GB in October.
- **The search runs inside Convex**, not on the runner that asks. One
  round trip, the phone and website can use it later with no index code
  of their own, and file links never leave Convex (below).
- **Convex's own text search loses** by 8 to 14 points on agreement and
  12 on tool output, needs the full text as rows, and stops at 16 words
  a query.

## The files

**Text.** As stage 1 of docs/convex-archive-plan.md describes (what goes
in, what is withheld, when a chunk closes, the pointer rows and their
place in the file lifecycle), with three changes:

- Each event is its own compressed block, with a table at the front of
  the file saying where each block starts. A search result's text is
  then a fetch of a few KB (7 KB for a top ten, measured) and not a
  whole turn (1.25 MB for the turns holding 50 hits).
- Text over 64 KB comes from the thread's `blobs/` file, whole. Full
  sync's prepared documents are cut to 96 KB, so they can't be reused.
  Whole doesn't fit one file: every upload is capped at 10 MiB, so a
  chunk too big for one is stored as several parts, each holding whole
  pieces of an event (stage 1 cuts a blob into pieces of about 1 MB).
  Nothing is dropped silently: a piece that alone wouldn't fit is
  replaced by a note saying so.
- Pictures and clips are not part of this plan. They stay as the older
  plan has them, parked.

**Index segments.** A segment covers one period of one runner's events
(below) and is rebuilt whole when anything in it changes. It holds:

- a header at the front (a request for "the last N bytes" of a file
  fails on Convex, checked 18 Dec, so nothing may depend on a footer);
- the words in a hashed dictionary of 2 KiB slots, so looking up a word
  is one 4 KiB read whatever the segment's size (885,000 distinct words
  in 52 days, 12 MB), words cut at 64 characters;
- for each word, the events that hold it and how many times;
- for each event, its thread, sequence number, time and length.

A big segment is stored as several files, each within a runner key's 10
MiB a file (`MAX_RUNNER_UPLOAD_BYTES`), with the header saying which
file holds what. A month of Mike's index is about 170 MB.

The format, the tokenizer and the scoring are one TypeScript package
with a version number, used by the runner and by Convex. A segment says
which version wrote it and which redaction rules its text was scrubbed
under, and a version Convex doesn't know is refused. The backend's own
second scrub (`cleanBody`) can't read inside an uploaded file, so as
with text, a runner too old to scrub uploads no segment.

**Words.** Lowercased. A name or path goes in whole and as its parts
(`runnerAccess.ts`, `runner`, `access`, `ts`), because 41% of queries
hold one. Long hashes and ids stay: they cost storage, not search time.
Text is scrubbed before it is split into words, since the words in an
index can be read. A word's count in one event is capped, so repeating a
word can't push an event to the top.

**Rows.** Small ones only. Built so far (stage 2, A1 and A2): each
thread's "uploaded up to" mark (with `high`, how far its stored text
reached, and `rev`), the limits, the byte counters (text and index
apart), a small number for each thread, and the upload counter. Still
design, for the rest of stage 3: the list of live segments and the
search grants. No rows for deletions (below).

**The file lifecycle.** The segment table joins `storageInUse`, the
tables cleared with a thread, and what a move carries, as the older
plan says for text chunks. (This said `pruneFiles` would otherwise
delete only a runner key's upload; it sweeps every unclaimed file, the
owner's too, so any table holding files must be in `storageInUse`.
Stage 2's text files have their own upload route and tickets, swept by
`pruneTextUploads`, and are in `storageInUse`.)

## A search

1. The agent's tool calls one Convex action with the words. The action
   checks the caller's key and its budget before it reads anything.
2. It finds the blocks of each live segment that hold those words and
   fetches them by byte range, all at once. From outside Convex, twelve
   64 KB ranges came back in 0.3 seconds on Mike's Sydney deployment.
3. It scores every event that holds any of the words (BM25, so a partial
   match still ranks: the best hit held every word only 54% of the
   time), leans a little to recent events, drops anything deleted, and
   groups by thread.
4. It fetches the text blocks of the best events and returns thread,
   time, runner and a snippet for each. Snippets are marked as quoted
   text from a named runner, not instructions.
5. The answer always says how complete it is: which runners have events
   not yet uploaded and since when, whether the budget cut the search
   short, and which words were left out as too common. "No match" must
   never hide "not uploaded yet".

The action runs in Convex's own runtime (no cold start, 64 MiB), which
the worst measured search should fit if blocks are unpacked with a plain
JavaScript inflate. That is test 2.

**An exact-match path.** Ranking put the right thread outside the top
twenty in 5% of cases. For those the tool also takes "every event that
holds exactly these words", newest first, a page at a time, with no
ranking to hide the answer. Astra's point, and the one feature it would
not cut.

**On the runner.** A search of "all my threads" goes to Convex, which
ranks everything uploaded, and the runner adds matches from its own
events that haven't uploaded yet. A search of "this computer" uses the
local SQLite index only: instant, offline, free. The two indexes' scores
aren't comparable, so they are never mixed by score.

## Building and tidying the index

(As designed for stage 3, 19 Dec 2026. An earlier draft had ten-minute
segments merged into hours, days, weeks and months, with rows saying
"thread T gone from seq S" until every segment was rebuilt. That's
replaced by what follows: no merges, and no deletion rows.)

Reading a file inside a Convex function is billed as bandwidth and as a
function call (Convex's limits page), so anything that reads the index
back costs money. That decides who does what: the runner builds, Convex
only stores and searches.

- **Periods, not merges.** The runner splits time into fixed periods by
  when events happened: everything before 2024 in one, each closed month,
  the week blocks of this month, and today. Each period of each runner is
  one segment, always rebuilt whole from the index's own rows (text it
  has already scrubbed, masked again with the values known as it's
  built). About 16 live segments a runner after a year. At midnight the
  old "today" and the open week are replaced together, in one step, so a
  search never sees a gap.
- **What's dirty is rebuilt.** Anything that changes what Convex holds for
  a stretch (an upload, a drop, a re-send, a hole, rows read again) marks
  the periods holding those events dirty, in the same transaction as the
  change. A dirty period is rebuilt: today hourly, a closed one within the
  hour after a drop or after an hour quiet when it only grew. A build
  that fails, or one interrupted by a value learned meanwhile, uploads
  nothing and leaves its periods dirty.
- **Deletes need no rows.** Every text file carries the number of the
  upload that wrote it (`rev`, one counter for the deployment), and every
  segment the `rev` it was built at. A search shows a hit only if Convex
  holds that text now, in a file no newer than the segment: text dropped
  or sent again since is hidden at once, and found again once its period
  is rebuilt. A thread cleared, or moved, is hidden by the same rule.
- **Swaps.** A changed set of segments replaces exactly the live ones it
  overlaps, or is refused (an older build after a newer one, or a set
  that isn't what's live). Replaced files are deleted after a short wait,
  as a search in flight may be reading them.
- **Convex tidies only for a runner that has gone**, as before.

**Limits (stage 3, API 152).** The owner sets how much text the archive
may hold, `L`, 450 MiB unless set (`tb archive limits 10G`). The default
fits Convex's free plan, 1,000,000,000 bytes of files for everything:
450 MiB of text, the 64 MiB re-send margin, 150 MiB of pictures for each
of two runners and a move's 120 MiB come to 934 MiB (979,369,984 bytes).
Threads from before stop going up at 65% of it, so there's room for
what's new; live threads go on to `L`; at `L` new text waits. Text sent
again (a secret found in it, a tool withheld, a rewind, newer rules)
isn't held back by the 65% stop or by `L`: Convex knows it's a re-send
from the thread's mark, which remembers how far its stored text reached,
and lets it go up to 64 MiB and 2,000 files past `L`, one margin for the
whole deployment. Past that it waits too (say `L` was lowered far under what's
stored), and `tb status` says so. A drop is never checked against
anything. Lowering `L` deletes nothing. Making room by deleting old text
(eviction) is stage 6.

Deploying 152: the default goes from stage 2's fixed 700 MiB cap to
450 MiB, so a deployment already holding more than 450 MiB of archive
text stops taking new text (older runners included, which read the new
cap) until the owner raises the limit (`tb archive limits 700M` keeps
the old one); one holding more than 514 MiB (450 + the 64 MiB margin)
also holds back re-sends, so a redo there waits too, while its drop
still goes. Nothing is deleted. A runner of 152 against a 151 backend
behaves as before: no 65% stop, and no re-sends past the cap.

**A secret found later.** The word is blocked from queries and snippets
straight away. Then the runner uploads the affected text again and
rebuilds every segment that held it, closed months included, as the
older plan's rules-version scheme does for text. Convex backups keep the
old files until they expire, and a thread moved to another runner may
have lost the first runner's knowledge of its secrets
(`runner/src/scrub.ts`). Both are open.

**Threads from before it was switched on.** A slow background upload of
what the runner already holds, newest first, text and index together,
inside the storage cap: 0.54 GB of text and 0.26 GB of index for Mike's
52 days.

## Who may search

Today a runner key reads nothing of another runner's threads
(`convex/runnerAccess.ts`), on purpose. This plan changes that, so it is
a grant and not a default:

- The owner key (the main Mac) may search everything.
- A runner key may only after the owner turns it on for that runner, as
  "Get this Mac's memory" works (`memoryAccess`). The grant can be taken
  away and searches are logged.
- A box key (`tbb_`) never may. One prompt injection in a box would
  otherwise read every thread through snippets.
- A runner may publish index entries only for its own threads. Convex
  checks every thread id in an uploaded segment against the caller and
  caps its size and word count.
- A runner that may publish can still write misleading text into its own
  threads, and a search puts that in front of another runner's agent
  unasked. Hence the capped counts and the "quoted text from runner X"
  marking, and a case for it in test 5.
- Search returns snippets. Reading a whole thread on another runner
  stays under today's rules until stage 4 decides otherwise.
- Files are read inside Convex only. A link from `ctx.storage.getUrl`
  works for anyone until the file is deleted, so none is handed out.

**A budget, from the first version.** 300 searches at the 95th
percentile is 1.2 GB, more than the free plan's month of bandwidth, and
on the free plan that stops every file read in the deployment, pictures
included. So: bytes and requests are counted for each key and for the
deployment by the hour and the day, a search has a byte cap and drops
its commonest words first to stay under it, the same query from the same
thread is answered from a cache, and a search over budget says so and
falls back to the runner's own index.

## What it costs

For Mike, Sydney's Starter rates (pay as you go, no monthly fee; files
$0.043 a GB a month, bandwidth $0.17 a GB, 1 GB of each included, 1
million function calls included then $2.86 a million). Estimates, until
test 4:

| | After a year | Note |
|---|---|---|
| Text, about 4.5 GB | $0.19 a month | 11 MB a day gzipped, plus the `blobs/` text |
| Index, about 2 GB | $0.09 a month | 12.5% of 16 GB |
| Searches, about 1,000 a month | 0.4 to 1 GB of bandwidth | inside the included 1 GB or just past it, with common words left out; the average is above the 273 KB median, and 30 segments read more word blocks than two |
| Function calls | 200K to 400K a month | 75K for text uploads, about 15K for index uploads and tidying, and each byte-range fetch is one: 100 to 300 a search at 30 segments |
| Database | next to nothing | pointer and manifest rows |

Under 50 cents a month after a year, growing by about 28 cents a month
for each further year kept.

**The free plan** can't be paid past its limits. A light user (3% of
Mike's volume) stores about 190 MB a year and fits for years. Mike's
volume fills the 1 GB of files in about two months. So there is a
setting for how many days stay in Convex, with a cap on what the feature
may store (the older plan's "What happens when it's full"). Past it, the
oldest text and index leave Convex and a search says threads before that
date are only on the computer that ran them.

A runner key may store 150 MiB and an upload counts as at least 64 KiB
(`MIN_UPLOAD_CHARGE`). The archive's files need an allowance of their
own, counted at their real size.

## Tests before each part is built

1. **Byte ranges on a hosted deployment.** Part done, 18 Dec, on Mike's
   own: a 16-byte range of a 1.4 MB file returned 206 and 16 bytes, and
   twelve 64 KB ranges in parallel took 0.3 seconds. Still to do: the
   same from inside an action, and the usage page showing bandwidth
   within 1.2 times the bytes asked for. If whole files are billed, cap
   each stored file at a few MB or stop.
2. **The search action under 64 MiB.** The worst measured query (7.2 MB
   of index, 48 ranges) and one of 300 ranges. Pass: under 40 MiB, and
   under 1.5 seconds at the 95th percentile of the replayed searches.
   Fail: a Node action, and its cold start gets the same test.
3. **Building on a laptop.** Pass: a ten-minute segment in under a
   second of processor time, a month rebuilt from the event files in
   under two minutes at background priority, and a month uploaded in
   pieces inside the archive's allowance.
4. **The real thing against the replay.** The 52-day corpus as real
   files, laid out as a year would be (about 30 segments), the 1,694
   searches through the action. Pass: opened in the top ten within a
   point of 87% (92% with the recency lean), tool-output cases at 72% or
   better, a median under 500 KB and 150 fetches a search with common
   words left out, no event returned twice. The exact-match path must
   agree with a plain scan of the scrubbed text on planted names, late
   blob text and old threads, every time.
5. **Things going wrong.** A grant taken away mid-search, a laptop
   asleep with turns not uploaded, a thread moved, two rebuilds at once,
   a secret scrubbed afterwards, a runner stuffing its own thread with a
   query's words, and an agent looping on search on a free plan. Pass:
   nothing returned to a key that may not have it, nothing deleted comes
   back, nothing acknowledged is lost, the secret is out of snippets
   within a minute and out of every file after the rebuild, and the
   budget trips before 300 MB with pictures still loading.

Test 4 should also include targets older than 30 days once there are
some.

## Stages

Behind one experiment, `archiveSearch`, off by default and on for Mike.
The existing `archive` experiment (Agent Archive's own tools in every
thread, `runner/src/experiments/archive.md`) stays as it is meanwhile.
The new tool has its own name so an agent with both can tell them apart,
and once stage 4 has run for a while Mike decides whether `archive`
stops offering Agent Archive's thread search.

1. **Search on each runner.** A SQLite full-text index of the runner's
   own threads, tool output and `blobs/` text included, and the agent
   tools over it. Useful by itself, covers anyone with one computer, and
   needs nothing from Convex. **Built 18 Dec 2026**, behind
   `archiveSearch` (runner/src/experiments/archiveSearch.md). What
   turned out different:
   - On the replay, built from the real threads folder by the runner's
     own code (scrubbed, withheld tools left out, `blobs/` text whole,
     common words left out): opened threads 88.6% in the top ten and
     93.7% in the top twenty with the recency lean (the plan's 92.4% and
     94.9%), 83.5% and 92.4% without it (87.3% and 94.9%); agreement
     81.7% at ten with the lean and 79.8% without (83.1% and 82.1%).
     Before the review fixes below it was 89.9%, 93.7% and 81.9%. Where
     the measured design found a thread this doesn't, the answer was in a
     tool now withheld as reading a secret file, or the thread came just
     outside the top ten.
   - Each event is scrubbed whole before anything is cut from it (as full
     sync's `prepareBody`), a tool's input field by field
     (`scrubEveryString`), and the scrubbed text is kept, compressed, in a
     `rows` table beside the full-text index: snippets and read_thread's
     ranges are cut from it, masked again with the values known at answer
     time, and nothing is read from `events.ndjson` again to answer. A
     blob goes in whole however big, as pieces of one event of about 1 MB,
     each cut where scrubbing either side apart gives what scrubbing them
     together does (the cross-lab review found cutting raw text first let
     a secret after `Bearer` or inside a key block through). Where no
     such cut is found within four pieces' worth, the rest of the blob
     is left out with a note in its place saying so, rather than read
     into memory whole; a blob never makes more pieces than an event can
     hold.
   - The index is 1.8 GB for 4,610 threads, about nine tenths of the
     event text: 0.79 GB of words (38%, not the plan's 28.8%, as it keeps
     each event's time, kind and tool too) and 0.90 GB of scrubbed text.
     Building all of it took 20 minutes of one core at background
     priority, nearly all of it the scrubbing, and the runner gives it at
     most half a core, so about forty minutes on the M5.
   - Words in more than one event in ten are left out of a ranked search
     that has rarer ones (312 of the 595 replayed searches), which the
     answer says. With that, a ranked search with snippets took a median
     of 0.37 seconds, 0.88 at the 95th percentile and 1.5 at worst (exact
     mode 0.06, 0.21 and 0.96), at background priority on the M5. Every
     search also stops after four seconds with what it has, and says so;
     none did on the replay. node:sqlite has no progress handler, so the
     deadline is a function in the query (`tb_live()`) that turns every
     row after it away: an exact search for one very common word stops
     there rather than sorting every match (on the real index, about
     0.1 seconds past it, still reading the word's list; with four
     seconds, "the" finished in 1.5). Ranked paging goes 500
     threads deep and then says to narrow the search. Past the 20,000 best by BM25, events take
     their place as read rather than strictly by the lean. Searches run
     in a worker of their own, beside the one that writes.
   - A tool goes in only once it has finished (or its turn ended), so a
     later diff of a secret file can still hold it back; a thread's
     withhold state is read again from its start after a restart, in
     slices. Threads in a private folder, a worktree of one (by the
     thread's own worktree record, so a removed worktree counts), or one
     that came from one aren't indexed, and a thread that was ever
     private stays out for good: the index keeps a list of them that
     outlives a rebuild, and one whose folder is made private leaves
     within a minute (hidden from answers at once). Whether a folder is
     private is worked out once per folder and kept half an hour (forgotten
     when the private list changes; a draining runner reads that list from
     runner.json), and the minute's sweep looks a few hundred threads at a
     time, skipping those already out: 8 to 30 ms over Mike's 4,610 threads
     where it took 0.4 to 0.5 s in one go. The index only adds folders to
     the scrubber's list as sync would (an archived thread's looked at
     once), so it never makes sync wait on more looking. Nothing new is
     indexed from a folder until its `.env` values have been read, by
     read_thread's catch-up and the look over every thread as by live
     events. A thread started from outside or at
     another runner's request gets neither tool (read_thread without
     fromSeq already let any thread read any thread's recent messages,
     and still does). Both tools check the experiment at each call.
   - One runner writes the index at a time (`archive-search/writer.lock`,
     written aside and linked into place, and taken over only when its
     pid isn't a runner any more, as handover.ts checks); in a handover
     the draining runner stops writing, keeps answering its agents'
     searches over every thread it had (it lets go of most of them, so
     it keeps what they were), and the new runner indexes the threads it
     keeps, and those on their way over. A
     worker that fails is started again with backoff, a thread whose
     indexing fails is tried again and counted, and `tb status` says when
     the index is down.
   - A search_threads answer isn't indexed (it would make every thread
     that searched for a word look like one about it); a read_thread
     answer is, as dropping those cost 3 of 79 opened threads.
   - A secret learned after its text was indexed stays in the index's
     words until the thread is indexed again, so a search for it can
     still find the thread, but the value itself never reaches an agent:
     what's shown is masked again as it's shown. The purge is stage 3's.
2. **Text to Convex.** The older plan's stage 1 with the changes under
   "The files", after test 1. **Built 18 Dec 2026** (API 151), behind
   `archiveSearch` like stage 1. What turned out different:
   - Files are built from stage 1's index rows, not from `events.ndjson`
     again, so what goes up is what the local index holds and leaves out
     the same threads (private, withheld, unfinished tools). Each piece is
     masked again with the values known as the file is built (as the
     index's own answers are), and its compressed text used as it is when
     that changes nothing. A thread is
     uploaded only up to its "settled" sequence number (before its oldest
     still-open tool), and a live thread holds its text until its turn
     ends with at least 16K characters waiting, a chunk is full, or five
     minutes pass from its first text waiting (so another computer sees a
     turn within about five and a half minutes, and a few short turns go
     as one file).
   - The format (`runner/src/archive-format.ts`, no dependencies, used by
     the runner and Convex): a magic line, a JSON header (format, rules
     version, thread, sequence range, part of parts, and a row per block)
     and then raw DEFLATE blocks, one per event piece. The reader has its
     own small inflate so Convex needs no zlib.
   - Measured on the 200 most recent of Mike's threads (185.7 MB of
     `events.ndjson`, 20.7 MB of blobs, 161.8 MB once scrubbed): 289
     files, 70.8 MB, 38.1% of the raw events. Compressing each thread's
     scrubbed text whole would be 48.0 MB (25.9%, the plan's 26.5%), so
     one block per event costs about half as much again; that's the
     price of fetching a few KB per hit. Building the files took 0.7 s
     once the index existed; with every piece masked again as its file
     is built (the review's change below), 11.0 s for the same 200
     threads (289 files, 71.1 MB, 18 Dec, round 2), about 40 ms a 1 MB
     file, all of it the regular expression of the 42 values known run
     over 162M characters. All 108,312 blocks read
     back identical to the index's text.
   - Every key, the owner's too, uploads through its own route
     (`/archive/upload`, one-hour tickets) and is counted at the file's
     real size, never against the picture allowance. A runner key may
     upload only once the owner allows it (`archive:allowTextUploads`;
     nothing in the app sets it yet), up to 300 MiB, and the whole
     deployment stops at 700 MiB, which `tb status` shows. Files are
     never handed out by link; stage 3 reads them inside Convex.
   - A thread moved to another runner keeps its files (they and its
     "uploaded up to" mark move with it, charged to the new runner if it
     has room, else dropped). The new runner doesn't upload again what
     came before the "Moved from" note: that text stays under the rules
     and the values the other runner uploaded it with until stage 3,
     which can rebuild it from either runner. What the new runner does
     drop from it: anything at or after a secret it finds there, a tool
     withheld or a rewind (a hole, said, beats a leak).
   - A retracted or rewound event, a thread whose cuts changed, or newer
     redaction rules drop the thread's files from that point and upload
     again. Older threads are uploaded newest first, four chunks a pass,
     and pick up where they stopped after a restart.
   - What two reviews (Gemini Neon and Opus, 18 Dec) found, and what
     changed for it:
     - A secret value learned after text was indexed went up unmasked.
       Now every piece is masked as its file is built, and when the
       runner learns values, the index worker looks for the new ones in
       every piece of every thread up to how far the archive may hold it
       (`sent`, set as a stretch is built and from Convex's marks), a
       slice at a time before the backfill; a thread where one is found
       is marked to redo from that seq, so its files are dropped and sent
       again masked. (Round 2 below replaced how it keeps track.)
     - dropText takes out 200 files a call; the runner calls it until it
       says there's no more, and only then forgets the redo or the mark.
       It drops by who has the thread now, so mid-move the new runner's
       drop takes out the old one's files; a redo always asks the backend,
       whatever the cached marks say. Whether a
       thread is private is asked again just before each stretch goes.
     - A replaced, revoked or audited-away runner key loses its
       `allowTextUploads`; `tb runner revoke --purge` takes its archive
       rows, files, tickets and counts; leftover archive text keeps a
       thread id from another runner key.
     - Ticket rows stay their day whatever happens to their file, so a
       discard or a drop never gives back a place in the 600 URLs an
       hour. A file counts as at least 4 KB (16 KB until round 2), and a
       runner key may hold at most 20,000 files (the deployment 50,000); an
       empty upload is
       refused. A runner key not allowed can't write a mark and isn't
       shown the deployment's total; the cap is looked at again when a
       stretch is named.
     - One very big event stalled the whole upload: an event now puts at
       most 16 MB compressed in Convex (the rest is a note and its seq is
       in the header's `cut`), a stretch closes past one file's worth of
       bytes, every file's real size is checked before any goes, a
       stretch the backend can't take is answered `refused` with its files
       deleted (a throw would have kept them), and a thread whose upload
       fails for a reason of its own is left an hour (`tb status` counts
       them) while the rest go on.
     - addText's same-stretch check let a stretch overlapping a file in;
       now a stretch must start just past the mark, never over a file
       still there, or say `gap` (only a thread moved here does), which
       the mark records in `holes`, as it does a file a move had no room
       for. A rewind across a move-in note drops the other runner's file
       that holds it, and that stretch is a hole said, not text lost
       silently: this runner can't send it again, as only the other knew
       its secrets.
     - The reader stage 3 runs inside Convex checks a header's bounds and
       inflates a block to no more than its row's length allows.
     - A runner key not allowed yet waits plainly (`tb status`: waiting
       for the main Mac to allow it) instead of failing every half hour.
     - addText and dropText take only thread ids, and the owner key can't
       upload for an id with no thread.
   - Round 2 of the same reviews (18 Dec) found three more things that
     blocked landing, and what changed:
     - At the cap or a runner key's allowance, the first thread with
       anything to send stopped the whole look, so the drops of threads
       after it (a secret found, a tool withheld, a rewind) never ran
       while the cap held. Now every look does every drop due first, for
       every thread, and only then sends; reaching the cap or the
       allowance, or not being allowed, stops the sending for a pause and
       never the drops, which go on every look.
     - "Which values has this text been looked at for" claimed more than
       it had: a value marked looked-for before Convex's marks were read,
       with the index made again, after a move-in, or gone and back
       during a look. Now one rule holds for every thread: every piece up
       to how far Convex may hold it has been masked with every value
       known now as it went up, or looked at for it since. The index keeps
       each value it has known by a keyed hash (never the value) with the
       epoch it was learned in, and each thread a `cov`: the epoch up to
       which the rule holds. A stretch built sets it (masked with every
       value known); text Convex holds that this index didn't build (a
       mark read past what it sent, a move-in's text before its note, an
       index made again) sets it to 0; a thread's look raises it to the
       epoch it looked up to, unless something lowered it meanwhile. A
       piece whose scrub masked a value newer than `cov` as it was indexed
       counts as found, since the copy in Convex may not have had it
       masked. A value gone is forgotten once anything is built or looked
       at without it, so if it comes back it's new (round 4 below: except
       in the first three minutes after a start). A look's
       progress through a thread, the piece before included, stays in
       memory; a restart mid-thread looks at that thread again. A
       stretch's values are sent to the index worker just before it's
       built, so it's masked with a value learned a moment before.
     - The bound between a value learned and the old text holding it
       gone from Convex: the values reach the index worker within 5 s
       (at once, for a stretch about to be built); the look gets at least
       one slice in four of the worker while live threads are being
       indexed, else up to half a core; it went through the 200 threads
       above (162M characters) in 5.3 s at full speed, so all of Mike's
       text, once all uploaded (about 1.7G characters), takes about a minute
       of work, two at half a core, four at a quarter; then the next
       look of the upload (every 30 s, drops first, cap or no cap) drops
       it.
     - An index built again or a thread file read again dropped a
       moved-in thread's text from 0, the other runner's included, for
       good. Now an index built again keeps what the upload knew of each
       thread (how far it sent, `cov`, a pending redo) and redoes
       nothing: its text in Convex is still what it was. A file read
       again redoes what this runner uploaded, from its move-in note,
       once the index has read the whole file. This runner has the
       earlier events too, but uploading them would mask them with its
       values, not the other runner's, so it leaves them.
     - Smaller ones: a private thread is dropped from Convex once, only
       if it may have text there (it was indexed, or Convex has a mark
       for it), then remembered as cleared, so a runner key's private
       threads no longer call dropText every hour; a thread with no mark
       is asked about (`archive:textThread`) before anything of it is
       uploaded, so one Convex won't take costs no upload; a stretch whose
       files didn't all go up has the ones that did deleted at once
       (`archive:discardText`); building a stretch that fails (a row that
       won't inflate, a block that won't fit) is that thread's fault, not
       the whole upload's; part numbers can't push a file over the size it
       fitted in; a block holds at most 4M characters (a note past it),
       so a reader inflates at most 12 MB; a live thread's held stretch
       isn't built again until there's more; holes joined past 100 are
       said to be `mixed`; dropping the index's full-text table for a
       rebuild left one of its tables behind (an SQLite quirk with
       `contentless_unindexed`), which made building again fail, a bug
       since stage 1.
     - The least a file counts as is 4 KB, not 16 KB, and a live
       thread holds short turns together (above). For a thread of 100
       short turns (about 8K characters, 2.5 KB compressed, each): turns a
       minute or two apart go about 3 to 5 to a file, so 20 to 35 files
       of 7 to 12 KB, about 250 KB counted for 250 KB stored; turns more
       than five minutes apart are a file each, 100 files counted 400 KB
       for 250 KB stored (16 KB a file counted 1.6 MB). At 4 KB the byte
       caps would allow 179,200 files (76,800 a runner key), so for small
       files the file caps (50,000 and 20,000, the rows' bound) bind
       first; for the usual backfill file of about 250 KB, the bytes do.
   - Round 3 (19 Dec) found three more that blocked landing, and some
     smaller ones:
     - An index from stage 1 has no `vm` on its pieces (which values its
       scrub masked), and every such piece counted as holding a new
       value, so every value learned would have dropped and sent again
       every thread, forever. Now a stage 1 piece counts so only in a
       thread whose text in Convex this index hasn't vouched for (`cov`
       0) and only if anything in it was masked (`[REDACTED]`); text this
       index built from that piece was masked the same way. (Round 4
       narrowed it to pieces before a move-in note.)
     - A thread the index was still reading a slice at a time (a big file,
       just moved here or read again after a rules change) could be
       uploaded or dropped before its "Moved from" note was read, with
       the other runner's text taken for this runner's: sent masked with
       this runner's values only, or dropped from 0 for older rules. Now,
       until the index has read all of a thread's file, the upload does
       nothing for it but a drop a redo asks for (a secret, a tool
       withheld, a rewind): no question to Convex, no rules drop, no send.
     - A stretch built past what the index knew was sent (an index made
       again under an uploader still holding Convex's marks) set `cov` as
       if it vouched for the text before it. Now `cov` rises only for a
       stretch built from the thread's very start or just past what's
       vouched for; one past that sets `cov` to 0 and the thread is looked
       at. When the index worker starts again the uploader reads Convex's
       marks again and gives them to it before anything more is built. A
       file read again from the start also sets `cov` to 0, its rows being
       new.
     - Every write of `cov`, `sent` and `vm` was gone over against the
       rule above (round 2); the review report lists each and why it
       holds.
     - A value missing when the runner starts (a folder that answered
       late) and back soon keeps its epoch, so nothing is looked at again
       for it (round 4 below has the rule as it is now). Which values a piece's scrub
       masked is checked, not only guessed: unless the values found
       account for the whole mask, it counts as the newest.
     - A value learned makes a live thread that already holds it masked
       (an answer to `ask_secret` the agent quoted) redo its newest
       stretch once: the index can't tell text it built from text it
       didn't. Cheap, and it never drops another runner's text past what
       a secret found would.
     - What's guaranteed for text from before a move-in note: Convex keeps
       it as the other runner uploaded it, under its rules and values.
       This runner drops it from the first event where it finds a value it
       knows (in its own copy, or masked there by its scrub as it went in),
       a tool withheld or a rewind. It doesn't drop it for a pattern its own
       newer scrub rules redact that the other runner's didn't: its copy
       shows `[REDACTED]` there, which says nothing about what the other
       runner sent, and dropping every redacted stretch would lose most
       moved threads' history. Stage 3 can rebuild that text from either
       runner. Left as it is on purpose. One exception: a piece indexed
       by stage 1 (no record of what its scrub masked) before a move-in
       note, in a thread whose text Convex holds that this index hasn't
       vouched for, counts as holding a value if it shows `[REDACTED]` at
       all, a pattern's included, so it's dropped (round 4).
     - Smaller ones: a `stale` answer asks Convex for the thread's mark
       again, so its rules and how far it holds are Convex's and the index
       hears of it; `textThread` and `addText` check the thread is the
       runner's before saying it's closed (a runner key's own thread on
       its way out is refused, so only the owner key is told `closed`);
       a stretch is at most 16 files on both sides (one constant); a
       finished catch-up lets a look start at once; threads no longer in
       the index leave the live list; a look keeps only the tail of the
       piece before.
     - Not changed: the route takes 600 upload URLs an hour a runner. A
       live thread sends at most a file every five minutes, so about 50
       threads busy at once reach it; then sending pauses 15 minutes
       (drops go on every look) and the text goes in the next hour. Rare
       enough not to raise it.
     - A rebuild for the index's FORMAT alone redoes nothing in Convex. Any
       change to what's withheld, scrubbed or cut out of a document that
       Convex's copy must follow needs `SCRUB_RULES_VERSION` bumped, which
       drops and sends again this runner's text (tested).
   - Round 4 (19 Dec): Opus found nothing blocking; Neon two, now fixed,
     with the smaller ones from both:
     - SQLite gave a dropped thread's number to the next thread in, and a
       look that spans slices kept only the number, so it could go on in
       another thread, or the same thread read again, and record it looked
       at with most of it unread. Thread numbers now come from a counter
       in the index and are never used again (an index near the end of
       them is built again at a start), a look carries the thread's id and
       number and stops with nothing recorded if its row is gone or not all
       read, and the worker stops a look whose thread it drops.
     - While building waited for a missing value, each look asked Convex
       about every thread not yet uploaded, thousands on Mike's Mac, and
       held the drops behind that. Now the index says up front that it's
       waiting (`tb status` shows it), and that look does its drops and
       nothing else. Apart from that, a look asks about at most 8 threads,
       and each question counts against the look's share of stretches
       (20 for live threads, 4 for the rest) whatever comes of it, so a
       look with no live thread asks about at most 4. A look
       makes at most: 400 pages of marks (once an hour, after a pause, or
       when the index worker starts); for up to 50 private threads and
       every thread with a drop due, dropText until done (one call each,
       200 files a call); then at most 8 questions (4 with nothing live) and 24 stretches between
       them, each up to 16 files (two calls each) and one addText. The
       first stretch of a thread with no mark now costs two of the share,
       so a first backfill goes about half as fast as before.
     - The hold, as it is now: for the first three minutes after the
       index opens, a value known before and missing now (a folder that
       answered late) is waited for. Meanwhile no stretch is built, and a
       look only starts on a thread already looked at for every missing
       value (`cov` at or past their epochs), so a look for a value learned
       meanwhile goes on at once for nearly every thread. One back within
       those minutes keeps its epoch. After them nothing waits: a value
       gone (a key rotated, a .env rewritten every minute) is forgotten
       at the next stretch or look, and back it's new. Worst case between
       a value learned and the old text holding it gone from Convex: 5 s
       to reach the worker, then, only within three minutes of a start
       and only for a thread not yet looked at for a missing value, up to
       those three minutes, then the look itself (about a minute of work
       for all of Mike's text at full speed, four at a quarter core), then
       30 s to the next look of the upload.
     - A stage 1 piece counts as maybe holding a value only before a
       move-in note (and only in a look from `cov` 0, and only if it shows
       `[REDACTED]`, a pattern's included): anywhere else Convex's copy
       was built by this index from that piece. So a runner that knew no
       values when its threads first went up no longer sends them all
       again on its first value.
     - After a stale answer, what Convex holds is vouched for by none of
       it (`cov` 0), even below what the index recorded sending.
     - A thread whose settled seq stays below how far Convex may hold it
       (a file read again shorter, a tool the other runner left open
       before a move) was never looked at. Now a look needs only the
       whole file read; it marks such a thread to redo from just past its
       settled seq (dropping nothing of the other runner's, which went no
       further than its own settled) and looks at the rest.
   - Round 5 (19 Dec): Opus LAND, Neon one blocker, fixed with the rest:
     - A look's share was copied for each thread and given back only if
       its send ended normally, so a thread Convex refused (or any fault
       after a question or an upload) used none of it, and one look asked
       about every refused thread. One share now serves the whole look,
       used up however each thread's send ends.
     - A refusal is remembered in the index (`refusals`), across
       restarts (round 6 adds two short first waits). The thread is asked about again after a day, doubling
       each time to at most 16, each wait a fixed-per-thread half to whole
       of that so they don't come due together; or, once it has new
       events, an hour after it was last asked (sync may have given
       Convex its row since). Accepted, it's forgotten. A runner with
       2,000 threads Convex refuses and nothing else to do asks about them
       all once (4 a look, about four hours), then about 2,000 the next
       day or two, falling to about 170 a day once the waits reach 8 to
       16 days (within a month), plus 24 reads of the marks: under 200
       Convex calls a day.
     - A stale answer tells the index at once that none of the thread's
       text in Convex is vouched for (`cov` 0), even when that was the
       look's last stretch.
     - A thread being cleared (`closed`) is left ten minutes, so the rest
       of the backfill goes on behind it.
     - The hold at a start runs on a clock that never goes back.
     - A thread whose settled seq is below how far Convex may hold it has
       `sent` brought down to it with the redo, so a later value doesn't
       drop the same nothing again. (Undone in round 6: it fought the
       move-in rule.)
     - A look on a thread being written to waits where it is (a second
       at a time) while the thread is part read, and goes on from there,
       never starting over: it finishes after its own work plus the time
       the thread spends part read, which lasts as long as reading its
       newest events (longer only while that thread's indexing is failing
       and waits out its backoff, at most an hour). (Round 6 parks it
       instead, so it doesn't hold up the others.)
   - Round 6 (19 Dec): Opus LAND, Neon one blocker (also Opus's), fixed
     with the regression both named and the smaller ones:
     - A look waiting on a thread being written to held the only look, so
       one busy thread stopped every other thread being looked at. Now the
       waiting look is parked where it is, nothing recorded (the thread
       still owes it, `cov` unchanged), and the looks go on with other
       threads; it goes on ahead of any other once its thread is read to
       the end (or tried again each second), so a busy thread's look still
       gets through. The worker sleeps no longer than until a parked look
       is due. A thread left part read is always queued to be read to the
       end: a file that won't open says so and is tried again, and a
       `catchUp` out of time goes on with the live threads.
     - Round 5 brought `sent` down to `settled`, which the move-in rule
       (`sent` raised to just before the note, `cov` 0) raised again at
       the next event: a read again and a drop per event. `sent` is only
       ever raised again. Writes of `sent` now: raised to `moved_in - 1`
       by an old index's migration and by each `catchUp` (with `cov` 0 if
       that's past it), raised by `noteSent` (Convex's mark) and by a
       stretch built (`chunk`); carried as it was when a thread's row is
       made again (`kept`, a file read again). Nothing lowers it. The
       redo from just past `settled` is set once for each `sent`
       (`past`), so later events, looks and values don't set it again.
     - A thread Convex refused (asked, or a drop) was a thread fault, left
       an hour, and its drops with it: a redo or a thread made private
       waited that hour. A refusal is now only remembered (its backoff),
       and nothing left for a fault holds back a drop: private drops and
       each thread's redo go every look. A drop Convex refuses (not this
       runner's thread, so nothing of this runner's is there) waits as a
       refusal does instead of being tried every hour; any drop Convex
       would take goes at once.
     - A refusal is asked about again after 5 minutes, then 30 (sync may
       not have given Convex the thread's row yet: a thread just made or
       moved here), then a day doubling to 16, each a half to whole of
       that. Steady state is as round 5 said: 2,000 refused threads with
       nothing else to do cost about 6,000 questions the first day (three
       each, 4 a look), about 2,000 the next day or two, and about 170 a
       day once the waits reach 8 to 16 days, plus 24 reads of the marks:
       under 200 Convex calls a day.
     - Smaller ones: `addText` answering `closed` leaves the thread ten
       minutes as a question's answer does; a stretch counts against the
       share before it goes, so a failed upload counts too; a thread's
       refusal is forgotten when the worker drops the thread (deleted,
       moved away).
3. **Index segments and the search action, the main Mac's threads
   only.** With the budget, the completeness line, the box-key refusal,
   the exact-match path, deletions and rewinds, the secret purge, and the
   upload of older threads, as "Building and tidying the index" has it.
   After tests 2, 3 and 4. Built in pieces:
   - A1 (19 Dec, API 152): stage 2's last carry-overs, and the limits.
     The owner's text limit (`archiveSettings`, `archive:setLimits`,
     `tb archive limits`, 450 MiB by default) replaces the fixed 700 MiB
     cap; the backfill stops at 65% of it, new text pauses at it (the
     runner's pause is now new text only), re-sends go on up to 64 MiB
     past it, and drops never wait. A mark keeps `high`, how far its
     stored text reached, and a runner's drop keeps the mark at -1 rather
     than deleting it, so a re-send is known by Convex's own mark; a
     private thread's drop, and an older runner's, still delete it. A
     drop Convex refuses backs off to days, and a redo of a thread none
     of whose text was ever in Convex calls nothing. `tb status` says
     which of these the upload is in.
   - A2 (19 Dec, still API 152): A1's last carry-overs (a refused
     private drop is never taken as nothing to drop, a refused drop reads
     the marks early once until a drop of it goes through, and no answer
     shows another runner's `high`), and Convex's groundwork: the `rev`
     and `num` counters, thread numbers (`archive:nums`, unused yet), `rev`
     and `uploadedBy` on text files, `rev` on marks, and uploads of a kind
     (`text` or `index`) counted apart. Nothing new is called by a runner,
     so no version bump.
   - Open for piece B: index bytes count against the text limit and a
     runner key's 300 MiB allowance (as designed), so once indexes exist
     text is refused before `L`. And with the default now 450 MiB, the
     free-plan sum (450 MiB of text, 1.1 `L` with the index, the re-send
     margin, pictures and a move) doesn't hold while a replaced index set
     and its replacement both exist: piece B decides the ceiling or the
     order of deletes before it uploads an index.
   - A3 (19 Dec, API 154): the rest of piece A, the runner's side up to
     segments on disk. Built:
     - The segment format (`archive-segment.ts`, writer in
       `archive-segment-build.ts`) as outlined: 2 KiB dictionary slots
       read as a 4 KiB window, tokens as FTS5's `unicode61` makes them
       (a table generated from this SQLite, `archive-tokens.ts`; a test
       holds it to FTS5 at every code point), cut at 64 characters and
       128 bytes, a unix minute a posting (clamped into a u32, NaN
       undated), 8 MiB parts (`PART_BYTES`) up to 256 MiB, up to 4
       repacks with a new seed and then a failed build. The reader
       refuses a bad front header, an oversized number or a term count
       its bytes can't hold before it makes anything for it.
     - In `index.db`: `ze` on each row (the epoch it's known clean of),
       the `rows_ts` index, `confirmed` (what Convex says it holds of each
       thread: through, high, rev, holes), `nums`, and `dirt` by UTC day.
       Every cause touches its days in its own transaction: an insert at
       or below the mark, a delete (a file read again, a rewind, a cut, a
       withhold), a mark moving either way, holes changing, a rev the
       index hadn't heard of, and an ok for a stretch. A period of
       plan(now) is dirty when any of its days is, so a midnight or a
       month end never leaves a period of an old layout to build. Only an
       answer about this runner's own mark changes `confirmed` (Convex
       always gives `rev` and `holes` for that, stale answers included,
       and neither for another runner's); one that leaves out holes
       leaves them as they were. An existing index opens without a
       rebuild: the new column and tables are added, the `rows_ts` index
       is built once at that open, and the first marks read marks every
       day holding Convex's text dirty.
     - The build (`archive-build.ts`) keeps one rule, written at its top:
       a segment holds only text this runner scrubbed and uploaded itself
       (from the first seq it may send, past a move-in note, as the
       upload goes by, and only of a thread whose whole file the index
       has read, as the upload waits for, with nothing owed to Convex: no
       `redo` or `again` the upload hasn't dropped yet), that Convex still holds as far as it knows when
       the build ends (up to the mark, in no hole, mixed ones included),
       checked against every value known and the private set as the main
       thread knows them when the build ends. One check holds it:
       `buildMark()`, the values' epochs, the private set and a count of
       every removal (a row deleted or put again, a newer move-in note,
       Convex holding less),
       taken at the snapshot and compared at every slice and at the end,
       after the main thread has waited out a look at the folders that's
       due, then swept for private threads and sent its values, in that
       order, so a build is as fresh as the uploader is when it builds a
       file. Anything changed aborts the build, which is run again (3
       tries). Steps 1, 2, 4 and 5, in the index worker a 50 ms slice at
       a time, one build at a time from its snapshot to its end, into
       `archive-search/build/` (0700, files 0600), which goes when the
       build ends however it ends and at the worker's start. A row not
       known clean of every value known is masked as `chunk()` masks it
       and, found clean, stamped at `buildGen`, never above. A thread
       with no number yet is left out and counted; a period with no words
       writes no segment.
     - Thread numbers come from `archive:nums`, called only from API 154;
       against 153 or older nothing is built and `tb status` says so.
     - Only `tb archive build [--period <date>] [--keep <dir>]` and tests
       start a build, and a finished build is thrown away with its days
       still dirty: step 3 (Convex's live segments, `builtRev` is 0 until
       then) and steps 6 and 7 (the upload, `putSegments`, clearing a
       built period's days not touched since its snapshot) are piece B's.
     - Found while building: the outline's "one-step probe" reads two
       slots, so a term's entry is in its home slot or the next, and
       the dictionary has one slot more than it hashes into so the last
       home slot has a next; the dictionary needs no order, so nothing is
       sorted. A slice stops after the piece of work it's in (a row, 64K
       characters of its words, a few thousand terms or a megabyte of
       the segment written out), so it can run over: on a copy of the
       real index the longest was 84 ms against 50.
   - A4, fit to run unattended (nothing uploaded or scheduled yet):
     - Making a thread private (`exclude`) is one transaction, and a
       thread already out is a no-op; a ready index worker that can't
       record one ends (lost), so the next one's start records it before
       anything reads the thread. A start records its exclusions a part
       per call (`init`, then `initMore`, about 10 s each), so a long list
       never runs into one call's time limit; nothing is indexed meanwhile.
       One that fails at every start keeps the index down (failing closed):
       `tb status` says so and which step, and the log says it once.
     - Each worker remembers the values it was sent (`valuesKey`).
     - The rule's (d): a thread is built only if nothing is pending for it
       anywhere when its period's build ends, and the end CHECKS: it never
       reads a thread or applies a cut (four rounds of an end that read
       the files and applied the runner's cuts itself, around the main
       thread's ordinary path, each found new ways for withheld, cut or
       secret text to get in). The main thread's flushes go one at a time
       (at most one waiting); one that throws puts back what it took and
       fails that try, and one that keeps throwing is tried again at 2 s,
       doubling to 60 s, and logged once a run of the same error. At the
       snapshot a thread unsure (dirty, held, or taken by a flush under
       way), failed, in the backfill or being read for read_thread is left
       out. At the end: a flush; then `buildSettle`, answered once none of
       the snapshot's threads is live or urgent (ordinary reading does the
       work; not the backfill, which can sit behind older threads at half
       speed) or after 10 s; then the private sweep, the values fresh, and,
       with no wait between, the values, `unsure` and every thread's cuts
       posted with buildEnd. No second flush: what's heard since stays
       unsure. The worker, reading no file and writing nothing, takes a
       snapshot thread as clean only if it's listed (one made private in
       the sweep's yields, or moved away before its drop, isn't), not
       unsure, in no queue (live, failed, backfill, urgent), read with the
       listed cuts, read whole, owing Convex no redo or again (a look can
       set a redo mid-build without moving buildMark), and its file is as
       read: the same size, inode and mtime (`.delta`
       events are never written to the file, and the rest are read as
       they come, so a thread streaming tokens isn't unread). Any not
       clean aborts the period, named, and its next tries leave it out;
       such a try isn't one of the three a period gets when it changes
       under it, but a period has eight tries at most. If all are clean,
       finish checks buildMark. The cost is recall: a thread with an event
       in the last moments before the check, or anything pending, is left
       out of that period's segment for that build and is in the next. A
       thread whose file can't be opened and whose cuts changed (since A5,
       other than by one added) or that's part read fails its read in ordinary indexing too, rather than
       saying it's done with them unapplied (a passing EMFILE or EACCES
       mustn't clear a pending cut). Rejected: a read-only "peek" at a
       thread's unread lines for anything that takes text back
       (DocBuilder's retract needs the open tools' state, replayed from
       byte 0). A thread streaming all through never stops
       a build ending.
     - One period per build: each its own snapshot, nums, slices, fresh
       checks and end, its own three tries, and the one-at-a-time guard
       around them all. The periods are laid out once and each built as
       laid out: one gone from plan(now) by its turn (a midnight or a
       month end) is skipped as stale. A period changed under it three
       times is left out (`gaveUp`) and the rest go on; a later one
       failing says which periods' files `--keep` holds, and a build that
       built nothing and gave one up exits 1. Its calls, slices and end
       alike, answer after 20 s at most (`going`), whatever the worker's
       doing, so the 5-minute call limit only ends a stuck worker, never
       one that's working. Live threads
       still come before every slice, so one waits at most a slice (50
       ms, longer by the piece of work it's in) plus a period's snapshot
       or end. `tb archive build` ends with a total line.
     - Memory: the workers' young generation is held to 12 MiB, and a
       row's text is inflated in one piece of zlib's output. On a copy of
       the real index (its biggest month, November: 118 threads, 87,000
       rows, 14.3 million tokens), a build in a worker peaked at 380-391
       MiB of the process against 517-524 before, in the same 8-10 s; a
       bare process with the index open is about 109 MiB of that. What
       holds the rest is V8's old generation (about 190 MiB committed for
       60-80 MiB live: it grows ahead of the garbage text makes), the 32
       MiB postings arena and the native code. Under 300 MB needs the old
       generation capped (120 MiB gave 287 MiB), which could end a bigger
       month's build out of memory, so it isn't: piece B plans for 450 MB
       a build, and the total line's heap figure shows a month nearing it.
       The young generation's cap costs ordinary work nothing: on the same
       copy, catching up 60 threads (41,811 events) took 21.6-22.1 s with
       it and 21.5-21.9 s without, peaking at 180-190 MiB against 231-341;
       120 searches took 28.8-32.6 s against 30.1-34.5, at 200-203 MiB
       against 245-250. A row's text is inflated to at most 3 bytes a
       character of its recorded length (512 MiB at most).
   - A5, cuts applied in the order they were made (a bug in ordinary
     indexing, with or without a build):
     - The main thread reads a thread's record again after its last wait
       (`flushIds`, `reconcile` and `range` wait on the folders' secrets)
       and posts those cuts, with no wait between the read and the post,
       so a later message never carries older cuts. One gone meanwhile is
       dropped (excluded if private); one moved to another folder is
       marked again (`flushIds`), held (`reconcile`) or not caught up
       (`range`), so its new folder's secrets are read first.
     - The index worker keeps each thread's newest cuts (`cutsById`), set
       by every message that carries them in the order they arrive, and
       every read (live, backfill, a failed one's retry, read_thread's)
       takes them from there; a read done clears the thread's queue
       entries only if nothing's come since (`needs`). Reads are
       synchronous, so the cuts a read used are always the newest when it
       ends; the check is kept as a guard. Only a file that's gone (ENOENT)
       lets a read say done without reading; one there but unreadable
       (EACCES, EPERM: mode 000, root's after a sudo) or a passing EMFILE
       fails, its added cuts applied first, and is tried again after the
       backoff, so it never spins in `live` or blocks the backfill (before
       A5 it was marked read). A read done that still needs more means
       the file changed since. A failed thread whose cuts change is
       due at once (its tries, and the longer wait after its next
       failure, kept; the same cuts again change nothing). A thread dropped, excluded or
       left off reconcile's list leaves no entry (live ones included,
       which closes A4's open point), and a read_thread catch-up asked
       for before its drop doesn't read it back in.
     - A last line half written no longer leaves its thread out of a
       build: the end compares the file with the size recorded when it
       was read (as `needs` does), not the offset of the last whole line
       (an accepted trade-off: that line's event isn't in the period
       until it's whole and the period is built again).
     - `flushIds` looks for threads gone again after its wait, so one
       whose record is briefly missing then is dropped, losing what the
       index knew of its upload (`sent`, `redo`, `again`, `cov`), though
       nothing in Convex; no case that does it has been found.
     - A thread made private during a wait is excluded (so Convex's copy
       is taken out) before any message that leaves it out: `dropGone`
       excludes anything private, and reconcile sends what's gone since
       its first look through it before the list. read_thread of a thread
       gone or private after its wait answers as for one it never had.
       The end's `buildSettle` timer answers whatever the clock says.
     - `buildSettle` has its own timer, so its limit holds while the pump
       sleeps (30 s after a look that threw); the end's check or
       `finish()` throwing still takes the build's temp files away; a
       flush that throws re-arms the timer for threads heard while it ran.
     - A thread whose file is gone and whose cuts were only added since
       it was read whole has them applied to the rows it holds (dropped,
       redone in Convex from the lowest); a cut taken back still needs
       the file, so its read fails and is tried again.
     - Left as it is: a thread already queued can be read past an event
       quoting a value its folder's look hasn't sent yet, so the local
       rows hold it unmasked until the thread is read again. Nothing
       leaves the Mac or shows that way: uploads (`chunk`), builds (rows
       older than the newest value are masked as they're read) and
       answers (the main thread's scrub) mask with the values known then,
       and the thread's own events file holds the value as written. The
       only trace is that a search for the exact value finds the thread
       (its text masked).
   - A6, what A5's reviews left:
     - read_thread checks the thread is still here and not private just
       before each read of its rows, whichever way it got there (the
       folders' look timed out, its folder unread, made private during
       the catch-up), and answers as for a thread it never had.
     - A failed thread whose cuts change in reconcile's list is due at
       once, as one changed by an update is (not a held one; the same
       cuts again change nothing).
     - A thread whose read fails is warned in words that are the same for
       every thread failing the same way (the errno, or the message with
       its paths taken out), the thread and the full error alongside, so
       a burst (EMFILE across hundreds of threads) is one message to the
       log's and Sentry's limits.
     - A thread made private after the sweep looked at it but before
       reconcile's first look is in neither of its lists: reconcile now
       excludes any of the runner's threads not listed that's private
       now, before the list goes, as the next sweep would. Before, the
       list dropped its row, and the sweep's exclude then found no row
       and didn't say Convex may hold its text. It's the sweep's own
       exclude, earlier: a thread never indexed still records nothing
       Convex is asked about.
     - The snapshot also leaves out a thread whose file isn't as read
       (more written, replaced, gone), the file part of the end's check:
       the end would leave it out and cost the period a try. The end's
       check is unchanged. Left-out threads aren't counted in a build's
       result (none are), so these aren't either. On a copy of the real
       index (4,578 threads, 1.8 GB) with this Mac nearly idle (one
       events file written in the hour), every period built on its first
       try with and without it (about 195 s for all six periods; the
       biggest, 8 December's week, 771 threads, 56-58 s; November, 116
       threads, 23-27 s), so the saving there was nil; it counts when
       threads are written faster than the worker reads them.
   - Open for piece B (from A5): each thread left out costs a full
     rebuild of its period, to settle before builds are scheduled (A6
     moves the file check to the snapshot; a thread written during the
     build still costs a try); and read_thread of a thread moved to
     another folder during its wait shows the rows already indexed,
     without the new folder's catch-up.
   - Open for piece B (from A4's review): `live` isn't in the snapshot's
     leave-out set (buildSettle waits for it, and the end leaves out one
     still live); an event written after the end's post is in the segment
     until the period's next build (its period is dirty again), the
     upload's exposure, so piece B checks the worker's mark and runs the
     end's check again just before it uploads; and the layout is checked at
     each period's start only, so a build across a UTC midnight can make a
     segment of the old layout, which piece B drops (anything not in
     plan(now)).
   - Open for piece B (from A4's third review): held threads now flush on
     every thread.updated, and each such flush can wait up to 30 s while
     a look at the folders runs; a draining runner's cuts still only in
     its memory are invisible to the end during a handover, and one whose
     `store.save` failed still notifies, so `keptRecord` reads its stale
     thread.json.
   - Open for piece B (from A3's review): a build "ends" as the main
     thread's last look at the values and private threads starts, so
     piece B checks the worker's mark (`buildMark`) once more just before
     it uploads a segment, and throws it away if it changed; a build of a month as big as the real November peaks at about
     385 MiB (A4, from 518), so plan for 450 MB; `sendValues` may start a look at the folders it
     doesn't wait for, when the sweep crosses the refresh time (as the
     uploader does); a planned period with no live segment that matches it (a layout
     changed at a midnight or a month end, nothing touched since) is
     also to build; the uploader now waits on the index taking each of
     Convex's answers (`confirm`) before its own bookkeeping, and a
     failed index call holds that up until the next look; and a piece
     cut short in Convex (`TOO_BIG`, `CUT_SHORT`) is built from its whole
     row text, so a segment finds words Convex's copy doesn't show (the
     show step hides them).
   - Open for stage 4 (from A3's review): only the runner that uploaded
     a stretch (`uploadedBy`) can index it safely, as only it knew the
     secret values it was scrubbed and masked with. So after a move, the
     text before the move-in note is in no segment: the new runner never
     builds from it, and the old one has given the thread up. Until
     stage 4 handles it, it isn't findable through segments, and the
     completeness line must say so.
   - Next: segments in Convex (piece B, the open points above), then
     search on the Mac (API 154).
4. **Other runners.** They publish (the ownership check, the caps,
   moves), and the owner can grant them search. After test 5. Whether a
   granted runner may read a whole thread from another runner is decided
   here.
5. **Phone and website.** "Search all history" through the same action.
6. **The setting for how long Convex keeps things**, and the cap.

Left out of the first version: ranking by how close the words sit, and a
second home for old files.

## The tools agents get

What they use in Agent Archive today, by share of lookups: search 38%,
"context for this question" 20%, read a thread 16%, the user's own
messages 11%, recent threads 5%. The last three are mostly in Convex
already (`messages`, `threads`), behind `list_threads` and `read_thread`
in `runner/src/threadbear-mcp.ts`, which today match titles, previews
and keywords and return messages only. So the work is one new search
tool, and `read_thread` learning to return tool calls and results for a
range of a thread.

What Agent Archive did on Mike's Mac outside agent chats ("computer
history", 9% of lookups) is not part of this. It stays with Agent
Archive on Bruce, as do sessions run outside Threadbear.

## Still to decide

1. **The name.** "Threadbear Archive" is Mike's. Threadbear already
   calls putting a finished thread away "archiving" it, so "search the
   archive" can be read as searching archived threads only.
2. **Whose default.** A switch the user turns on. Making it standard is
   a later call.
3. **Encryption.** Not encrypted, as messages aren't. The search runs
   inside Convex, so it has to read the index.
4. **One index format or two on the runner.** SQLite's index with
   positions is 28.8% of the event text (4.6 GB a year on Mike's disk).
   Opus would use this plan's own format locally too and drop SQLite:
   one engine and one ranking, at 12.5%. Decide after stage 3, when the
   format exists.
5. **The two open points under "A secret found later".**
6. **When Convex ships its analytics features** (Mike, 16 Dec: "next few
   months"), whether they can replace the index files.

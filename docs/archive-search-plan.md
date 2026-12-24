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
  change. A dirty period is rebuilt: the open hour about every 10 minutes
  while it's dirty (today is laid out in parts since S9, below),
  any period within 15 minutes after a drop, a closed one after an hour
  quiet when it only grew. A build that fails, or one interrupted by a
  value learned meanwhile, uploads nothing and leaves its periods dirty.
- **Deletes need no rows.** Every text file carries the number of the
  upload that wrote it (`rev`, one counter for the deployment) and the
  runner that uploaded it (`uploadedBy`), and every segment the `rev` it
  was built at. A search shows a hit only if Convex holds that text now,
  uploaded by the segment's runner, in a file no newer than the segment,
  of a thread not being cleared (the exact rule is guard 8 of piece B's
  design, below): text dropped or sent again since is hidden at once, and
  found again once its period is rebuilt. A thread cleared is hidden by
  the same rule; one moved stays findable through the old runner's
  segment until that runner gives it up and rebuilds.
- **Swaps.** A changed set of segments replaces exactly the live ones it
  names, or is refused (any other set live: an older build after a newer
  one). Replaced files are deleted after a short wait, as a search in
  flight may be reading them.
- **Convex tidies only for a runner that has gone**, as before.

**Limits (stage 3, API 152).** The owner sets how much text the archive
may hold, `L`, 450 MiB unless set (`tb archive limits 10G`). The default
fits Convex's free plan, 1,000,000,000 bytes of files for everything:
450 MiB of text, the 64 MiB re-send margin, 150 MiB of pictures for each
of two runners and a move's 120 MiB come to 934 MiB (979,369,984 bytes).
Threads from before stop going up once text is at 45% of it (65% before
stage 3's S7), so there's room for the search index and what's new; live threads go on to `L`; at `L` new text waits. Text sent
again (a secret found in it, a tool withheld, a rewind, newer rules)
isn't held back by the 45% stop or by `L`: Convex knows it's a re-send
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
behaves as before: no stop of the backfill, and no re-sends past the cap.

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
test 4; test 1 confirmed that a byte range is billed at the bytes it
returns (as File Serving egress) and each fetch as one function call:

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

1. **Byte ranges on a hosted deployment.** Passed, 21 Dec 2026. On
   Mike's own, 18 Dec: a 16-byte range of a 1.4 MB file returned 206 and
   16 bytes, and twelve 64 KB ranges in parallel took 0.3 seconds. Then
   on three throwaway projects in Sydney (deleted since), each with one 4
   MiB file of random bytes:
   - From inside an action (`ctx.storage.getUrl` and `fetch` with a
     Range header), 50 ranges of 64 KiB: 3,276,800 bytes asked for,
     received (all 206) and billed, a ratio of 1.00. The usage page bills
     it as data egress under "File Serving" (there is no separate file
     bandwidth line any more). The same 50 from outside with curl: 1.00.
   - Whole files from an action, 5 fetches: 20,971,520 bytes billed. A
     whole read with `ctx.storage.get` is billed too, as "User Function
     Reads", not File Serving.
   - Each fetch of a storage URL is one billed function call ("Storage
     API"). Uploads aren't billed as egress.
   - Inside the action, 26 ranges one after another took 1,066 ms (about
     41 ms each); 12 in parallel, 55 to 66 ms a batch.
   - Usage took about an hour to show.

   So nothing caps a stored file's size for billing: `SEG_MAX` is only
   for the swap's peak (piece B's design), and the part size and parts
   per segment are for uploads and memory.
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
     cap; the backfill stops at 65% of it (45% since S7), new text pauses at it (the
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
     order of deletes before it uploads an index (piece B's design: guard
     10 and `SEG_MAX`).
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
   - B0 (21 Dec), piece A's small leftovers, before the rest of piece B
     (runner only, no API change):
     - A failed thread whose cuts changed while it was held is tried
       again as soon as the hold lifts, though the cuts it's then sent
       are the ones it already has (it waited out its backoff before).
     - A read failure's words: a `node:sqlite` error is said with
       SQLite's own name for it (`ERR_SQLITE_ERROR: database is
       locked`), so one kind no longer hides another for an hour behind
       the same message; a path under the data folder, the threads folder
       or home is taken out whole, spaces and all ("Application
       Support"), as is a quoted one, so its tail no longer makes each
       thread's message differ (`archive-fail-words.ts`).
     - read_thread of a thread moved to another folder during its wait
       waits for the new folder's secrets in turn (three times at most)
       and then catches it up, rather than showing only what was indexed.
     - A held thread is flushed by a `thread.updated` only when its cuts
       changed since it was held; otherwise the minute's tick tries it
       again, rather than a flush that may wait 30 s on the folders at
       every update.
     - Tests added for what was untested: the hold branch above, paths
       in a message that isn't an errno one, a private thread never
       indexed (excluded with nothing for Convex to clear, no drop ever
       asked), a file gone or replaced at the snapshot, a period with
       every thread left out (no segment, said empty, still dirty), and
       read_thread's moved-folder case. The worker's comment on live
       threads at the snapshot now says what A6 made true.
   - Piece B's design (21 Dec, after three outside reviews of two
     earlier plans: each fix for "the segment holds only text that's clean
     as of the put", judged per thread against the main thread's state,
     opened new holes). The rule (d) that A4 to A6 built (left out at the
     snapshot when pending; the end's per-thread check) is replaced by
     this, and S5 deletes it.
     - **The invariant.** A live segment holds no word that this runner's
       text in Convex doesn't hold, at least as masked, and a search shows
       a hit only while that text is still there as the segment saw it. A
       removal is hidden as soon as it reaches Convex's text, and purged
       from the files by its period's next build. A removal not yet
       applied on the runner isn't applied to Convex's text either, so a
       segment exposes nothing the text doesn't; no thread is left out for
       being active.
     - **Its guards.** (1) The snapshot takes a thread's rows from its
       first own seq up to `min(confirmed.through, sent)`, in no hole, and
       below `redo` (rows below it are unchanged since they went up); it
       leaves out whole a thread not read whole (a moved-in one part read
       would be indexed with the other runner's seqs masked only with this
       runner's values), one with `again`, an excluded one and a held one.
       (2) What the index shows, indexes or sends of a piece is masked
       wherever it ever was and wherever a value known now is (S1: rows
       stay as they went in, the places masked kept beside them).
       (3) A build masks with the values known at its snapshot, and the
       whole `buildMark` (values, gone values, exclusions, removals) aborts
       it on any change, as now; no build before the values arrive or in
       the hold at a start. (4) Held threads (their folder's .env not read)
       are left out, sent with `buildStart`, no other round trip. (5) A
       piece Convex holds only as a `TOO_BIG` or `CUT_SHORT` note isn't
       indexed: one function decides a piece's fate for `chunk` and the
       build. (6) `builtRev` is the highest `rev` in `confirmed`, read in
       the snapshot's transaction: at least every stretch the build takes,
       below anything uploaded after it. `putSegments` swaps only if the
       live set is exactly the one it names; nothing else fences a stale
       build (one build at a time, none during a handover, and a refused
       put never clears dirt). (7) A build clears only the dirt touched
       up to its snapshot; every removal touches dirt in its own
       transaction, and a thread number arriving will too. (8) Show, for
       piece C, for a hit (num, seq) from segment S: the num's row exists;
       the thread has no `threadClears` row; the `archiveText` row holding
       seq exists with `rev` (none: 0) at most S's `builtRev` and
       `uploadedBy` S's runner (none: no match; a one-time backfill sets it
       on stage 2's rows of threads never moved, the rest hidden until sent
       again); applied per segment and per word, before words are
       intersected and hits deduplicated by (num, seq), the higher
       `builtRev` winning. Required of piece C's show step too (S4b's
       review): a hit is checked against the text Convex holds for that
       (seq, piece): a note of ours, a missing block, or a piece that
       doesn't hold the words is no hit (a build at a size limit's edge,
       or of a kept event recut at a rebuild, can index a piece Convex
       holds otherwise). Until S4c, a hit whose piece number has drifted
       (a recut kept event) is simply not shown. (9) Convex clears
       `archiveText` first of a thread's rows (S2); no counter of clears.
       (10) Room: a runner stages one put at a time, and only that put's staging may take the total
       past `L` + the shared margin, by no more than the live segments it
       replaces. A replacement that doesn't grow (bytes and files) always
       goes, even past a limit the owner lowered, while every segment it
       names is still live, unless the runner pays from an allowance the
       owner has taken back; a new segment, or what a replacement grows
       by, needs `total + new ≤ 92% of L`, the end kept for live text (S7's review; before it, `L`, and growth the shared margin); otherwise the
       put waits, the period stays dirty, and the log says so. No hollow
       segments.
     - **The swap's peak.** Old and new files are both stored from the
       upload until the old ones go 30 s after the put, so a segment is at
       most `SEG_MAX`, the shared margin (64 MiB; test 1 found no billing
       reason to cap a file's size, so this is the only reason), and a
       closed month is merged into one segment only if it
       fits; otherwise its weeks stay. The cost: a heavy user's searches
       read more segments, perhaps 30 to 40 after a year rather than 16,
       near the 30 that "What it costs" assumes. (Mike's had 45 after two
       months: S9.)
     - **What another computer can't find, and for how long.** New text:
       up to the upload's 5-minute hold, then the open hour's next build
       (10 minutes, more if it's past 3 MiB: S9) and its put, so 5 to 15
       minutes. A stretch dropped and
       being sent again: from the drop until it's back and its period is
       built (within 15 minutes of the drop); rows before `redo` stay
       findable; a scrub-rules bump sends everything again, so most history
       is unfindable for hours. A thread read again from the start
       (`again`): until it's all sent again. A held thread: while held. One
       with no number yet: until it has one and a build. A period waiting
       for room: its new text, until there's room. Before a move: findable
       through the old runner's segment until it gives the thread up and
       builds again, then not (stage 4). Text in a mixed hole: never.
       After piece B lands: everything, until each period's first build
       (about 30 minutes for a year).
     - **Accepted.** An index built again (a format bump, or thread
       numbers near their end) reads events afresh: a blob missing at the
       first read and there now is indexed whole while Convex holds its
       preview, and so is anything a format bump adds (scrubbed and masked:
       findable, never secret). A value forgotten before S1 ran can't be
       masked by anything.
     - **Slices, in landing order** (test 1 passed, so the part size, 8
       MiB, and parts per segment and per put are for uploads and memory
       only, and nothing waits on it): S1 the index keeps what went up
       masked; S2 Convex clears archive text first; S1b the masked places
       survive the index being built again; S1c B0's reviews' follow-ups; S3 Convex's
       segment tables, room and index tickets; S4a `liveSegments`,
       `putSegment` and retiring; S4p the purge of retired segments; S4b a piece's fate shared with `chunk`,
       and a thread number arriving dirties its days; S5 the text-bounded
       snapshot, rule (d)'s end check deleted; S6 the put (API bump); S7
       the schedule; S8 status and progress; then piece C, starting with
       the `uploadedBy` backfill.
   - S1 (21 Dec), the index keeps where each piece was masked (runner
     only, no API change; a bug since stage 2):
     - `chunk` masked each piece with the values known as it went up and
       kept nothing of it. Once a value went (a key rotated, an `.env`
       rewritten) it was forgotten, and every later reader of the row had
       it raw: a search, its snippets, `range`, the FTS5 words, the build a
       segment comes from, and the next stretch sent from the row.
     - The rule now, stated where `archive-index.ts` makes the rows: a
       row's text stays as it went in (`z`, scrubbed at insert as before),
       and `spans` beside it holds every place in that text a value has
       ever been masked since, as `[start, end)` pairs in its UTF-16 units,
       sorted and merged. Whatever shows, indexes or sends a piece (search
       hits and snippets, `range`, a build, the FTS5 words, `chunk`) uses
       the union of its `spans` and the places of the values known now,
       both found on the text as it went in with its neighbours as they
       went in. Spans only ever grow. A union over the same text is the
       same in any order and however often it's taken, so any writer may
       add to it at any time, and nothing reads the masked text to find a
       value: the look (`scanStep`) reads `z` and never looks at `spans`.
     - Two shapes came before. The first wrote the masked text over the
       row; two reviews and a check found three ways it hid a value from
       the look. The second kept the text as sent beside the raw row; it
       still sent a forgotten value raw at the next re-send (a `redo` from
       a value found earlier in the stretch, a cut, a rules bump), and
       reading the kept text there instead hid a wider value from the
       re-send. Keeping places rather than text has neither problem.
     - Why each case is gone, each with a test. A lost answer and a value
       learned before the retry, which Convex answers `stale`: `cov` goes
       to 0 and the look finds the value in `z`, so the stretch goes
       again. A value across two pieces of one event: each piece's spans
       come from its raw neighbours, so the pass may stop between the two
       halves and a reader in between still masks the second. The rest of
       an event cut short (`CUT_SHORT`) and a piece too big for a file
       (`TOO_BIG`): their spans are kept, though only the note goes up. A
       wider value over one masked before (`orgpart-<key>-tailpart` after
       `<key>`, learned in either order): the look reads `z`, so it's
       found, and the re-send masks it whole from `z`, even for a piece
       the look never reached (it stops at its first find). A value
       forgotten before a re-send: its spans are kept, so it goes masked.
     - Who writes `spans`. `chunk`, for every piece it builds, in one
       transaction with `sent` and `cov` (none without the others; nothing
       held in memory beyond the stretch's own blocks). The look, on the
       row where it finds a value, so that row is masked here from then on
       and not only after the re-send. The pass, for rows from before S1.
       The scrub at insert still writes its masking into `z`, as before: a
       value known when a row goes in is masked in its text for good, and
       moving that into `spans` would change what `vm`, the look and every
       row from before mean, for nothing S1 needs. A row put in again (a
       tool withheld at last, a file read again, an index made again)
       starts with none, as `insert` writes every row whole; tested.
     - A lost answer: the first send's spans are kept as it's built, so a
       retry masks at least as much as the copy Convex may keep, never
       less. A build in between is at least as masked as Convex's copy,
       which the segment rule allows, and the doubt (`cov` 0), the look and
       `redo` send it again so they match after.
     - FTS5: a row with spans has its words made from its text with them
       applied. So a value masked as it went up, or found by the look,
       isn't found locally by its own words, nor is an exact phrase across
       one, even after it's forgotten (and so is a false match: a short
       answer that happened to match a word). The rest of the piece is
       found as before. Rows the upload never sent and the look never
       found anything in keep the words they went in with, as before S1:
       a value learned after they went in is masked in what's shown, but
       their words still find them until something adds spans to them.
     - What `spans` reveals: where in a row a value sat and how long it
       was, never the value. The row's own text beside it holds the value
       while the row exists, so that's accepted.
     - The masking itself: `KnownValues.maskSpans` gives the spans and
       `applySpans` the text, and `mask` and `maskBetween` are now just the
       two together, so Convex's copy doesn't change: overlapping spans are
       one `[REDACTED]`, two that only meet stay two (as two values side by
       side always were), and a span never splits a surrogate pair. A
       random check of 60,000 cases against the old `mask` and
       `maskBetween` found no difference.
     - Rows from before S1 get the spans of the values known now once,
       every row of each thread owing it, sent or not, moved in or not:
       as spans can't hide anything from the look, the pass needs no
       `cov` and no exclusions. It's owed while a thread's `spn` is below
       `max(sent, 0)`. The column is added with `spans`, both in one
       transaction, with a default of -1, so every thread already in owes
       it, as does one a runner from before S1 puts in (its insert doesn't
       name `spn`) or sends more of (it raises `sent` alone); this runner
       puts its own threads in owing nothing, as their rows go in scrubbed
       and get spans from there, and `chunk` moves `spn` with `sent` while
       nothing is owed. The pass waits out the hold at a start, so a value
       only late back isn't passed over for good, and it no longer needs
       gone values forgotten first (it adds the places of the values known
       now and compares no epochs). It may stop anywhere: stopped part way,
       the thread begins again next time and the rows done change nothing.
       It runs in the index worker only when there's nothing else to do
       (no urgent, live or backfill thread, look or build), 50 ms at a
       time, asking again every minute when none is owed (the worker's
       wake includes that time). A thread whose pass fails is passed over
       for 10 minutes, doubling up to 6 hours, said once for each new
       error, and the log counts only threads it finished.
     - Cost, on a read-only copy of this Mac's index (4,683 threads,
       1,480,090 rows, 734 MB compressed, 63 values known): masking every
       row with 63 made-up values took 165 to 196 s at background priority
       (21 s of it inflating), once, in 50 ms slices while idle. What
       `spans` adds is a few bytes for each row a value was masked in
       after it went in. Values never leave the worker, so how many rows
       that is wasn't measured; 1,063 sent rows (6.8 MB) held a mask on the
       copy measured for test 1, so it's of that order.
     - Segments: a build applies a row's `spans` whether or not the row is
       known clean (`ze`), and stamps it clean by the values known now
       alone, so a row with spans from a forgotten value is stamped and
       still masked; a wider value over one masked before is found whole.
       A row given spans after a build read it (the pass, a re-send)
       leaves that segment less masked than Convex's copy: for S5 and S6, a
       period's first put waits until no thread with rows in it owes the
       pass, and a re-send already dirties its days.
     - Still open: a value forgotten before S1 first runs can't be masked
       by anything; ~~an index made again loses `spans`~~ (S1b: each event
       masked in kept as it was shown, and put in again as that). ~~Not tested: the worker's
       wake at the pass's next ask (a minute), only its pump.~~ (S1c)
   - S1c (21 Dec), S1's and B0's follow-ups from their reviews (runner
     only, no API change):
     - The look, on a find, keeps the spans of the piece it found the
       value in, as before, and in the same transaction as `redo` marks
       the thread as owing the pass again (`spn` -2, taken before every
       thread owing it from before S1). The look stops at its first find,
       so the rest of the thread was left to the re-send: the other piece
       of a value across two, later rows holding the value, and rows
       before a move-in note, which this runner never sends again (or a
       row the look can't reach past an open tool or a cut). Forgotten
       before then, they went up and read raw. The pass walks every row
       in slices and may stop anywhere, so this needs no big transaction.
       A pass under way marks the thread owing from its first slice, so a
       find meanwhile leaves it owing again rather than being lost; a
       thread is passed again once for each find, and finds are bounded
       by new values. Should one still be owed at the end of three passes
       running (nothing should do that), the worker passes it over as it
       does one whose pass fails, so it can't spin on one thread. The pass still waits for live reads, looks, a build
       and the backfill: in the ordinary case it runs within seconds of
       the find, long before a value is forgotten (an `.env` edit). The
       re-send's `chunk` isn't held up by it (it's answered between the
       pass's slices) and keeps its own spans. Still open, as on main: a
       value forgotten between a find and the pass.
     - The pass stays out for the whole of a build, its wait for its end
       included, and the worker's wake counts the pass's next ask only
       when the pass could run then (it woke every 10 ms while private
       threads were being taken out at a start, or a build waited). Its
       idle wait clears its timer when a message wakes it (each left one
       running for up to a minute). The ask's interval is a limit
       (`spansAskMs`), so a test sees the wake.
     - A row's `spans` that can't be read (not JSON, an empty string, not
       a flat list of pairs of whole numbers each starting before it ends)
       fail closed: the whole piece shows and goes up as `[REDACTED]`,
       said once an index in the log (from either worker), never a throw
       that would break every search hitting it. The first writer to have
       the row (a re-send, the look's find, the pass) writes its spans
       over as the whole piece and its words as masked. Until then its
       words are what they were, so a search can still match it by a word
       it held, though what it shows is masked: a damaged row is rare,
       and this only tells a search of the user's own index that the row
       held a word they typed. Readable ones stored out of order or
       overlapping are merged as they're read. Spans clipped to nothing
       are none.
     - `spn`: `chunk` no longer moves it over a stretch that follows on
       from no `sent` (the seqs between kept no spans); the pass ends
       through what was sent while it ran, as `chunk` kept the spans of
       all it sent and the pass went past every other row, so a busy
       thread isn't passed again; the worker's count of threads passed
       starts again with the index. A thread moved in still owes the pass
       for the other runner's text: nothing else gives it spans.
       Accepted: a runner from before S1 run for a while and then this
       one again. If that runner only sent again within `sent` (a `redo`),
       `sent` doesn't rise past `spn`, so those rows aren't passed again;
       their spans from before the downgrade are still there, and only a
       value both learned and forgotten during the downgrade can show raw
       in them, as it could in anything that runner sent.
     - Builds: a segment built before a span was written (the pass, the
       look's find, a re-send) keeps what that build produced, less masked
       than the rows now. For S5 and S6, one of two, picked there: writing
       spans dirties the row's day, or a period's first put waits until
       no thread with rows in it owes the pass. Not built now.
     - B0's: a held thread's key is its folder and its cuts, so a
       thread.updated for one held that moved folder, had a cut, or is
       gone or private flushes it at once, and it's held no more once
       readable, dropped or deleted; a failed thread tried with its
       held cut (read_thread's catch-up) is owed no other try for it; a
       failure's words take out a quoted path holding the other quote
       mark, a bracketed one and one under home with spaces in a folder's
       name (`/` or `\`; a space is taken while one of the next three
       words has a slash, so more is taken out, never less), and a
       node:sqlite error without SQLite's words is the bare
       code. Tested too: read_thread of a thread moved at every wait stops
       after three and serves what's indexed, saying so.
   - S1b (22 Dec), what was masked survives the index being built
     again, and S1c's second reviews' follow-ups (runner only, no API
     change, no FORMAT bump):
     - A rebuild (a scrub-rules or format bump, or thread numbers near
       their end) drops every row, so `spans` went with them, and a value
       masked as it went in or since and forgotten came back raw once its
       thread was read again. What goes in and how it's stored is as
       before: known values masked first, then the shape rules (`z`),
       `spans` for values learned later, a blob cut where neither
       changes anything (cleanCut).
     - Before the rows go, the rebuild keeps every event that has a piece
       with spans, a known value masked as it went in (`vm` above 0; a
       stage 1 row, with no `vm`, if a mask is in its text), or that was
       kept by a rebuild before (`rows.frozen`): all of its pieces, each
       as it was shown (its spans and the values known as it's carried
       masked, its neighbours read for a value across a cut, so nothing
       raw is kept), by thread id, seq and piece, with the event's piece
       count, kind, tool and time (`kept_text`). And, for each thread with
       text kept (and only those), its file as read: how far and its mark
       (`kept_file`). A row masked only by the
       shape rules isn't kept: it's made again under the rules of then.
     - Read again, a kept event's text is those pieces, never the file's
       or its blob's: each scrubbed again (known values, then the rules
       of then: masking only adds), and put in `frozen`, spans none.
       The seam rule: a run of kept text pieces (between notes) is one
       text with cuts in it, and each cut is judged only on that text
       around it, a whole 64 KiB either side of every place tried, never
       on where the other cuts are; one that isn't clean moves back to
       the nearest clean place (cleanCut), or is dropped (its pieces made
       one) if there's none near, it would land at the run's end, or it
       would be less than 64 KiB after the cut before it (so no piece
       with a cut either side is shorter than that, and none is judged
       with both its neighbours at once), and only then is each piece
       scrubbed alone. So a value or a rule across a
       cut is masked whole in one piece, whatever either piece alone
       would do to its end (a value cut off, a token cut short, a key
       with no end), as on main, and no mask is worked out from where a
       scrub's marks fall.
       A note of ours (the rest of a blob left out) is put in as it was,
       never masked or scrubbed, read as no piece's neighbour, and with no
       words. No mapping between two scrubs of the same text, and no hash.
     - `vm`: the look counts a piece masked as it went in with a value
       newer than its thread's `cov` as found (Convex's copy may hold it
       raw), and a kept piece goes in with those masked already. So a kept
       piece's `vm` is the newest epoch as it goes in if the carry masked
       anything its spans didn't; with spans, at least the old index's
       newest epoch; else its own (a stage 1 piece's NULL kept); and what
       masking it again as it goes in masks, if newer.
     - Which event is which: the event's seq (its line in an append-only
       file). A thread's file read again after a rebuild is checked first
       against what was kept of it (`kept_file`: how far it was read, and
       the mark of the bytes up to there); one cut short or written over
       takes nothing kept and is redone as a rewritten file is (`again`).
       It's asked at every read while any of the thread's text is kept
       (`kept_file` goes with the last of it), and what it says done in
       one transaction, so a read that fails or stops is asked again; a
       later rebuild never puts back a shorter one.
       Its inode isn't asked, so a disk copied keeps what was kept. An
       event whose kind, tool or time isn't what was kept says the same:
       nothing kept of the thread is used. An event now withheld takes
       only its own. A kept piece that wouldn't inflate as it was carried
       (or one missing) puts its event in withheld ("the secret check
       failed"), nothing of the file's read for it. What was kept of an
       event goes with whatever takes the event away first: a cut, a
       rewind, a drop, an exclude, a thread read again from the start,
       its read ending without it, its thread not this runner's at the
       first list after the open. A listed thread whose file is gone keeps
       its kept text until it's no longer listed (nothing reads it).
       A FORMAT bump that renames a kind or a tool fails that check for
       every event, so all kept text goes: that bump has to look at it.
     - The carry is a batch of events at a time, each batch and how far it
       got kept together, the time looked at after every piece carried and
       every 256 rows read, so a start stopped in it goes on where it was
       and one batch never runs on past its time: an event too big for
       one goes on from its next piece at the next (its neighbour read
       again), before the scan does. The hold on values gone (HOLD_MS)
       starts as the index opens, not while it's carried. The worker opens the
       index for a rebuild without carrying anything, and each init and
       initMore gives it one slice, the drop of the old tables its own,
       and the first excludes the call after that. Until it's open nothing
       else touches it: the pump waits, values aren't noted, and the pass
       starts afresh as it opens. A rebuild under way is marked first
       (`rebuild`), with `format` set to `rebuilding`, which no runner
       takes as its own: one stopped anywhere goes on at the next start,
       the query worker won't open it, and an older runner builds afresh
       rather than open it half carried. Back on this one, an index of
       another format with the marks still there is begun again from it.
     - Not covered: an event kept is frozen as it was first extracted (an
       extraction or withholding rule changed since doesn't reach it,
       unless it now withholds the event); one whose file was rewritten
       in a way neither its mark nor the event's kind, tool and time show
       gets the old text; kept pieces keep their old sizes, but for a cut
       moved or two pieces made one. Pieces made one have no size cap:
       one over MAX_BLOCK_TEXT goes to Convex as the too-big note (its
       text kept here), and it takes a match with no clean place within
       reach of the cut. A kept event is inflated whole as it goes in
       again (putKept), where main reads a blob a piece at a time: a
       very big one takes its whole size in memory for a moment. A known
       value longer than about 32,000
       characters can't be matched at all (KnownValues' one pattern). A value
       learned after its piece went in whose head a shape rule took
       (`DB_PASSWORD=Xk9#mQ2$vL7p(aB3` indexed before the value was known
       keeps `(aB3`), as on main since S1. A thread whose kept text went
       before it was read (dropped or moved away and back, read again from
       the start, a seq cut and later uncut, an event whose put failed),
       the same as an index made again before S1b.
     - Cost, on a copy of a real index (1.49M rows, nearly all from
       stage 1, so each is read for a mask): the carry takes 30 s in 10 s
       slices (the old tables' drop 2.8 s of it, a call of its own), and
       keeps 1,691 events (1,696 pieces, 15.5 MB) of 700 threads, with
       4,726 threads' files. Going in is main's code: 99 MiB of thread
       text with 20 known values indexes at 350 to 365 ms/MiB either way.
     - The look stopping short of `sent` (a `redo` pending: a cut, a
       rewind, a tool left open before a move-in note) still raises `cov`,
       and now leaves the thread owing the pass (FOUND), so rows past the
       stop are given the spans of the values known now; before, a row of
       the other runner's between an open tool and the move-in note, with
       the pass already run, was never read for a value learned then (the
       re-send starts at the note). The other choice, not raising `cov`
       past rows nothing re-sends, would look at the thread again at every
       turn until the redo went; this costs one pass a thread a look, and
       looks come only with new values.
     - A look that leaves its thread owing the pass asks the worker for it
       at once rather than at the pass's next ask (up to a minute idle).
       A thread passed over after three passes owed again starts its count
       again, so one more after its wait isn't a pass-over at once, and the
       log counts a thread once, when its pass ends owing nothing.
     - A failure's words: the worker passes the paths it works with (the
       index's file, the thread's folder and events file, the threads
       folder, the data folder, home), each said as `<path>` exactly,
       spaces and colons and all, with what follows it up to a space; then
       a quoted path whole, then any other from its slash to the next
       space. A colon just past one is the sentence's. A path it didn't
       know of with a space in it leaves the words after the space.
       The held-thread test hears a move away or a thread made private as
       `thread.updated`; its fake lists no private thread, as main.ts's
       doesn't, and the tests of a record still returned while its thread
       is private say so (`stale`).
     - Two earlier designs were dropped after review: keeping each piece's
       spans by a hash of its text (a rebuild's new rules or new cuts
       changed the hash, and a value masked as it went in had no span),
       and keeping only the shape rules' text with every known value a
       span, mapped back to main's text by alignment (each round found a
       leak at a blob's cut or in the mapping).
   - S1d (22 Dec), a known value the regex engine won't compile, and no
     value in an error (runner only, no API change, no FORMAT bump):
     - The known values are one pattern (secret-values.ts). V8 refuses a
       literal that starts with about 32,000 or more of one or two
       characters repeated ("Regular expression too large", at its first
       use, as V8 compiles lazily): `'a'` x 32,767, `'AB'` x 16,384,
       `a` x 16,383 then `b` then `c` x 16,383. Neither the total of the
       values nor one value's length alone does it (a random 100,000 is
       fine). One such value (a secret-named variable in a repo's `.env`,
       or an answer to ask_secret) made every mask throw: every event
       withheld as "the secret check failed", every chunk a fault. And
       the engine's message quotes the pattern, so every known value went
       into the runner's log (the look's failure, archive-worker.ts) and
       into a skipped thread's reason (archive-upload.ts `skip()`, the
       upload's `skipReason` in `runner.status`).
     - Now the pattern is compiled as it's made, inside a try (two execs
       on one-byte text and two on two-byte: V8 compiles a pattern apart
       for each, at its first use, and again to native code after it, so
       'Ж' x 40,000 is refused only for text with a character past
       Latin-1 in it, an em dash, even ASCII sliced from such a text). And
       no probe is counted on: a part the engine
       refuses as it matches is split there (as below) and the call made
       again, at most twice as many tries as values, so a refusal costs
       one try and masking never stops. Only the engine's refusal (a
       `SyntaxError`, "too large") counts, at the probe or as it matches:
       anything else (a `RangeError`, the stack run out) fails that one
       call with `SecretCheckError` and splits nothing, so it can't leave
       every value on the slow path till the values change;
       one the engine won't take is split in two, and each half again,
       till each compiles, and a value that won't alone is looked for as
       text (`findLiteral`: indexOf of its first part, the rest compared,
       a run of whitespace in it matching any run, a short one only as a
       whole word; one starting with whitespace skips a whole run of it
       after a failed try there, so a long run costs one pass, not one
       per space). Their matches are merged as the one pattern's would
       be (`matchesOf`: leftmost, then the first value in the pattern's
       order there, then on from its end), so a value masks the same
       whichever way it's found; the test forces each value and every
       value through the fallback and compares every public method with
       the pattern's over a corpus of overlapping, nested, adjacent and
       cut-off values, either side of a piece's edges, with two-byte text
       and values (Cyrillic, emoji, lone surrogates), Unicode whitespace
       (and U+180E, which isn't), regex metacharacters, and `_` or letters
       past ASCII beside short whole-word values.
     - When the pattern is in parts, the Scrubber's status says how many
       values are looked for as text and how many patterns the rest are
       in (`valuesAsText`, `valuePatterns`), and its log says so in fixed
       words (that some are looked for as text only when they are), once
       a call has split it however many times, and only when the split
       differs from the last one that KnownValues told of (not again for
       a pattern made anew from the same values): a slower mask has its
       reason.
     - Nothing KnownValues throws holds a value: `maskSpans` (and so
       `mask` and `maskBetween`) throws only `SecretCheckError`, words of
       its own with the code `ESECRETCHECK`. The worker's `scrub` and
       `maskSpans` turn anything thrown in masking (the shape rules too)
       into one. And the two places that said a masking failure's
       message (the look's log line, a chunk's fault) say
       `maskFailWords`: KnownValues' own words, an error's code, a
       message only of the runner's own `Error`, else only its kind
       (`SyntaxError`), never an engine's message.
     - Not covered: `cutOff` (a value cut off at a text's end) compares
       from every place in a text's last stretch, so a long value of one
       repeated character against a long run of it costs the square of
       its length (about 2.5 s for 30,000, as before S1d); and the
       pattern's own scan of a low-period value against such text is as
       slow. A real secret is random; a repo's `.env` could slow masking,
       as it already could.
   - S2 (21 Dec), Convex clears a thread's archive text first (Convex
     only, no API or schema change; guard 9):
     - A thread removed (deleted, or pruned) is cleared
       in runs, a table at a time, its mark and number last. Its archive
       text went last of the tables, so for a big thread it stayed while
       the runs went through its messages, and a search showing hits by
       whether their text is still there would have shown them. Now it
       goes first: once a thread's clear starts, its text is gone in the
       first run or (bigger than a run) before anything else of it, while
       `threadClears` hides it meanwhile. Usage is counted down as it
       goes, and the mark and number stay until the last row of every
       table, as before.
   - S3 (21 Dec), Convex's segment tables, room and the index part's
     ticket (Convex only, no API bump: nothing calls it before the put):
     - `archiveSegments` (a span `t0`..`t1` of one runner's, `builtRev`,
       its parts and their bytes; live until `retireAt`, every scan of
       which is bounded below, as an unset field sorts first) and
       `archiveSegmentFiles`. Nothing writes them before S4's put;
       `storageInUse` already counts their files as in use.
     - `archive:indexUploadUrl` (owner only until stage 4): a one-use URL
       for one part, at most `PART_BYTES` (8 MiB), saying which live
       segments of the runner's its put will replace, and naming its put
       (the runner's own name for one try). `indexCeiling` (1.1 L) is
       gone. A runner has at most one put in flight, and its staging
       record (`archiveStaging`) is all of it: the put's name, the
       segments it replaces, its tickets not yet stored (each counted at
       the size it asked for until it can no longer be used: the ticket's
       hour, then the claim's window once claimed; a lapsed one counts for
       nothing from that moment) and its parts stored and not yet in a
       segment. Room reads that record, never a scan of upload rows:
       - A put is one segment, so it's capped at `PUT_MAX_PARTS` (8) and
         `PUT_MAX_BYTES` (the 64 MiB margin, `SEG_MAX`). Past them with
         its stored parts alone is a bad request; past them only with
         tickets in flight is "later" (they'll be stored or lapse).
       - A ticket for another put drops the put before it in the same
         call: its stored parts (at most 8) deleted and given back, its
         tickets refused from then on (the route deletes their files
         uncounted). A runner that crashed mid-put starts again at once,
         with no clean-up job to wait for. Within a put every part names
         the same segments.
       - Of a put's staging, as much as the segments it replaces (bytes
         and files) needs no room. What's past them must fit, with
         everything else stored but retired segments not purged yet, under
         92% of the limit (`INDEX_SHARE`; since S7's review), and under the files cap and a charged runner's
         allowance; a replacement may use the 64 MiB and 2,000-file margin
         of the last two, a segment where there's none may not.
         The same count at the ticket, the claim and the finish; no room at
         either of the last two drops the whole put's staging.
       - Each check reads the named segments again, and refuses if one
         isn't a live one of this runner's any more (retired since the
         ticket: no exemption and no margin). A charged runner whose
         allowance the owner has taken back gets nothing, not even a
         replacement that doesn't grow.
       - Every check that can refuse a ticket comes before anything is
         written, so a refusal never drops the put in flight. The URL
         counts in the runner's 600 an hour (one counter row, text and
         index together) only once it's issued; a dropped or lapsed one
         keeps its count, as text's do.
       - An index part goes through the route as bytes, never looked at
         as a picture (its bytes are cut anywhere in a segment).
     - A part's life: a ticket; stored (counted, in the record, deleted
       an hour on unless attached: a call scheduled then, and
       `pruneFiles`'s sweep every 6 hours should that never run); then
       exactly one of attached (S4's put, through `attachIndexParts`:
       its segment file row, `attachedAt`, its hour cleared, out of the
       record), dropped, expired or discarded. One function decides
       whether an upload's file may be deleted, and every path (a drop,
       an expiry, `discardText`, `pruneTextUploads`, a purge) asks it: not
       once a text stretch or a segment's file names it, whatever its
       `attachedAt`. So an attached part goes only with its segment.
     - For S5 and S7: the runner's segment writer still allows 32 parts
       and 256 MiB (`MAX_SEGMENT_BYTES`). A built segment must be capped
       at `SEG_MAX` (64 MiB, 8 parts), so nothing is built that can't be
       put; a closed month past it isn't merged (its weeks stay), and a
       single week past it is cut into its days (S7).
     - Left to S4: the segment's front (the header fields a search reads),
       writing, retiring and purging segments, and moving `actionAuth` to
       `lib.ts` with the put's action.
   - S4a (21 Dec), the put (Convex only, no API bump: nothing calls it
     before S6):
     - `archive:liveSegments` (owner only until stage 4): a runner's live
       segments in `t0` order, at most 512, with `more` past that (the
       runner then builds nothing and says so). Read from one index range,
       `by_runner_retire_t0` (`[runnerId, retireAt, t0]`, `retireAt`
       unset), which replaces S3's `by_runner_t0`.
     - `archive:putSegment` (an action, owner only until stage 4): one put
       is at most one segment, its parts exactly the put's stored parts in
       the staging record, in order (every one but the last 8 MiB, sizes
       from the upload rows). `replaces` must be exactly the runner's live
       segments whose `t0` lies in the new span: a compare-and-swap, so a
       group switches as single puts, newest first, and a live segment
       that starts before the span and reaches into it stays until its
       own period is put. Part 0's first 2 KiB is read once (a ranged
       fetch, at most 2 KiB of the body read even on a 200) and its header
       must be this runner's, span, `builtRev`, `buildSeq` and size;
       `builtRev` can't pass the archive's `rev`. A part 0 under 2 KiB
       is refused `front` at the check. A read that fails (a throw, 5xx,
       429, another status, a body of the wrong length) discards nothing:
       `retryLater` is thrown and the same put is called again, until the
       parts' hour is up (then `gone`, and the runner replans); only what
       the bytes say (no file, 404 or 410, a bad or mismatched front)
       refuses `front`.
       The commit checks everything again (an action is no transaction),
       writes the segment with its header's other fields (`front`, so a
       search never reads a front: `SegmentReader.fromHeader`), attaches
       the parts and retires what it replaces 30 s on (`retireAt`). The row
       keeps the segment's real length in `front.bytes`; its `bytes` column
       is the charge. A put already in answers the same again (its answer
       lost) when every argument matches; its name and part 0 with anything
       else different is `badArgs`. Every refusal
       (`stale`, `gone`, `front`, `tooMany`, `badArgs`, and a charged
       runner not allowed, thrown `forbidden`) deletes the put's stored
       parts and gives them back. A put with no segment only retires; put
       again it's `stale`, which is harmless.
     - One unit for a part's bytes: its charge (at least 4 KiB), in the
       file rows and the segment, as `archiveUsage` counted it, so purging
       counts down to zero. Attaching asserts each part is the runner's,
       an index part of this put and in the record, then discards anything
       else of the put and deletes the record: a stray ticket of a put
       that's in is refused at its claim or finish. A record whose tickets
       all lapsed with nothing stored binds nothing, and the runner names
       each try at a period afresh (random, never made from the period),
       so only `putSegment`'s own retry repeats a name. The part's expiry,
       run a few ms early, runs again at its time.
     - A runner's purge (`purgeRunnerRows`) deletes its segments, each
       whole (files, then rows, then the count, then the segment), before
       its uploads and usage, so no segment's files are orphaned whichever
       of S4a and S4p lands first.
     - `actionAuth` and its query `authorize` moved from `boxes.ts` to
       `lib.ts`. The test backend's transactions now take in a component
       mutation's writes, a cancelled job and the history component's
       facts, and check a return value before keeping writes.
     - Left to S4p: `purgeRetired` (scheduled from the commit, 64 segments
       a run, rescheduling itself) and `pruneFiles`'s backstop for it.
       Until S4p lands nothing retires a segment in a real deployment,
       because nothing calls `putSegment` before S6.
     - Two calls for the same put at once: a read failure discards
       nothing, so one call can discard the other's parts only by a
       refusal the other would reach too (`stale`, `gone`, `tooMany`,
       `forbidden`, a front the bytes refuse, the same `badArgs`), or by
       `badArgs` for different arguments under one name, a runner bug.
       Once one commits, the other's commit answers its id.
     - For S6: `gone` or `stale` after a lost answer (the call failed or
       timed out) means replan from `liveSegments`, never re-upload
       blindly; a thrown `retryLater` means call again with the same put.
       Convex doesn't check that a put's span covers what it retires (live
       A `[100, null)`, a put `[0, 200)` naming A leaves `[200, ∞)` with
       nothing): putting newest first, and covering every period that has
       words, is the runner's, and S6 needs a test that no step leaves one
       uncovered. No server rule can tell that hole from a correct plan
       whose later periods are empty, as an empty period leaves no row.
     - For S4p or stage 4: a put that commits for a runner while
       `purgeRunnerRows` is between pages (past its segments) leaves that
       segment orphaned when the usage row goes; only the owner can put,
       and nothing does before S6.
     - For stage 4: a revoked runner key's ticket stays in the staging
       record until its time is up (its claim and finish refuse it without
       taking it out); harmless while only the owner asks for index
       tickets, and stage 4, which lets runner keys, takes it out on that
       refusal. The replacement's exemption (growth up to what it
       replaces, past `L` into the margin) is per runner, one put each, so
       N runners could take it at once; stage 4 decides whether that
       stays per runner once runner keys can put.
   - S4p (21 Dec), the purge of retired segments, and S4a's second
     reviews' follow-ups (Convex only, no API bump):
     - `archive:purgeRetired` (internal), scheduled 30 s on by each put
       that retires something (a retire-only put too), for the time it
       gave its segments: retired segments whose 30 s are up, 16 a run,
       each whole (files, rows, the row), each runner's usage counted down
       once a run for all of its, and a full run goes again at once. A run
       a moment early runs again at its time, as a part's expiry does; a
       run leaves at most one job in its place and a put's job only moves
       to its own time, so ten puts in a row leave at most ten jobs. A full
       run at 16: 16 segment and 128 file-row reads, 128 `_storage` reads,
       128 storage deletes, 144 row deletes, a usage read and patch per
       runner. `pruneFiles` runs the same behind it, as many whole
       segments as its rows allow (at most 16), and goes again when that
       batch was full even if its row budget wasn't.
       A purge job that never runs (a throw every time it runs) leaves
       its segments to `pruneFiles`'s 6-hourly sweep, their bytes still
       counted until then.
     - For the next Convex change that touches the purge: a segment with
       more than 8 file rows (a bug; a put writes at most 8) makes
       `dropSegment` throw, which stops that whole run of the purge and of
       the sweep. Skipping such a segment instead isn't the fix: it stays
       in the due range, so a full batch of them would make the sweep (and
       the purge) reschedule itself for ever. The fix has to take it out
       of the range too (clear `retireAt` and flag it, or delete its rows
       in pages), with a bound on the runs.
     - Part 0 gone between the check and the read (expired, dropped by
       another put, or the same put committed by another call): the check
       runs again and its answer stands (`gone`, `stale`, or the put's own
       `{ ok, id }`); a file gone with nothing to say why is `gone`. Never
       `front`, which says the build is wrong.
     - A part upload with no answer: the runner abandons the put and
       starts a fresh name (keys.md). A stored part the put doesn't name
       is `gone` (replan), no longer `badArgs`; in a put with no segment
       it stays `badArgs` (such a put stores nothing, so only a runner
       breaking the contract gets there). Re-ticketing the same part
       can't work: tickets don't say which part they're for, so Convex
       can't tell the copies apart, and with eight parts the extra ticket
       is past the put's cap.
     - The read accepts a 206 of 2,048 bytes or more (the first 2,048), a
       body with no stream, and cancels the body whichever way it ends.
     - The segment row keeps the `replaces` it was put with; a lost answer
       is given again only to a call whose `replaces` is the same set.
     - A put's hour runs from its newest stored part: each part stored
       moves its put's other parts' `expireAt` to its own (at most seven
       patches), and their scheduled expiry, now early, runs again then.
       So the floor on upload speed is a part an hour, not a whole put.
     - For S6: bound repeated `retryLater`, then `gone`, then replan
       cycles in the runner (backoff, then a status saying the deployment
       can't read its own storage); the parts' hour alone allows one cycle
       an hour for ever. The ranged read of part 0 was measured against
       Convex cloud storage (test 1: 206s, billed by range) but never
       against a self-hosted backend: untested there (Range, a streamed
       body, an action fetching its own origin).
   - S4b (21 Dec), a piece's fate shared with `chunk`, and a thread
     number arriving dirties its days (runner only, no API change):
     - `pieceFate` (archive-index.ts) decides each piece of an event once
       for both callers: sent whole, empty, as a `TOO_BIG` note (past
       `MAX_BLOCK` compressed, or longer than a reader takes), as the
       `CUT_SHORT` note that ends an event past `MAX_EVENT`, or not sent
       (the rest after it). `chunk` and the build call it piece by piece
       with the same running total for the event, so a segment indexes
       exactly what goes up whole (guard 5). `MAX_BLOCK` and `MAX_EVENT`
       are in archive-limits.ts for both.
     - Which text a fate is decided on: the piece as sent, masked with
       its spans and the values known now, compressed at level 6 (as
       stored when masking leaves it alone), as `chunk` always did. The
       build renders a row the same way (its spans, and the values known
       now unless it's known clean of them, when they change nothing),
       so for a row the snapshot takes (below `redo`: unchanged since it
       went up) the sizes are the ones `chunk` sent. Where they can still
       differ: a value learned after the stretch went up whose look
       hasn't reached the thread yet masks the build's copy and not
       Convex's (a `redo` from the look then takes the row out of the
       next build). Near a limit that can flip a fate either way: a
       piece Convex holds whole left out (less findable), or one Convex
       holds as a note indexed: at a size limit's edge, until the look
       sets `redo`, the build can index a piece Convex holds as a note.
       Guard 8 doesn't catch that; piece C's show step must (guard 8).
       Raw sizes would be wrong for both: what Convex holds is the
       masked text, and masking can lengthen it (`[REDACTED]` over a
       shorter value) past what a reader takes.
     - With S1b's frozen rendering (rebased onto it): a kept event's rows
       are rows like any other to both callers (scrubbed as they went in
       again, spans for values learned since), so nothing in `pieceFate`
       changed. Its pieces may be fewer than before (two made one where no
       cut was clean) and one made one may be big: its fate is that one
       piece's (a `TOO_BIG` note past the limits, in no segment), the same
       for both.
     - OPEN (to close in slice S4c, or by piece C's check, guard 8):
       after a rebuild a kept event may come back cut otherwise than it
       went up (`recut` moves or drops a cut) while Convex still holds it
       cut the old way, and nothing sends it again unless a look finds a
       newer value in it. Segments then index (seq, piece) numbers that
       differ from Convex's for that event. (A re-send decided as each
       kept event went in again was tried in S4b's reviews and taken out:
       which part of a thread is this runner's own isn't known until its
       read reaches the end of its file, so it dropped another runner's
       text from Convex, and a `moved_in` restored early was never lowered
       when the file turned out rewritten, so events below it were never
       uploaded.) The design for S4c: mark the recut on the rows (e.g.
       `frozen = 2`), carry that mark through a further rebuild in
       `kept_text`, and set `redo` only when the thread's read reaches the
       end of its file, from the lowest marked seq at or above
       `firstOwnSeq` of the `moved_in` that read established and at or
       below the higher of Convex's mark and what was sent; never restore
       `moved_in` early.
     - Thread numbers: one arriving for a thread that had none (a build's
       `archive:nums` call, or a marks read) touches the days of what this
       runner holds of it in Convex (from its first own seq to Convex's
       mark or what it sent, as `clearRedo`), so a period built without it
       is built again; not the period(s) of the build numbering it, which
       index it now. A changed number (Convex cleared the thread and
       numbered it again) touches them all, the building period's too: its
       snapshot took the old one. A thread Convex gives no number (it
       numbers every thread with a mark of this runner's, so one being
       cleared or whose mark isn't ours) is left out and touches nothing:
       its period goes clean, and a number arriving later touches it then.
       (An earlier version touched such a thread after every build, so its
       period never went clean while Convex left it out: reviews of S4b.)
     - A segment's caps for a put (`SEG_MAX_PARTS` 8, `SEG_MAX_BYTES` 64
       MiB, archive-segment.ts) are now the one definition Convex's
       `PUT_MAX_PARTS` and `PUT_MAX_BYTES` take, with a test holding them
       to whole parts and within the shared margin. The writer still
       allows 32 parts and 256 MiB (`MAX_SEGMENT_BYTES`): capping a
       build at `SEG_MAX` changes what it makes, which is S5's.
     - For S5 and S6: a build that is thrown away (stale, its rows
       changed, it gave up, or a retry that leaves a thread out) must
       never clear its periods' dirt. A first number arriving skips the
       building period on the grounds that this build indexes it; that
       holds only if the build that clears the dirt is the one that took
       the number, so a build thrown away leaves the period dirty for the
       next.
   - S5 (22 Dec), the text-bounded snapshot (runner worker only, no API
     change). Rule (d) goes; the invariant of section a replaces it (the
     comment at the top of archive-build.ts says it, guard by guard):
     - The snapshot takes, of each thread, its rows from its first own seq
       to the lower of Convex's mark and what this index sent, and below
       a `redo` (rows there may have changed since they went up; those
       below haven't), in no hole (guard 1). Still left out whole: a
       thread not read whole (`wholeFile`: its move-in note may be
       further on), one with `again`, an excluded one, and a held one,
       the main thread's `held` set sent in `buildStart` (guard 4). Not
       left out any more: one with something pending (dirty, taken, live,
       failed, in the backfill, urgent), or whose file isn't as read. A
       thread being written to is built to what Convex holds of it.
     - `builtRev` is the newest `rev` in `confirmed`, read in the
       snapshot's transaction, in each segment's header (guard 6; it was
       0).
     - The end is `buildEnd` alone: finish if `buildMark` is unchanged
       (guard 3). Gone: `buildSettle` and its flush, the end's private
       sweep and values, `unsure` and the per-thread check
       (`cleanForEnd`, the file's `asRead`), the retry that left threads
       out (`leaveOut`, `BUILD_TRIES_MAX`). A period is tried at most
       `BUILD_TRIES` (3) times, each ended by something changed under it.
       Before the snapshot (`freshForBuild`) the values, a flush and the
       private sweep stay.
     - A period whose segment would pass `SEG_MAX_BYTES` (what Convex
       takes in one put) isn't written: `tooBig`, said in `tb archive
       build`'s lines, given up at once (it would be as big again), its
       days left dirty. S7 lays such a period out as smaller ones; a build splitting
       a period into segments by time would break "one put is one segment
       covering exactly its span" (section f, Decision 1) or change the
       layout, so it isn't done here.
     - A thread's first number in a build no longer spares that build's
       period unless the period is dirty: a build asked for at a time
       (`--at`) of a clean period, thrown away, would otherwise leave the
       thread out of that period for good. Nothing between `buildStart`
       and `buildRun` leaves a snapshot thread out, so the one that took
       the number is the one that indexes it (or is thrown away whole).
     - Nothing in a build clears dirt (S6b's `buildDone` does, for a
       period that was put).
     - Accepted by the invariant, and said: a withhold, a rewind or a
       value written but not yet read is built as Convex holds it (its
       text went up before), until the read sets `redo` or drops rows
       (which stops a build under way, guard 3) and the show step hides
       it once the drop reaches Convex. A thread made private during a
       build is in it until the next sweep's exclude reaches the worker
       (which stops a build still under way).
   - S6a (22 Dec), clearing dirt made safe (runner worker only, no
     network, no API change). S6b, the put itself, builds on it.
     - Guard 7: the snapshot reads `dseq` in its transaction. The worker
       keeps the build that last ended finished (its periods and that
       `dseq`) until the next build, a cancel or the index opening again,
       and `buildDone { buildSeq }` clears only that build's periods'
       days touched at or before it, once. A build aborted, failed, too
       big or stale never reaches `finished`, so it has nothing to clear.
       From S6b the put sequence calls it, after Convex took a period.
     - A thread the snapshot leaves out whole that it would otherwise
       have built (never read to its end, or held; one part read again is
       built as far as it was, S9 below) is noted in `left_out` by the
       period it built. As that reason ends (its read reaches the end,
       in `catchUp`'s transaction; its folder is read, as the worker gets
       it in an `update` or a `threads` list without it held), its days
       in that period are touched, and the note goes. One that stays left
       out touches nothing, so a folder that never answers keeps no
       period rebuilding (the S4b `without` lesson). `again` was already
       covered (`clearRedo` touches), and an excluded thread is out for
       good. Recording per build and keeping its periods dirty was the
       other option; it rebuilds a period every cycle for a thread that
       stays left out, so it wasn't taken.
     - The held set is looked at afresh before each period's snapshot
       (`heldNow`): every thread's folder is noted first (so a look reads
       any not yet looked at, before the first reconcile too), and every
       thread whose folder isn't read is held, not only those heard of
       since the last flush. It costs one in-memory look per thread (a
       few thousand at most) per try.
     - The snapshot skips a thread whose bound is below its own first
       seq (Convex holds only the other runner's part): no number asked,
       not counted.
     - The segment writer refuses a period as soon as the postings it has
       stored pass the cap it was given (every stored byte is in the
       segment as it is), so one past 64 MiB stops near 64 MiB, not after
       up to 256 MiB of arena and a full pack. One that fits is never
       refused (a test builds one at exactly its size).
     - The first-number rule, with `buildDone` real: a first number spares
       the building period only while it is dirty, and `buildDone` clears
       only days touched at or before the snapshot, so a build thrown
       away leaves the period dirty for the next (which has the thread),
       one put leaves it clean, and a clean period touched by the number
       stays dirty after the put.
   - S6b (22 Dec), the put (API 169, runner only; `archive-put.ts`).
     Only `tb archive build --upload` puts anything, on the main Mac's
     owner key against a backend at 169 or later; an older backend, or a
     runner key, leaves the segment calls off (none are made), and
     `--upload` says why before anything is built. S7 added the schedule.
     - The sequence, on the runner's main thread: `liveSegments` (with
       `more`: nothing built or put, said); the dirty periods of
       plan(now), plus any later period of the layout a put would leave
       uncovered (the tail of a live segment it replaces reaching past
       its end: a month end leaves the old today's `[Dec 1 ... ∞)` under
       November), newest first. Each period: build (snapshot to end), then
       tickets and parts, then `putSegment` with `replaces` exactly the
       live segments starting in its span, then `buildDone { buildSeq }`
       before the next period's `buildStart`. A period with no words is a
       retire-only put, or nothing when there is nothing to replace; both
       go clean. Before each put the runner checks again that it leaves
       no time uncovered (live segments and the periods done this run),
       and that it may still put (below).
     - Names: a fresh random `put` for every try at a period; only
       `putSegment`'s own repeat after a lost answer (a throw that isn't
       `forbidden`) uses the same one. A part upload with no answer
       abandons the put for a fresh name.
     - Answers: `{ ok }` (the repeat's too) is done; a thrown `retryLater`
       calls the same put again after a backoff; `stale` or `gone` (after
       a lost answer too) lists `liveSegments` again and puts the same
       built files under a new name; `front`, `badArgs` and `tooMany` give
       the period up for this run, said, its dirt kept; `forbidden` ends
       the run. One budget per period per run (6 tries) covers all of
       these together, so the retryLater, gone, replan cycle is bounded.
       No room (a ticket's `retryLater`) gives the period up for this run
       with `room` (S7 looks for room before it builds); `tooBig` was skipped and said
       (since S7 the period is cut smaller, down to a day).
     - Dirt: only a period Convex took calls `buildDone`; a refusal of it
       is logged and the run goes on, the period staying dirty. A crash
       between the put and `buildDone` leaves the period dirty, and the
       next run puts it again, replacing the segment the crash left.
     - Handover guard: `--upload` is refused, and a run stops, while this
       runner isn't writing the index or is draining to a newer runner
       (and, until S7b, while another runner still kept a thread). It is
       asked before every ticket, every part's upload and every
       `putSegment` (review round 1: once a try let up to 8 parts and the
       put go after a handover began); a put whose answer is pending as
       the handover starts goes on.
     - The gap rule (review round 1): only live segments starting at or
       after a period's end, and periods done this run, count as covering
       what a segment it retires holds past that end. A live segment
       starting before the period (an old today whose period's put failed)
       was put before the one retired, so it doesn't hold that one's later
       rows; one starting at or after the end was put after it (that put
       would have replaced it otherwise). `putOrder` needs no such rule: it
       adds every later period of the layout the retired segment reaches
       into, whatever is live. Newest first can't deadlock: today never
       leaves a gap, and each older period waits only on newer ones.
     - Answers past the first round: a listing failing after `stale` or
       `gone` is a try (`forbidden` there ends the run); the last try
       waits for nothing and lists nothing; a ticket refused as `badArgs`
       is a replan when listing again shows what it replaces changed (a
       segment retired since), and given up otherwise; an upload refused
       (403: a lapsed claim, a segment it replaces retired) is a fresh put.
       A retire-only put whose answer was lost, found to have gone in, is
       reported as retiring what it named.
     - An index part's upload has the time its size takes at 1 Mbit/s
       (`indexPartTimeoutMs`, 67 s for 8 MiB), never less than the 15 s of
       any POST: at 15 s a part needed 4.5 Mbit/s.
     - A runner key at API 169 is told only the main Mac's runner puts
       segments yet (`segmentsOwnerOnly`), not that the backend is old.
     - What a put does to a thread left out of its build (held, part read,
       `again`): it is in no live segment of that period once the period is
       put, until the reason ends (then its days are touched and the next
       build has it). So its text is in Convex but not findable from other
       runners meanwhile. S8's status must name those threads. Held, in
       practice, is a thread whose folder's look hasn't answered
       (`KnownValues.folderRead`: never looked at yet, or the look timed out
       on a stuck disk or network mount); a folder that no longer exists
       reads at once with no values, so its threads are built (tested), and
       one under /Volumes/ is never looked at, so never held.
     - Old-layout segments (a closed block's or month's old todays) are
       replaced by S7's check for a period with no live segment matching it.
     - Fold-ins from S6a's reviews: the worker runs `unheld` after an
       `update`'s or `threads` list's own work, and a failure of it is
       logged (tried again when the thread is next sent); `left_out`
       notes go at `openMore`, and at `drop` or `exclude` of a thread with
       no row; a build's held set is taken again after a wait at its
       start; the secret values still being read as a try starts gives
       that try up (`FlushFailed`, tried again) instead of failing the
       build; and the snapshot notes a left-out thread only when it has a
       row the build would have taken in that period (holes not looked
       at, so a thread whose rows there are all in holes is still noted:
       its unheld touches days that are then built clean).
   - S7 (22 Dec), the schedule (no API change;
     `archive-schedule.ts` decides, `scheduleNow` in archive-search.ts
     runs it from the index's tick).
     - When: only with the experiment on, the owner key, a backend at 169
       or later and sync to Convex running (the segment calls exist only
       then; the archive has no switch of its own),
       after the start's hold, and never while this runner hands over or beside a
       build asked for. Each is asked again before every period and every
       step of a put. Off means no call and no log line.
     - What's due comes from the index file and Convex's answer (what it
       holds live and what's in use, asked together, at most an hour old
       and always again after a put), never from memory, so a restart
       builds nothing again. The file holds each dirty day's `kind`
       (`drop` or `grew`; none, from before S7, is a drop), its first and
       last touch and its last drop; `seg_big` (spans too big for one
       put); and in `seg_tries` a row a period, only facts about its last
       try: `at` (when it began), `fails` (how many in a row), `dseq` (the
       last touch then), `needs` (the size its build came to), `put` (when
       it was last put), `early` (when a drop last went ahead of its pace), `lost` (when a put of it last got no answer) and
       `was` (the row before the try, to go back to). One more row there is
       the last failure that was no period's own. A drop is never made
       `grew` by a later touch, only by a put whose build began after it.
     - Cadence (S7's; S9, below, has what it is now): never two tries of a
       period within 15 minutes (a build
       that found nothing to put doesn't count): a drop in a
       period some live segment reaches into, 2 minutes quiet or 10 after
       it, oldest first; today, every 15 minutes or 3 minutes a MiB of its
       last segment, 2 hours at most, a drop going before that is up once
       an hour at most; a period with no live segment that
       is exactly it, newest first, 15 minutes quiet or 2 hours; more text
       in an older period, an hour quiet or 6 hours.
     - While a thread hasn't been read whole since the index was made (the
       first time, or built again), nothing is built, drops included: a
       period built then would lack it and take the whole one's place. That
       always ends: these reads get one turn in 4 beside live threads, and a
       thread that can't be read leaves the queue for its own retries. One
       that only has something new to read holds nothing up, however many
       threads are writing.
       Meanwhile only the show step (guard 8, piece C) hides what was
       dropped; nothing searches segments before it.
     - Why today slows as it grows (before S9, whose parts are small): each build uploads the whole day
       again. On the real index (16 days) a flat 15 minutes came to a
       median 410 MiB a day and 1.3 GiB on the worst; this way it's 336
       and 462. Each midnight adds the week block with yesterday in it,
       up to 60 MiB. The first run on that index puts 46 segments, 686
       MiB, in about 6 minutes of CPU, half of it on 7 periods found too
       big; so the default limit of 450 MiB has no room for it all.
     - Room is a filter, never a wait (review round 2). Each time it
       looks, a period fits if what it needs (its last build's size), less
       the live segments its put replaces, is within what's free by
       Convex's answer. Nothing about room is stored but that size, so a
       limit raised, a purge or a new deployment changes the next answer.
       A size not known (never built, or not since a drop) is tried if
       there's any room. A build that turns out not to fit is noted and
       nothing of it is sent.
     - The shares, of text and index together but for the first. The index
       comes to about as much as the text it's of (686 MiB for 793), and
       text no index covers can't be found from another computer, so each
       gets about half and the end is kept for what's newest. Convex checks
       today's (`INDEX_SHARE`), the runner the other two (`OLDER_SHARE`,
       `BACKFILL_SHARE`, 65% before S7):

       | What | Goes on until | 450 MiB | 10 GiB |
       | --- | --- | --- | --- |
       | Text from before (backfill) | text is at 45% | 202 MiB | 4.5 GiB |
       | Index of periods before this week | both are at 85% | 382 MiB | 8.5 GiB |
       | Index of today and this week | both are at 92% | 414 MiB | 9.2 GiB |
       | Live text | both are at 100% | 450 MiB | 10 GiB |

     - Neither waits for the other: the backfill looks at text alone, and
       the index only at what's in use. Text past 45% from before S7 stays:
       at 65% there's 20% for the newest of the older weeks, then 7% more
       for this week.
     - No older segment is taken out to make room. So past 92% what today
       grows by waits, until the limit is raised (`tb archive limits`; said
       once in the log). At a heavy user's two months to 1.5 GiB, 10 GiB
       lasts about a year.
     - Segments retired and not purged yet, and parts staged by a put given
       up, count as gone: `textUsage` says how much that is (`leaving`; an
       older backend doesn't, and a put it then refuses is tried again like
       any failure). So for the 30 s until a purge, more than the share may
       be stored, by what was just replaced.
     - A put refused for room at a part's claim or finish drops all it had
       staged there and then. Every ticket is taken before any part goes, so
       most refusals upload nothing.
     - A replacement that needs no more room goes whatever is free, so a
       drop does, but for two cases R3 makes. A week block whose old
       segment reaches into today (just after a midnight) needs today's put
       first: with no room for that, both wait. And a week cut into days
       needs room for its later days beside the old segment, which stays
       until its first day is put. In both the old segment is kept, nothing
       goes missing, and the show step (piece C) hides what was dropped.
     - Covered: a period's own live segment and no other in its span, or
       one with the same start and no text between its end and the
       period's (so a quiet midnight builds nothing), or none and nothing
       to put. Anything else is due, so a first run, days asleep, a
       midnight, a week block and a month end all come to the layout.
     - `more` (over 512 live): Convex lists the oldest first, so the
       periods wholly within the list are due as ever; their puts retire
       the leftovers. Such a list is never kept for the next period: it's
       asked for again after each, until it's whole.
     - Too big: the span is noted and laid out smaller from then on, a
       month as its week blocks, a week as its days (since S9, runs of days); whatever holds a noted
       span is cut too, so a month isn't tried again. The pieces go in
       `putOrder`'s order against the new layout, as any periods do, so an
       empty newest piece still goes before the one that retires the old
       segment. Each piece is a period of its own, one
       put and one segment covering exactly its span, so R1 to R3 and
       `leavesGap` hold as they are. A week of the real index is past 64
       MiB about every other week, so this is an ordinary case.
     - A day is never cut (review round 1 took that out; S9 cuts one, as it
       keeps changes by the hour): changes are kept
       by UTC day, so pieces of one were all built again for text in any of
       them. The heaviest real day so far is about 28 MiB of 64. A day past
       64 MiB is built once, said in the log, and not again until a drop in
       it; the segment it last had stays. Pieces of a day want changes kept
       by the hour (`dirt`'s key, `dirtRange` and `cut`): a slice of its own.
     - Failures, one rule. One that's the period's own (its build threw or
       was given up, or Convex refused that put) holds back that period
       only: 15 minutes, doubling to 6 hours, cut to 15 minutes by a newer
       drop (one in an older period its put has to go before, too), which
       starts the count again. One that isn't (no answer, too many uploads
       this hour, the live list or the thread numbers failing, secret
       values still being read) holds back every period, 10 minutes
       doubling to an hour; a newer drop in something Convex has cuts it to
       10 minutes.
     - A try is noted before it starts and counts as failed until it's put
       or excused, so one that crashes the runner waits too (a runner that
       stops in the middle of a build is that as well; in the middle of a
       put, no). Excused (a failure that isn't its own, a handover, a
       midnight passed) puts the row back as it was before the try, so a
       drop interrupted goes next. One built that has no room keeps its
       size, and counts as a try but no failure.
     - The most pressing goes first, however lately it was tried. Only one
       whose put got no answer goes after the others, until one of them is
       put; if it gets none again once one was, that is its own failure. So
       a link too slow for one period's part never keeps the rest back, nor
       sends that part again and again.
     - A build asked for (`tb archive build`) waits for the period the
       schedule is on, then goes before its next. With or without
       `--upload` its periods go newest first.
     - Convex's count of revisions gone back (a backup restored, a new
       deployment under the same runner): the marks read whole, at a start
       and each hour, set the index's own back, or every segment would say
       a revision Convex hasn't reached and be refused. What's put between
       the restore and that read is refused (`badArgs`) and waits as a
       failure.
     - Left (review round 3): a drop in a period Convex holds only
       under another's segment (after a midnight, a cut or an update)
       doesn't hurry the wait for every period; going back to a runner from
       before S7 and forward again can leave a drop marked `grew`; the
       message of a period waiting on a piece of one just cut names the
       whole; more than 64 big threads with new text at one listing can
       starve each other's reads, and builds with them; near the limit,
       replacing a big segment can pause new text 15 minutes, as text's
       room counts the old one until it's purged. (~~A second reason for a
       period not being put isn't logged~~ and ~~the test of an index read
       in again can find it read already on a fast machine~~: S8.)
     - Still so: a new index format or newer scrub
       rules read everything in again, and every period is built once more.
   - S7b (22 Dec), threads an older runner still finishes: no longer a
     reason to put nothing. An older runner was there 55% of a week and all
     of a day (one long turn is enough), and nothing went up meanwhile.
     - Only the newer runner writes the index, sends text and notes what
       Convex confirmed, kept threads' too, under the same runner id. So a
       kept thread is indexed up to what Convex confirmed, as any running
       one, and left out for nothing: leaving it out would take it from
       today's segment for as long as it runs.
     - What the older runner takes out of one (a rewind, a withheld
       message, a delete, a move to a private folder) is passed on over the
       drain connection as it saves it; each minute, and now just before
       every snapshot, its record is read from disk again (`keptMarked`)
       and checked for being private. After the snapshot it's dirt above
       it, so the period is built again (guard 7).
     - Still so: a withheld message whose record the older runner can't
       save (a full disk) is known here only once it does save. The text
       upload has always had that.
     - An old runner itself puts nothing: it no longer writes the index.
     - From the reviews (23 Dec):
       - A kept thread whose record can't be read just now is held, as one
         whose folder's secrets are unread is, not dropped: one failed read
         used to count as a delete. Dropped only once its folder is gone,
         its delete is heard of, or its runner no longer has it.
       - `sent` rising to text Convex was known to hold already touches its
         days (`touchSent`), so a thread that was out of the index for any
         reason comes back to the periods built without it. Text going up
         the first time is past Convex's mark, so uploads touch nothing.
       - A thread that has just left the older runner is looked at once
         more (`keptMarked`), for a last cut or a delete not heard of.
       - A build waited, up to a minute, while a cut the worker had been
         sent wasn't applied. Since S9's second review it applies them
         itself instead (below).
       - Held threads stay held till a flush finds them readable: the
         minute's tick only marks them again. It used to clear the list,
         which a build part way through asking what's held then missed.
         Kept threads with no record to be read are worked out again just
         before each snapshot too.
       - One handed over that can't be taken in stays on the arriving list,
         not on none, and is tried again four times in about three minutes.
         After that it waits for a restart.
       - An ask_secret answered on a kept thread: the answers folder is
         read as its event passes through, before the agent has the answer,
         and once more as its runner's connection closes and as a kept
         thread leaves its runner.
     - Left as they are:
       - A thread whose events file can't be read is tried again less and
         less often, up to an hour apart. What was taken out of it meanwhile
         can't be known, so a build may still have it until then.
       - When the wait for secrets runs out (30 s), the threads waiting are
         marked again and the build goes on without their newest changes.
         Failing the build would let one folder that never answers stop
         them all. The cut is in seconds later, and the period built again.
       - A build reads each kept thread's record nine times. With 10 kept
         that's 2 to 8 ms, with 40 it's 8 to 32 ms (records of 4 and 13 KB,
         the usual and the large), so each isn't read once and kept.
     - For after S8:
       - A plain notice to the user when a thread still can't be opened
         after its tries.
       - A sentence in a rebuilt thread's note that it's now treated as
         private, and a way to undo that.
       - A time limit on `arrivingSoon` when an old runner can't be killed:
         phone commands for its threads wait as long as it lives.
   - S8 (23 Dec), what `tb status` and `tb archive limits` say of the
     index (`archive-progress.ts`): a read-out of what the schedule keeps,
     no new column and nothing new sent. The worker is asked each minute, so
     the command never waits for it.
     - It states facts and claims no more: never "up to date", as text can
       be waiting anywhere before the index (the two reviews of 23 Dec found
       three ways that was untrue). When what Convex holds of today was
       built, by its snapshot's time (`builtAt`, a row of `meta`, one for
       each live segment since S9), not the put's;
       nothing uploaded when Convex holds none of it, an empty build
       included. With newer text, when it goes next, as the schedule has it
       (`nextAt`). Beside it, in both commands, a text upload that's
       paused, failing or behind.
     - Each older period behind, once, under the first reason that holds
       it: going up now, no room, a day too big, a failure (with why), a
       newer period to go first (named), or only its turn; with how long
       ago it last went up. No room and too big win over a wait or a
       failure. The reasons are the schedule's own (`blocker`, which
       `nextDue` asks too).
     - Before anything is known, why: threads still being read in, a
       start's wait, the last try failed, or not asked yet. With another
       key, or a backend too old, that there is none.
     - A failure of none's own is said until a put goes or the wait after
       it is over, not once Convex answers a look.
     - Threads left out: held now (`ArchiveSearch.held`) or by a segment's
       snapshot, not read to the end, being sent again (from the start or
       from a `redo`), refused by Convex with text unsent (not a new
       thread's first wait), with a file that can't be read, and those a
       handover couldn't bring over (till a restart): how many, and the
       first three by title. A title is looked up as it's shown, masked as
       search masks it, by search's own check, so a private thread is only
       counted. Those with no number are only counted: a thread is numbered
       as a period of its is built.
     - What was sent since midnight UTC or the runner's start, whichever is
       later: kept in memory, a failed put's parts counted as well.
     - Times are local. "Today" is a UTC day, so where that isn't today's
       the time it began is named instead.
     - Setting a limit asks Convex nothing itself: the schedule's next look,
       within a minute, goes by the new one, and a look on its way as it was
       set is thrown away. The command says that, not lines worked out
       under the old one.
     - Left as they are:
       - With more than 512 live segments, today's isn't in Convex's list,
         so it's said as not uploaded until the oldest are gone.
       - The text upload looks at a raised limit again only after its own
         pause, up to 15 minutes, and says it's paused meanwhile.
       - Text behind a tool call that hasn't ended isn't counted as waiting
         (piece C's list has it).
     - `textLimits` says the index's bytes beside the text's
       (`indexTotal`, optional, so no new API version).
     - The same period failing for a new reason is logged (its numbers and
       ids aside).
   - S9 (23 Dec), smaller and fewer segments (the first two steps towards
     parts of a day):
     - The dictionary has no least size any more. It had 1,024 slots
       however few the words, so every segment was at least 2 MiB. Now it
       has what its words need (45 terms or 1,229 bytes a slot, as before),
       and the smallest segment is 6 KiB. A word is still in its home slot
       or the next. The format is the same: a reader takes the slot count
       from the header, on a stored one as well, so segments already in
       Convex stay as they are and shrink only when they're next built.
     - A week too big for one segment is cut into its first four days and
       its last three, no longer into days; those, if still too big, two
       and two, or two and one, then a day each. The open week is cut at
       the same days, and its last days go together only once all are over,
       so nothing is sent again each midnight for being joined. Mike's
       index had 45 live segments for under two months, as most weeks are
       past 64 MiB: about 30 more a month, each costing every search a
       read a word.
     - What is live as single days is joined slowly. A period that Convex
       holds all of in smaller segments (`inParts`) isn't missing anything,
       so it goes last, newest first, one 15 minutes after any but today's
       was last tried, and today's text never waits for more than one of
       them. The days go in the same step that brings their join in. Four
       days found too big together are noted, once, and go as two and two.
       With new text or a drop it's as urgent as a covered one. `tb status`
       doesn't name one as behind, as all of its text can be found; one that
       failed or has no room has a line of its own that says so.
     - Joins never hold up what matters (review round 1): they go after
       everything else, and each gets one try at its put, not six. One that
       fails, for whatever reason, is noted as its own failure, never the
       wait shared by every period: if Convex is down, the next upload that
       matters finds that out. So a failed join costs the others that one
       try. (Holding joins off while something else had a put with no
       answer, as round 1 had it, could hold them off for good: one with no
       room, or past the 512 segments Convex lists at once, which only
       joins bring down.) One
       found too big counts for the 15 minutes too. A drop cuts the wait
       shared by every period short if anything Convex was last known to
       hold reaches into its period, whichever period that was put as (or
       if that isn't known, since a restart).
     - Left as they are: near the limit, text added to one day of a half
       week can leave no room for the half, and so for something taken out
       of another of its days, as in any whole week or month (taking the
       oldest out when full settles it); and going back to an older runner
       undoes the joins at full speed (about 0.5 GB for Mike), as it lays
       those weeks out in days again.
     - What changed is kept by UTC hour (`dirt_hour`). While periods were
       still whole days (piece 2a) everything was built and put as before,
       but for one thing that is steadier: text a put left counts as
       waiting since that put across a midnight too, where S7 forgot the put
       once the period was another. A test runs weeks of touches, builds,
       midnights and restarts, with an older runner in between at times,
       beside S7's own statements: by day in 2a, where both chose the same
       period each time but for that, and by hour since today is in parts
       (below). A time may only be later, and no later than the put; and a
       day the older runner touched is as dirty as that or more.
     - Going back to an older runner loses nothing. The day rows (`dirt`)
       are written beside the hours in the same transaction, so it finds
       what's still to go. At every open a day whose last touch isn't its
       hours' last is one an older runner cleared or touched since: its
       hours are dropped, and set again, all 24 of them, if it's still
       dirty.
   - S9, today in parts (piece 2b). Today was one segment, sent whole each
     time, so a busy day sent hundreds of MiB, and less often as it grew.
     - The layout goes by the clock 15 minutes ago: today's closed blocks of
       six hours (from 00:00, 06:00, 12:00 and 18:00 UTC), the closed hours
       of the open block, and the open hour, with no end, so text stamped in
       the future is in it. An hour closes at a quarter past the next one,
       as text takes some minutes to go up, so by then the last of it is
       there and the hour is built once. Six hours make one block and four
       blocks the day, which goes into its week as before. So a search reads
       at most 9 segments for today (3 blocks, 5 hours, the open one).
     - A day too big for one segment is laid out as its blocks, and a block
       too big as its hours. An hour isn't cut (changes are kept by the
       hour): one past 64 MiB is said in the log and `tb status`, and what
       is new in it waits until something is taken out. The open hour is
       never noted as too big, only tried again as it closes.
     - When each goes. The open hour: 10 minutes since its last put, or 3
       minutes a MiB, an hour at the most. A closed part with new text: 15
       minutes after the last of it, 30 after the first, and no sooner than
       3 minutes a MiB since its own last put. A part Convex has nothing of
       goes at once, so waking up after hours, or the first run of this
       version over a day live as one segment, takes one pass, newest
       first; the day's old segment goes with the last of them. Each part
       has its own time; none shares one.
     - After a put that went, only that pace says when the next may go. The
       waits of 15 minutes to 6 hours are for tries that weren't put: failed,
       never ended, too big or no room. The pace is never under 15 minutes
       for a period other than the open hour, so nothing that keeps touching
       a period builds it over and over.
     - A drop doesn't wait out a pace longer than 15 minutes (a part over 5
       MiB): it goes 15 minutes after that part's last put, as S7 had it for
       the whole day, but for each part at most once an hour. So something
       that takes text out of a part all the time has it sent once more an
       hour than its pace, no oftener. (Piece 2b first had drops keep to the
       pace, up to an hour; its review found that was slower than S7.)
     - A drop counts for every live segment whose time it's in, not only for
       the period now laid out there. When an hour closes, the segment it
       had while open stays live until the closed hour is put in its place,
       and has the next hour's first minutes too; the same goes for a whole
       day from the version before, until its first part is put. So the drop
       is noted in the hour that old segment starts in as well
       (`dropsReach`, at every look and every put), where it cuts short that
       period's waits and stands until its put has taken the old segment
       out, though the newer hour's own put went first.
     - A build with no words and nothing live to take out (an hour just
       begun, or a quiet one) asks nothing of Convex, so it doesn't end the
       wait every period is in while Convex doesn't answer. One that takes a
       segment out has nothing to upload either, but Convex answered it, so
       that does, in the index and in what `tb status` says.
     - A day taken over from an older runner is dirty in all 24 of its
       hours. The open hour's first put cleans those to come; a closed one
       with no text here or in Convex is built once, sends nothing, and
       isn't said to be waiting.
     - A thread part read as a build starts (S9's last review). It was left
       out whole, what Convex already had of it too, so the file that took
       the old one's place lacked it until that period was built again:
       some minutes on S7, up to an hour for a part of today. Now the index
       keeps how far each thread was when last read to its end (`whole`),
       through a restart too, and a build takes a part-read thread up to
       there, as one just before the new events came would have. So nothing
       a live file has goes missing, no build has to wait for a thread (one
       that keeps growing would hold it, and what was taken out, up), and
       what's read past there goes in once its read ends. One never read to
       its end is still left out whole, and holds the schedule until it has
       been; `tb archive build --upload` is refused meanwhile if Convex
       holds text of it. Being listed again part read no longer counts as
       never read, which held every period back until it was; and a build
       under way gets one turn in 4 beside threads being read, where it had
       none until they were done.
     - From its second review (23 Dec):
       - No row under a cut the worker was sent is in a file that's put,
         whatever its thread waits for (to be read, part read, a file that
         can't be read, held). Every cut not applied yet is taken out of
         the rows the index has, at the start of a build and again at its
         end (`applyWaiting`); one that had any to take out at the end ends
         the build. A thread it can't be done for is left out whole and
         noted. Before the end the runner also sends what was cut
         meanwhile, and a build that has a thread whose cut can't be sent
         isn't put. Left: a cut heard of between that and the put's last
         step goes up, and comes out as anything taken out does.
       - While a cut can't be applied (the index can't be written, say), or
         a thread is noted as left out for one, it's tried again each time
         the threads are listed (every ten minutes), as no build may be
         due. Its hours are marked as having something to take out in a
         write of its own, once for each set of cuts, so a build goes
         without the thread and what was cut is out of Convex meanwhile.
         `tb status` lists it. An older runner takes its note for a held
         thread's (`OLD_HELD`), and ends it as one.
       - `whole` counts only while the file offset stored with it is still
         the row's own. An older runner doesn't know the column but moves
         the offset, so what it read, cut or found rewritten can leave
         `whole` neither too low nor too high. It's set as a read ends, and
         for threads read already as the column is added.
       - Taking something out ahead of a part's pace is used up only by a
         put that worked. One that failed is tried again by its own waits
         (15 minutes, doubling).
       - What Convex holds is forgotten after a put whose answer was lost, a
         list cut short, and an index opened again: anything taken out then
         cuts the shared wait short. So does a try that failed just after
         something was taken out: its failures are counted from there. The
         random test found that one, a wait of up to an hour.
       - Nothing is built or put until what Convex holds of the threads'
         text was read once into this index (`marksRead`). An index made
         again with nothing left to read in had every period empty until
         then, on the schedule too, and an empty one takes the place of a
         full one.
       - An old segment with no end counts as holding what's taken out only
         up to when it was built, or to the last text stamped ahead that it
         has. It used to be all since, for days.
     - Near the limit an hour that has just closed may not fit beside the
       segment it's being split from. Then it waits, and with it anything
       taken out of that hour: `tb status` says there's no room. Search is to
       hide what was taken out at once whatever a segment still has (guard 8,
       piece C), and taking the oldest segments out when full is to make the
       room. That has to be there before this goes to other users.
     - For piece C: after a split two segments may have the same text at the
       same `builtRev`. The one with the higher `buildSeq` wins.
     - Left, all small (from the review of 23 Dec):
       - `buildDone` keeps what it knows of segments that are gone
         (`builtAt`, `heldTo`) while Convex lists more than fit in one
         answer, or when the last one live went: it only grows, slowly.
       - After an index made again, `buildSeq` starts over, so `heldTo` can
         be given to an older open segment with the same number. `builtAt`
         has a check for that (`periods`), `heldTo` doesn't.
       - `reachBack` runs before that put's `builtAt` and `heldTo` are
         saved, so something taken out of a later hour may have the hour
         just closed built once for nothing.
       - A second cut of a thread as a build ends, the first sent while it
         was built, lets the period be put without the thread and with no
         note of it. It's in again at that period's next put, as its days
         were touched.
     - Left: a put may take the place of 64 live segments at most
       (`MAX_REPLACES`). A period with more under it is refused as `badArgs`
       every time, and tried again up to every 6 hours for good: nothing goes
       missing, but that month stays in pieces and what's new in it isn't put.
       Two ways in, neither seen in ordinary use (a month is at most 31 days
       and today's 9 parts while the joins work): the joins fail for 8 days
       or more while each day's parts still go up; or `index.db` is made
       again, so what was too big is forgotten, while Convex holds 68 or more
       pieces of a month (17 days in four) whose text now fits in one. A way
       out: lay such a period out smaller, as one too big is, or take the
       pieces out over several puts.
   - Open for piece B (from A5): ~~each thread left out costs a full
     rebuild of its period, to settle before builds are scheduled (A6
     moves the file check to the snapshot; a thread written during the
     build still costs a try)~~ (piece B's design: nothing is left out for
     being written to); ~~and read_thread of a thread moved to
     another folder during its wait shows the rows already indexed,
     without the new folder's catch-up~~ (B0).
   - Open for piece B (from A4's review): ~~`live` isn't in the snapshot's
     leave-out set (buildSettle waits for it, and the end leaves out one
     still live); an event written after the end's post is in the segment
     until the period's next build (its period is dirty again), the
     upload's exposure, so piece B checks the worker's mark and runs the
     end's check again just before it uploads~~ (piece B's design: a live
     thread is built, and bounded by its text; the end's check goes); and
     the layout is checked at each period's start only, so a build across
     a UTC midnight can make a segment of the old layout, which piece B
     drops (anything not in plan(now); S6).
   - Open for piece B (from A4's third review): ~~held threads now flush on
     every thread.updated, and each such flush can wait up to 30 s while
     a look at the folders runs~~ (B0: only when their cuts changed); ~~a draining runner's cuts still only in
     its memory are invisible to the end during a handover, and one whose
     `store.save` failed still notifies, so `keptRecord` reads its stale
     thread.json~~ (a rewind only in the events file is applied when the
     index reads it, `catchUp`; for the rest see S7b).
   - Open for piece B (from A3's review): a build "ends" as the main
     thread's last look at the values and private threads starts, so
     ~~piece B checks the worker's mark (`buildMark`) once more just before
     it uploads a segment, and throws it away if it changed~~ (dropped in
     S6b: a removal or a value found between a build's end and its put
     touches the period above its snapshot, so the period stays dirty and
     the next build replaces the segment, and the show step (guard 8)
     decides what a hit in it shows meanwhile); a build of a month as big as the real November peaks at about
     385 MiB (A4, from 518), so plan for 450 MB; `sendValues` may start a look at the folders it
     doesn't wait for, when the sweep crosses the refresh time (as the
     uploader does); a planned period with no live segment that matches it (a layout
     changed at a midnight or a month end, nothing touched since) is
     also to build (done in S7); the uploader now waits on the index taking each of
     Convex's answers (`confirm`) before its own bookkeeping, and a
     failed index call holds that up until the next look; and ~~a piece
     cut short in Convex (`TOO_BIG`, `CUT_SHORT`) is built from its whole
     row text, so a segment finds words Convex's copy doesn't show (the
     show step hides them)~~ (S4b: not indexed).
   - Open for stage 4 (from A3's review): only the runner that uploaded
     a stretch (`uploadedBy`) can index it safely, as only it knew the
     secret values it was scrubbed and masked with. So after a move, the
     text before the move-in note is in no segment: the new runner never
     builds from it, and the old one has given the thread up. Until
     stage 4 handles it, it isn't findable through segments, and the
     completeness line must say so.
   - C3, the first half: what a search in Convex may miss of this
     computer's threads (`archive-proof.ts`), worked out in the index's
     worker from what's stored, and one line of it in `tb status`.
     - A thread's text is sure to be found only when its file is read as it
       is now, all of it is in Convex with a number and none is being sent
       again, no segment left it out, and nothing has changed in its hours
       since their segment was put. Anything else is said, from the time it
       may be missing. What's under three hours behind only moves the time
       up to which all is there.
     - So text Convex dropped for a cut, not sent again as its file can't
       be read, is said for as long as that lasts.
     - `gap_hour` has the earliest text each dirty hour may lack. It's a
       table of its own as an older runner writes `dirt_hour` by position.
       An hour an older runner touched is said whole, till it's put again.
     - The times it needs of unsent text are kept from minute to minute
       (`low_ts`, `firsts`), up to the first tool still going: what a tool
       gives out as it ends goes in before what came after it. One look
       stops after 200 ms of that, the next going on from there, or after
       a second of looking at files; `tb status` then says it isn't worked
       out yet. On the real index (1.55 million rows) a
       look takes about 30 ms, with all of it sent or none.
     - This computer's own search looks at each thread's file on disk at
       every search (`unreadOf`), so there's no list of reasons for a
       thread to be behind: a folder not read or a runner handing over are
       one and the same. What's new is ruled out when all of it is from
       other dates than asked for. A thread whose record can't be read is
       said apart. A search is of one moment (one read transaction).
     - What was heard of and isn't in yet is read in before a search, for
       300 ms at the most. A thread that's behind by under 10 seconds
       isn't named (the tool's description says it once), unless it isn't
       being read at all. Searches that come together share one read, in
       which no part starts after the 300 ms, so after a slow look at the
       secrets files there's none; a due look for secrets still gets its
       turn in between.
     - A runner that has handed over reads the records changed since from
       disk before each search, so threads started, moved, renamed, cut or
       made private on the new one are as they are now.
     - It says what it hasn't whole (`lost`), and what was left out, by
       why. That's read from the rows themselves (the `withheld` index), so
       it's known of old threads too; anything that has to do with secrets
       is only "may hold secrets". A rebuild keeps the notes. An index
       from before `withheld` gets it at the first start, in a call with 15
       minutes of its own (about 10 seconds for 2 GB).
     - All of it is said when nothing was found. When something was: in
       exact mode, what's lost of the threads shown; in ranked mode, the
       words that no event searched has, and with such a word all that's
       lost and any tools still running, but what's left out for secrets'
       sake only in few words. Else "but some have ..." in a few words.
       Of twenty everyday searches with agents at work, 2 have the long
       line (17 at first), both having found nothing; with a word that's in
       nothing put into five more, those five have it too.
     - Each kind of loss gets its own share of the 100 threads an answer
       asks about, real losses first, so none is left out for there being
       many of another. It goes on past its share till it has one that may
       be told of, up to 1,000 threads in all; past that it says "There
       wasn't time to check".
     - The check is the rule itself: in the random days, and in this
       computer's search at random (threads held, let go of, or with no
       record to read; a rebuild; an older runner between), every word said
       is found or covered by what's said, of that thread and that kind.
     - What's said when something is dropped, for every return, `continue`
       and `catch` between an event on disk and a line of the answer:

       | Where | Dropped | What's said |
       |---|---|---|
       | `readLines` | a line over 64 MB | "too big to read"; if its start has no seq, as the next |
       | `readLines`, `catchUp` | a line that isn't JSON, or has no seq | "at least N lines that couldn't be read" (several in a row count as one), whatever the dates, and whatever is cut before or after, as its place isn't known |
       | `readLines` | a last line with no end yet | the thread is behind |
       | `catchUp` | a file that can't be opened or read, or any other throw | "couldn't be indexed" |
       | `catchUp` | a file that's gone | nothing: what was read stays, and there's no more of it |
       | `catchUp` | what a rewind, an edit or a message held back took out (`cutOut`) | nothing: it's out on purpose |
       | `catchUp` | a seq over 16.7 million | nothing: no thread comes near |
       | `catchUp` | an event with no time that can be read | found, but not in a search by dates; nothing said (the runner writes the time itself) |
       | `DocBuilder.see` | questions to the user, approval and review cards, answers to them (but what the user wrote as they refused, which is indexed), plan steps, a turn's error | the tool's description |
       | `DocBuilder.see` | the runner's own events with no words of the thread's in them (a turn's start, a usage notice, a button's label) | nothing |
       | `DocBuilder.see` | what `search_threads` itself printed | the tool's description |
       | `DocBuilder.see` | a call past 200 open at once, its result and diffs | "from when over 200 were open at once" |
       | `DocBuilder.see` | a result or diff with no call, a second result, a second call with one id | "couldn't be matched up" |
       | `DocBuilder.see` | a call not ended yet | "tool calls still running", unless its dates rule it out, in a thread read in part too; if that thread is said to be behind, only that |
       | `DocBuilder.see`, `retract` | withheld, for any reason: the call, its result, and each of its changes, those from before the one that touched a secret file too | by a row of its own, at its own time: "of an earlier command", "too long to check", else "may hold secrets" |
       | `DocBuilder.finish` | text cut as it was written | "cut short as it was written" |
       | `persistedOutput` | a long output that couldn't be copied | the same (it's written as cut) |
       | `inputText` | what's past 4 MB of a call's input, however deep | "too long to index whole" |
       | `inputText` | null, and a key with nothing in it | nothing: there's no text |
       | `put` | the check for secrets throws, or a kept piece won't open | "the check for secrets failed"; when something's found, with what's left out |
       | `blobPieces` | an output's file that's gone or can't be read | "only the start was kept" |
       | `blobPieces` | the rest of an output that can't be cut cleanly, or has too many pieces | "too long to index whole" |
       | `spansOf` | a row whose masks can't be read is masked whole | the runner's log only |
       | `catchUp`, `isExcluded` | private threads | the answer's last line, always |
       | `dropGone`, `reconcile` | a thread deleted or moved away | nothing: it isn't this computer's |
       | `flushIds`, `hold` | a thread whose folder's secrets can't be read | the thread is behind, at once |
       | `readIn` | not read in within 300 ms, past the first 20 threads, or a flush that fails | the thread is behind, from 10 seconds on |
       | `freshRecords`, `known` | a record that's there and can't be read | "record can't be read" |
       | `recordsSince` | a thread's folder with no record, after a handover | nothing till there is one; found by the index, "record can't be read" |
       | `behindOf` | no time to look at every file | "There wasn't time to check" |
       | `lostIn` | an index with no list of what's withheld yet (a runner handing over, while the next makes it) | "There wasn't time to check" |
       | `search` | the index is down | said, and why |
       | `search`, `exact` | the time ran out | "ran out of time" |
       | `ranked` | common words, single letters, words past 32, threads past 500 | each said |
       | `exact` | over 32 words | the search fails, and says so |
       | `exact` | words either side of a cut in an output over about 1 MB, which is indexed in parts | the tool's description |
       | `ranked`, `inNone` | a word that's in no event searched, beside one that's found | "No event searched has" it; one there was no time to look for isn't named |
       | `search` | a project no one project is called | the search fails, and says so |
       | `rankedMatch`, `exactMatch` | a query with no word in it | "no word or number in that" |
       | `formatSearch` | a thread found that may not be shown | its record can't be read: said; gone or private: nothing |
       | `formatSearch` | what doesn't fit | "More than fits here", with a cursor |
       | `sifted` | threads behind past the first 100 | "at least"; none of the 100 to be told of: "There wasn't time to check" |
       | `siftLost` | threads with a loss past its kind's share | "at least"; none to be told of in 1,000: "There wasn't time to check" |

     - Left: events not whole (but those withheld) in threads read before
       `lost` was there, or by an older runner since, aren't known, nor is
       text nested over 8 deep in a call's input there till the index is
       built again; a runner handing over names a thread the new one has
       moved to another Mac as behind, till its files are put away; events cut at 16 MB as they
       go to Convex aren't counted (for C2); a moved thread's older part
       isn't in the line; text dated before what its file says next may be
       missed until it's read; and the index doesn't read again what a cut
       took out if the cut is taken back (nothing takes one back today).
   - For piece C, from S8's reviews: what of a thread other computers can't
     find yet. A first go (`notFindable`) said "nothing missing" in the
     cases below, so it was taken out (C3, above, says them). Its tests, one each:
     - seqs in `confirmed.holes`, which a build skips;
     - a thread held now (`ArchiveSearch.held`), with new text or not,
       before any build has noted it;
     - a thread whose file the worker can't read (`failed`);
     - one just released (held, not read to the end, sent again, or given
       its number) and its period not built since: `builtRev` isn't raised
       by a release, so it says the text is in when it isn't;
     - a period with no room, so no segment and no `builtRev`;
     - a day too big for a segment;
     - an event or piece too big to index;
     - text from before a move, in no segment;
     - events on disk the index hasn't read yet;
     - text behind a tool call that hasn't ended (`settled` stops there);
     - a moved thread with a `redo` before its own first seq and nothing of
       its own sent: nothing goes up again;
     - asked on a runner that has handed over its index.
   - Next: the rest of piece B, slices S4b to S8 as its design lists
     them, then piece C, search.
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
7. **History from before a move** (stage 4, not piece B). Once the old
   runner gives a moved thread up and builds its periods again, the text
   before the move-in note is in no segment: the new runner never builds
   from it. The old runner could keep a moved-away thread's own rows
   (marked away: no more reading, its `through` frozen); its segment
   would stay valid under Show, as the re-homed text keeps `uploadedBy`
   and `rev`.

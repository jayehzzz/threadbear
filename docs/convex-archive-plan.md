# Every thread kept in Convex, as files

Plan written 11 Dec 2026 (thread c9504ec5), and changed the same day
after an Opus review found twelve gaps. No code yet. Mike asked how
Agent Archive could become standard for other people, then turned to
"full Convex": everything a thread did goes to the person's own Convex
deployment, old data is archived, and a small index stays searchable and
can pull the rest back. He was shown three designs with costs and picked
**compressed files from the start**, with **pictures and clips uploaded
too**: "if Convex itself will be the default archive target then the images
and everything is an important part of that".

It takes over from full sync (docs/convex-backend.md, "Full sync"), and it
changes what the Agent Archive add-on is for (docs/agent-archive-plan.md).

**18 Dec 2026:** parked, and partly replaced. Mike asked for what Agent
Archive does to be built into Threadbear, so searching every word of
every thread from any computer is now docs/archive-search-plan.md. That
plan keeps this one's text chunks (its stage 1, with changes), and drops
the digest, "Tool output is never indexed in Convex", "Not Agent
Archive" and a store of the user's own. Pictures, clips and old message
rows stay as written here, not started.

## The idea

Tool output, tool input, reasoning and diffs never become database rows.
When a turn finishes, the runner scrubs its events, gzips them into one
small file and uploads it to Convex file storage, with a pointer row
saying which thread and which events it holds. Pictures and clips go to
file storage as they are. Messages stay rows, as today, while they're
recent.

```text
  runner (the Mac keeps every event, as now)
     |  each finished turn: scrub, gzip, upload
     v
  +----------------------------------------------------------------+
  |  the person's Convex deployment                                |
  |                                                                |
  |  rows:   threads (title, keywords, last reply, digest)         |
  |          messages (recent ones), pointers to the files         |
  |  files:  one gzipped chunk per turn, pictures, clips           |
  +----------------------------------------------------------------+
     |  a file is fetched by its link when someone opens a tool,
     |  an old thread or a search hit, and read on their device
     v
  phone, website, the user's other machines
```

Three things make this cheaper and simpler than rows:

- **No database traffic.** Convex charges for every row written, read
  again to be packed and read again to be deleted. A file is written once.
- **Nothing to pack later.** The files are already the archive, so
  "archiving" old data is leaving the files where they are, or moving them.
- **Pulling back is a download.** A phone opening a three-month-old thread
  fetches its files and reads them there. Nothing goes back into the
  database.

## How much data

Measured on the M5 on 11 Dec 2026: 47 days, 4,128 threads, 23,058 turns
(about 490 a day), one very heavy user. Bruce and the cloud runner aren't
counted.

| | A day | A month | A year |
|---|---|---|---|
| Events (`events.ndjson`) | 45 MB | 1.35 GB | 16 GB |
| The same, gzipped (4 to 1, measured on a 60 MB sample) | 11 MB | 0.34 GB | 4 GB |
| Pictures and clips (`media/`) | 128 MB | 3.8 GB | 46 GB |

- Events by kind: tool results 56%, tool calls 23%, reasoning 8%, diffs 4%,
  what the user and the agent say about 5% (2 MB a day), the rest notes
  and turn markers. Tool output over 64 KB sits in `blobs/` beside the
  events (0.19 GB in 47 days) and goes into the chunks too.
- An average turn is about 90 KB of events, 23 KB gzipped. An average
  thread is about 0.5 MB with its `blobs/`, a little over 0.1 MB gzipped,
  in five or six turns.
- Pictures: 2.9 GB png, 1.2 GB mp4, 0.9 GB jpg held. Only 3.5% are
  duplicates of another file. 17 files are over 16 MB (0.84 GB between
  them).
- A light user (15 turns a day) is about 3% of all this.

## What it costs

Convex's prices on 11 Dec 2026 (convex.dev/pricing and
docs.convex.dev/production/state/limits), US rates. Sydney, where Mike's
deployment is, costs 1.3 times as much.

| | Free (hard limit) | Starter | Pro ($25 a developer a month) |
|---|---|---|---|
| File storage | 1 GB | 1 GB, then $0.033 a GB a month | 100 GB, then $0.03 |
| Data egress (files served) | 1 GB a month | then $0.132 a GB | 50 GB, then $0.12 |
| Database storage | 0.5 GB | then $0.22 a GB a month | 50 GB, then $0.20 |
| Database I/O | 1 GB a month | then $0.22 a GB | 50 GB, then $0.20 |
| Search index storage | 0.5 GB | then $0.55 a GB a month | 1 GB, then $0.50 |
| Function calls | 1M a month | then $2.20 a million | 25M |

What this plan adds, for Mike, at Sydney's Starter rates:

| | After a year | Note |
|---|---|---|
| Event chunks, 4 GB | about $0.13 a month | |
| Pictures and clips, 46 GB | about $1.95 a month | grows by about $0.16 a month each month |
| Function calls | about 75K a month | about five a turn: the upload link, the upload's own steps and the pointer row |
| Database I/O and storage | next to nothing | pointer rows of about 150 bytes |
| Egress | cents | $0.17 a GB, only for what's opened |

On Pro all of it is inside the included 100 GB for about two years. On
Free, a light user's chunks (about 10 MB a month) fit for years and their
pictures (about 115 MB a month) fill the 1 GB in about eight months; Mike's
pictures alone would fill it in eight days. So Free needs "What happens
when it's full" below.

For comparison, the two designs passed over:

- **Rows, then pack** (events as rows for X days, then packed into a file):
  about 4 GB of database I/O a month for Mike and 1.35 GB of rows standing,
  about $1.10 a month more on Starter, and over Free's I/O limit within a
  week. Packing a big thread also meets Convex's 16 MiB a transaction.
- **Indexing tool output for search in Convex:** 16 GB a year of rows plus
  the same again in the search index, about $15 a month after a year and
  climbing. This, with embeddings, is what took Agent Archive's Convex to
  137 GB of I/O in October against Pro's 50 GB.

## What goes where

**Rows, kept for good:**

- `threads`: as today.
- `threadDigests`, new: one row a thread, at most 2 KB, with its own
  search index (below). Not a field on `threads`: lists read every thread
  row whole (read rule 1), and a runner key's thread row is capped at
  8,192 bytes.
- `eventChunks`, new: `threadId`, `fromSeq`, `toSeq`, the file's storage
  id, its bytes and sha256, the redaction rules version it was scrubbed
  under, where it is (`convex`, later a store of the user's own), and
  when. About 200 bytes a row.
- `threadPictures`, new: `threadId`, the event `seq` and position the
  picture belongs to, the storage id, bytes, sha256 and type. One row a
  file: a runner key may not put one stored file on two rows
  (`mustBeUnnamed`), and only 3.5% of pictures are duplicates, so the
  same picture in two places is simply stored twice.

Both new tables join the file lifecycle from the first stage, or their
files are lost or left behind: `storageInUse` (without it `pruneFiles`
deletes a runner key's upload after a day as unused), the list of tables
cleared when a thread is removed, cleared or taken over (`clearThread`),
and the list a move between runners carries across (`convex/moves.ts`).

**Rows, while recent:** `messages`, as today.

**Files:**

- **A chunk** is gzipped NDJSON: events as the runner holds them,
  scrubbed, with any `blobs/` text they point at put back inline. A chunk
  closes when the turn finishes, or after 1 MB of events or two minutes in
  a turn that's still going, so a long turn shows on other machines before
  it ends. Only the gzip and upload helpers of `runner/src/move-pack.ts`
  carry over; a move's sealed, short-lived pack is a different thing.
- **Only finished tools go in.** Full sync decides what to withhold a tool
  at a time, once it has finished: a later diff to a secret file withholds
  the input that came before it (`full-sync.ts`, `finish`), and whether a
  background job's output is safe carries from one turn to the next
  (`safeJobs`). So a chunk closed mid-turn holds only tools that have
  finished, a tool still running waits for the next chunk, and the
  withhold state is the thread's, not the turn's.
- **Pictures** go up as they are. No re-encoding: the M5 must never drive
  the hardware encoder, and recompressing screenshots is a later saving to
  measure, not part of this.
- **Clips and anything over 10 MiB** go up in pieces of at most 10 MiB,
  named in order on one row, as a move's chunks are. A runner key's upload
  is held whole in memory by the backend and capped at 10 MiB
  (`MAX_RUNNER_UPLOAD_BYTES`), and the main Mac's direct upload has
  Convex's two-minute limit on a slow link. Until that's built (stage 4),
  a file over 10 MiB stays on the Mac and its row says so.

**What never goes up:** what the runner withholds today
(`runner/src/withhold.ts`: an environment dump, a secret command, a
secret file, output too long to check, the output of an earlier command),
and those tools' screenshots. The chunk keeps a marker for each, with the
reason, so a phone can say why there's nothing to show. So Convex holds a
scrubbed copy, not the Mac's exact record. If the Mac is lost, those are
lost.

**How a file is read:** never by its storage link. A link from
`ctx.storage.getUrl` works for anyone who has it until the file is
deleted, and these files are kept for good, so a phone or browser whose
token was later taken away could keep a transcript's link. Shared pages
already refuse raw links for this reason (`convex/share.ts`). Chunks and
pictures are served by an HTTP route that checks the caller's token each
time, and a shared page never reads a chunk: tool output is never on a
shared page today (`convex/phone.ts`), and that stays.

## The index, and pulling back

Kept in Convex for good and searched: each thread's title, last reply, the
librarian's keywords, and the new **digest**, written when a thread is
archived, in `threadDigests`. The digest is the librarian's brief plus
lists taken straight from the events with no model: files edited,
commands run (the first 100 characters of each, repeats dropped), links
opened, pull requests and commits. At 2 KB a thread it's about 65 MB a year of rows for Mike, and
about as much again in the search index.

Message text stays searchable while its rows are in the database (the
`search_text` index, as the phone uses today).

A hit on an older thread, or opening one, downloads that thread's chunks
(about 0.1 MB), unzips them on the device and reads or searches them
there: a second or two on a phone. The device keeps them, so the next open
is instant. Nothing is written back to the database.

Tool output is never indexed in Convex. The Mac has every event on disk,
so searching every word locally is a separate, smaller piece (a SQLite
full-text index in the runner) that doesn't depend on this plan.

## After X days

With files from the start there's less to do at X days than Mike's first
sketch had. Three things can happen, each its own setting, 30 days to
start, given here by how much they matter:

1. **The Mac may clear its own copy of old pictures.** `archivedMediaDays`
   is only set on Mike's runners today, "until archiving to their own
   storage is worked out". Once a thread's pictures are confirmed stored
   (their sha256 matches), any user can turn it on.
2. **Files can move to a store of the user's own** (stage 6): Cloudflare
   R2, Backblaze B2, anything that speaks S3, or a server of theirs. The
   pointer row says where a file is, and the backend's route serves it
   from either.
3. **Old message rows could leave the database, later, if it's worth
   it.** A thread archived more than X days ago would have its message
   rows written into one more chunk and deleted. How much that saves isn't
   known: `messages` was 93% of the mirror's database storage on 2 Nov,
   but the 8 to 10 MB a day measured then was the whole database in its
   first week, old threads' first upload included, and the code's own note
   puts the M5's whole history of about 83,000 messages at 21 MB
   (`convex/sync.ts`, `messageBytes`). It also costs what files from the
   start avoid (each row read to pack and again to delete), needs an
   action, since a mutation can't store a file, and changes three things
   people see: a phone on today's app shows an old thread empty
   (`phone:messages` answers no rows and no more), search by message text
   stops finding it, and a thread shared after its rows left shows
   nothing. So it's the last stage, measured first, on its own switch,
   with a new API version and an iPhone release, and sharing a thread
   brings its rows back.

## What happens when it's full

Free's limits are hard and belong to the whole team, so the runner must
never be the reason someone's other projects stop.

- **The backend keeps the count**, one number for the deployment: bytes
  in file storage across every runner, with what's there already (reply
  pictures, artifacts, box saves). A runner can't do it: `convex-use.ts`
  sees one runner's writes, and the main Mac's direct uploads leave no
  record today. `tb status` shows it beside the I/O and storage estimates.
- **A chunk counts as its real size.** An upload is charged as at least
  64 KiB today (`MIN_UPLOAD_CHARGE`), nearly three times an average chunk,
  and a runner key may store 150 MiB and send 200 MiB an hour: about 2,400
  chunks. Chunks and pictures get an allowance of their own, as a move's
  pieces have.
- A cap on what this feature may store, 700 MB to start on Free (asked
  for at setup; none on a paid plan unless the user sets one). Convex
  counts backups as file storage too, so someone with backups on has less
  room than the cap assumes.
- Past the cap, the oldest pictures leave Convex first, then the oldest
  chunks. The Mac still has them, their pointer rows say "on the Mac", and
  opening one asks the runner for it, as tool screenshots are fetched on
  tap today.

## Privacy

- **Scrubbing is the runner's.** Chunks go through the same passes full
  sync uses (known secret values, then the `redaction.ts` rules, with
  withheld tools left out) before they're gzipped. The backend's second
  pass (`cleanBody`) can't read inside a gzipped file, so a runner too old
  to scrub uploads nothing.
- **New rules reach old chunks through the runner.** Today a new redaction
  rule is applied to what's stored by `scrub-stored.mjs`, which can't read
  a gzipped file either. Each pointer row says which rules version its
  chunk was scrubbed under, and the runner, which has the events, uploads
  chunks under an older version again and the old file is deleted. A
  chunk whose runner is gone, or whose thread has left that runner's disk,
  is deleted instead.
- **Pictures can't be scrubbed.** Pasted pictures and pictures in replies
  already sync by default. Agents' screenshots are new: they can show a
  dashboard with a key on it. The switch's description says so.
- **Not encrypted, to start.** These files sit in the user's own
  deployment, as their messages do today. Encrypting them on the Mac so
  Convex only holds scrambled bytes is possible, but there's no key the
  Mac, the phone and the website all hold today (each runner and phone has
  its own), and the website and shared links would need one. It's in
  "Still to decide".

## What it replaces, and what it doesn't

- **Full sync's rows go.** With this on, nothing is written to
  `eventBodies`; what's there empties itself in 30 days (`pruneBodies`).
  Its size cuts (96 KB of a tool's text) go too: a chunk holds the whole
  output.
- **Tapping a tool** on the phone or website reads the chunk instead of
  `phone:eventBody`. A phone or website too old to know about chunks gets
  what it gets today for output past 30 days: fetched from the runner.
- **Tool screenshots** no longer wait for a tap once they're uploaded.
  `heldPictures` stays for the ones that aren't.
- **Not Agent Archive.** This is Threadbear's threads only, scrubbed. The
  add-on still does what it does now: every session run outside
  Threadbear, the CLIs' own exact record, and search by meaning. It also
  becomes one of the stores in stage 6, and its stage 4 (moving its code
  into this repo) is dropped: it's published by itself when Mike's ready,
  under a bear name he hasn't picked yet (Bearchive, LoreBear and LogBear
  were offered).
- **Memory** is the layer above: the Memory Vault's notes name the threads
  they came from. Reading another runner's thread stays the main Mac's
  alone, as now (`convex/runnerAccess.ts`), so this doesn't by itself let
  an agent on another machine open one.

## Stages

Stages 1 to 5 land behind one experiment, `convexArchive`, off by default
and on for Mike, and replace `sync.full` when they're standard. Stages 6
and 7 get switches of their own.

1. **Chunks.** The runner uploads chunks of finished tools; `eventChunks`
   with its place in `storageInUse`, thread clears and moves; the
   allowance and real-size counting for chunks; the deployment's byte
   count; the token-checked route that serves a chunk; the rules version
   on each row and the re-upload for an older one. The desktop's view of
   another machine's thread reads tool output from chunks. No backfill.
2. **Phone and website** read tool output from chunks: a download, an
   unzip and a small cache on each. The iPhone part needs a release.
3. **Pictures** up to 10 MiB, with `threadPictures`, the cap and "what
   happens when it's full". `archivedMediaDays` can then be offered to
   everyone.
4. **Clips and other big files**, in pieces.
5. **The digest**, and search over it on the phone, the website and the
   Mac.
6. **A store of the user's own** for old files, and a command to upload
   what the Mac already holds (`tb archive backfill`, slowly, in the
   background: 0.45 GB of chunks and 5 GB of pictures for Mike).
7. **Old message rows leave the database**, if measuring says it's worth
   it ("After X days", 3).

## Still to decide

1. **Whose default.** Full sync is off and never offered (Mike, 13 Nov,
   as he never opens tool output). This plan keeps it a switch the user
   turns on. Making it the default for new installs is a separate call,
   after stage 4 has run on Mike's deployment for a while.
2. **Encryption** of chunks and pictures on the Mac, and how the phone and
   website would get the key.
3. **X**, and whether one number covers message rows, the Mac's pictures
   and moving files, or three.
4. **The add-on's name.**

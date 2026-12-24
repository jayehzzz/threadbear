# Runner protocol: Highlights, panels and connectors

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Highlights

The Mac app's right-hand rail (like VS Code's secondary side bar) has a
button per panel, Patches at its foot, and Highlights at its head: what a
thread has made, shared and pinned for Mike, so it doesn't scroll away
with the transcript.

```ts
type HighlightKind = "file" | "link" | "pr" | "commit"
type Highlight = {
  id: string            // "<kind>:<path, url or sha>"
  kind: HighlightKind
  title: string         // the file's name, a link's text (else host and
                        // path), "owner/repo#12", a commit's first line
  url?: string          // link, pr
  path?: string         // file: absolute
  how: "pinned" | "written" | "opened" | "mentioned" | "created" | "committed"
  note?: string         // a pin's reason, in the agent's words
  show?: true           // no longer sent: an older runner's pin asked to be shown
  sha?: string          // commit: short sha
  branch?: string       // commit
  pushed?: true         // commit: a later git push in the thread sent its branch
  watched?: true        // pr: its auto-fix wand is on
  seq: number           // the event it was first seen in (a pin: lastSeq then)
  lastSeq: number       // the latest event that mentioned it
  at: string            // when it was first seen
}
type ThreadHighlights = {
  highlights: Highlight[] // pins first, then the rest newest first: at
                        // most 80 (pins are always kept)
  edited: string[]      // files the thread edited, absolute, newest first,
                        // at most 200
  brief?: { text: string; at: string } // the librarian's line on where
                        // the thread is up to (see Projects)
  runs?: CiRun[]        // GitHub Actions runs its pushes, dispatches or re-runs set off
}
type CiRun = {
  id: string            // "run:<GitHub's run id>"
  workflow: string
  status: "queued" | "running" | "passed" | "failed" | "cancelled" | "skipped"
  url: string
  sha: string           // short
  branch?: string
  event?: string        // push, pull_request, workflow_dispatch...
  at: string            // when GitHub made it
}
```

The runner finds them in the thread's events, with no model, the first
time a client asks and then from where it got to:

- **Files written**: a `Write` (or Codex file change) of something Mike
  would look at rather than code: `.md`, `.html`, `.pdf`, images, video,
  `.csv`, `.txt`. Code goes in `edited`.
- **Opened**: each file or URL a command passed to `open` (`open -a App`
  skips the app). A relative path is taken from the thread's folder and
  must exist.
- **Mentioned**: links in an `assistant.text` (Markdown links and bare
  URLs) and absolute or `~/` paths of files that exist (in a link or in
  backticks). A GitHub pull request's URL is a `pr`. A URL over 2,000
  characters isn't one.
- **PRs created**: pull request URLs in the output of a command that ran
  `gh pr create`.
- **Commits**: the `[branch sha] message` line `git commit` prints. A
  later `git push` that prints `a..b branch -> branch` (or `[new branch]`)
  marks that branch's commits `pushed`.

**Pins.** An agent pins with the `pin` tool: `{ path? | url?, title?,
note?, show? }` (a path relative to its folder is fine; it must exist;
a url is at most 2,000 characters).
A pin of something already found is the same item, now pinned. `show`
asks the app to open it in the pane, so an agent shows Mike a mockup
there instead of running `open`. It's a `panelRequest` (see Showing
panels) with `panel: "highlights"` and `highlight` naming the pin, so it
opens when Mike is looking at the thread, now or later, and every pin
with `show` asks again: the same page pinned after an edit comes up
again. (It was a `show` flag on the item until 8 Nov 2026, which the app
only acted on the first time it saw it, and never for a thread it hadn't
fetched yet.) The app opens the pin as a file panel beside Highlights, fetching
the thread's highlights first if it hasn't got that one, then calls
`threads.panelShown`; one that's gone opens Highlights. The tool waits
up to 2 seconds for that, as `show_panel` does, and says which. Only the pane: a file shown this
way never opens in its app (a project file included), and a link only
opens by itself if it's a web page, where a click on it would go. `unpin { id }` takes one off
again. The tools' descriptions say when to use them.

The Windows desktop app refuses network shares and device paths before
probing a local file, including a hover card or file search. Its resolver
checks each link or junction without following it, refuses mapped network
drives, and holds checked names against replacement while
resolving. It normalizes dot segments before following links and refuses
ambiguous names ending in a dot or space. Local links to local files keep
working. Windows reads its local file previews and folder listings under
this guard, without asking the runner to resolve the raw path again; unsafe
child links remain visible by name without probing their targets. Local
pictures are decoded from a guarded byte snapshot in the background. Reads,
directory enumeration and editor saves reuse checked handles; ordinary
writers can keep a log or document open while it is previewed.
Folder thumbnails use guarded bytes too, and omit rows whose size couldn't
be checked. A Windows drag also checks the volume and file ID, so a hard
link swapped in at the same path isn't the file that was grabbed.

**The brief.** The librarian's look (see Projects) also answers with a
line or two on where the thread itself is up to, kept on the thread and
sent as `brief`. No extra model call: it's the same look.

### Worktrees

A repo can ask for each new thread to get a git worktree of its own
(docs/thread-worktrees.md has the why and the details). A patch file's
default export says so, beside its actions:

```ts
export default {
  worktree: {
    setup: "./scripts/setup.sh",    // run in the new worktree before the first turn; optional
                                    // (one script and plain words: see "Trusting a repo's patches")
    check: "./check.sh --quick",    // run by `tb land` before main moves; optional
    teardown: "./scripts/teardown.sh", // run in the worktree's root when the thread is archived
                                    // or deleted, before the cleanup; optional (as setup)
    keep: [".build"],               // folders inside the repo (relative, no ..) kept between threads, so a
                                    // build cache survives; optional (see below)
  },
}
```

The first patch in the thread's own folder chain with a `worktree` wins;
`~/.threadbear/patches/` and project folders never count. The repo is the
git toplevel of the folder holding `.threadbear/`, and its main checkout
is the one with `main` checked out. A malformed `worktree` (not an object,
a `setup`, `check` or `teardown` that isn't a command, or a `keep` that isn't a non-empty list of relative folders inside the repo) is the file's `error`.

A new thread in such a repo (from `threads.create`, `create_thread` or a
schedule, unless `worktree: false`) gets, before its first turn starts:
`git worktree add -b thread/<id8> <parent>/<repo>-threads/<id8> main` from
the main checkout (`<id8>` is the thread id's first 8 characters; with `keep`, a spare is reused or a new `<repo>-threads/slot-<n>` is made, which outlives the thread, as docs/thread-worktrees.md says), a `cwd`
in the same subfolder of it, `setup` run in its root (an `action.run` with
`trigger: "worktree.setup"`, under the first turn; a failure is shown and
the turn goes on), and a few lines in the agent's appended system prompt
saying where it is and that `tb land` puts it on main. If the worktree
can't be made (a leftover folder or branch of that name, no checkout on
`main`), a `system.note` says why and the thread starts in the folder
asked for. The summary carries `worktree` from then on.

`tb land` rebases first (refusing straight away on a conflict), then takes
an OS lock at `threadbear-land.lock` in the repo's common git directory,
rebases again on the main it finds, and holds the lock through the check
and fast-forward. The CLI reads the patch's check after rebasing.
Other landings of that repo wait, even from
other CLI processes; exiting releases it. Those waiting are queued in
`threadbear-land-queue/` there, and the next holder checks them all
together with its own and lands them at once (docs/thread-worktrees.md,
"Landing together"). A failed grouped check prints its exit code and the
last 40 lines of output (up to 8,000 characters) before retrying smaller
groups; it only refuses an individual landing if that landing's own check
fails. A patch load error,
or a check that changes the branch or leaves changed or untracked files,
stops the landing.
The Land command action has an hour for its wait and check, rather than
the usual ten-minute command limit. The fast-forward names the checked
commit, so it cannot pick up a later, unchecked branch tip.

Hand-merges from borrowed worktrees also take this same lock before
rebasing and checking, and keep it through the fast-forward. A plain git
merge does not take the lock; it can invalidate a queued landing's check.
Rebased combinations always need validation again, even if the changed
files do not overlap. See docs/thread-worktrees.md for the command.

`tb land`, in the worktree, refuses with uncommitted changes, rebases on
main (a conflict aborts and names the files), runs `check`, then
`git merge --ff-only` in the main checkout (refused, and nothing changed,
if main's own uncommitted changes are in the way) and prints what landed.
It pushes only in a repo listed in runner.json's `pushAfterLanding`
(docs/thread-worktrees.md, "Syncing main with GitHub"). `--dry-run` stops
before main moves.

When the thread is archived or deleted, `teardown` runs first in the
worktree's root, whether or not the branch landed (an `action.run` with
`trigger: "worktree.teardown"`, outside any turn; for a deleted thread only
a notice if it didn't run or failed). It has the action timeout, past
which it's ended (SIGKILL if SIGTERM doesn't do it), and a failure is
shown but doesn't stop the cleanup. It runs once per archive, and only
while the folder is still the thread's own worktree on its branch, not a
link to somewhere else. Then a
worktree whose branch is on main
(or has nothing of its own) is removed with its branch; otherwise both stay,
with a `system.note` saying how to land or drop them. A thread whose
worktree was removed gets a fresh one with its next message, made from main
as a new thread's is (same branch name, the patch's setup run), with a note;
only if none can be made (no patch asks for one, or making it fails, which
is said) does it carry on in the main checkout. One whose
worktree stayed carries on in it, and its next turn says (to Mike and the
agent) that the teardown ran, so what setup made may be gone.

## Showing panels

An agent puts one of the app's panels in front of Mike with the
`show_panel` tool, `{ panel, where? }`, when what he should look at is a
panel rather than a file or a link (those are `pin` with `show`). It opens
the panel, or brings it to the front wherever Mike put it. It never moves
or resizes a panel that's open: Mike's layout is his.

`panel` is `highlights`, `browser` (`threadbear.browser`) or `patches` (the thread's own; Patches only when
it has patches), one of the thread's `panels` by id or title (any case),
or `usage`, `updates` or `connectors` (the app's Usage and Updates
panels, and Settings > Connectors, which was a panel until 11 Dec 2026).
`reload: true` loads a
web panel's page afresh as it's shown, for an agent that has just changed
it (a patch's page served from its folder, say). `where`
says where a closed one opens: `tab` (a tab beside the thread, which
closes again when the main panel moves on, as a review's does), `left`,
`right`, `top` or `bottom` (along that side of the window), or `window`
(a window of its own). Without it, a closed panel opens where the app
would put it: a thread's panels beside its other open ones, else down
the right; Usage, Updates and Connectors under the threads list. An open panel
ignores `where`.

```ts
type PanelRequest = {
  id: string            // the request's own id
  panel: string         // "highlights", "patches", "usage", "updates", "connectors", or one of the thread's panels' ids
  title: string         // the panel's name: "Highlights", "Convex"
  where?: "tab" | "left" | "right" | "top" | "bottom" | "window"
  highlight?: string    // pin with show: the pin to open (panel is "highlights")
  reload?: true         // show_panel's reload: a url panel's page is loaded
                        // afresh (from its own address) as it's shown
  at: string            // when the agent asked
}
```

The runner checks the name (an unknown one is the tool's error, listing
what the thread has), keeps the request on the thread as `panelRequest`,
replacing an older one, and sends the summary. The app shows it once Mike
is looking at the thread: the app is in front and the thread is the one
in the main panel (a thread open in a panel of its own doesn't count, as
the side panels follow the main one). That's straight away if he already
is, or else when he next opens the thread or comes back to the app. Then
the app calls `threads.panelShown`, which clears it. A message from Mike
(typed, or from his phone; not a runner, schedule or agent message)
clears it too: he has seen the reply it went with. The tool waits up to 2
seconds for `threads.panelShown`, so its answer says whether Mike has the
panel in front of him now or will when he next looks.

A request naming a pin waits for a successful highlights answer requested
for that pin before a missing pin falls back to Highlights. Other pane or
thread updates and failed fetches leave the request waiting; later fetches
from a busy turn do not hold back the answer it needed.
Transient fetch errors are retried while Mike is looking at that thread.

During a handover the request stays with the thread on the runner that
has it, and the primary passes `threads.panelShown` on as it does any
thread's request.

`tb show-panel <threadId> <panel> --json` exposes this to local tools through
the authenticated `threads.showPanel` RPC. The primary checks the Mac app's
connection before forwarding to a draining runner. An unavailable app leaves
no request. An accepted request can be pending without changing the selected
thread, and its `shown` field says whether the app already acknowledged it.
The Mac app advertises `browserPanel: true` in `hello`, as does the GPUI app
on a Mac; a Browser request
returns unavailable for older apps that cannot promise this handoff path.

BrowserBear uses this only for `handoff` of a page in the agents' browser, which
has no in-page pill: the page's window comes to the front and the Browser panel
shows it marked Your turn with Done, including when the panel wasn't previously
open. The Mac app also opens Browser when its selected thread has a tab marked
Your turn. That waiting tab survives the one-shot request being cleared by a
message, so a later return to the thread still shows the handoff.

### The Browser panel

The desktop app's Browser panel (`desktop/gpui/src/agent_browser.rs`) uses BrowserBear's existing private Unix socket
(`~/Library/Application Support/BrowserBear/browserbear.sock`). It lists the
pages a thread is using, each with a still and a Show window button. It doesn't
stream pages or send input to them (since 8 Nov 2026): the page is used in its
own real window, in the agents' browser (Helium) or in one of the user's Chrome
profiles.

- `panelState` reports connected Chrome profiles and the pages in them that
  ordinary BrowserBear commands associated with threads. Pages in the agents'
  browser come from `agent/tabs.json` in BrowserBear's folder, which also names
  the browser (`browser`).
- `{cmd:"panelStill",thread,args:{tab,profile,width}}` returns
  `{data,at}`: a small base64 JPEG of the page, or `data: null` when there's
  none just now. BrowserBear refreshes it at most every 3 s in the agents'
  browser and every 20 s in a Chrome profile (its debugger keeps Chrome's
  "started debugging" bar up), and never takes one of a page handed to the user
  in their own Chrome.
- `{cmd:"panelShow",thread,args:{tab,profile}}` brings the page's real window
  to the front.
- `markDone {tab}` is the Done button for a page waiting on `handoff --wait`.

BrowserBear checks that the thread owns the page in that exact profile (the agents'
browser is `agent-chrome`), as the same tab number can be in two. Replies use
`{id,ok,result|error}`. No cookies, passwords, OAuth tokens or browser profile
files are read or imported, and stills stay in memory on this Mac. Both sides
ignore fields they don't know.

## Pull requests

A github.com PR link clicked in a reply or in Highlights opens as a dock
panel beside Highlights (panel id `threadbear.pr:<canonical url>`) rather
than in the browser. Un-moved PR panels follow their thread (closing on
switch and returning with the thread); dragging one to another group or a
window of its own keeps it open across threads. The runner reads it with
the gh CLI (`runner/src/github-pr.ts`), signed in as whoever `gh auth` is
on this Mac: `github.pr` runs `gh pr view` and `gh pr diff` with `-R
owner/repo`, and one `gh api graphql` (owner, repo and number passed as
variables) for the repo's merge settings and who wrote each comment and
review (avatar, and whether it's a bot), all from the temp folder, never
inside a checkout, so no repo's git config or hooks run. If that GraphQL
read fails, the PR still shows, with no merge methods (so no Merge) and no
`bot` or `avatar` on its activity.

```ts
type PrView = {
  url, owner, repo: string; number: number; title, author: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  head, base: string; additions, deletions, changedFiles: number;
  body: string;            // markdown, as written
  createdAt: string; mergedAt?: string; closedAt?: string; mergedBy?: string;
  review: '' | 'approved' | 'changes' | 'required';
  mergeable: 'yes' | 'conflicts' | 'unknown';
  canMerge: boolean;       // gh's account has write access and it's open
  mergeMethods: ('rebase' | 'squash' | 'merge')[];   // what the repo allows
  checks: { name: string; state: 'passed' | 'failed' | 'running' | 'pending' | 'skipped'; url?: string; seconds?: number }[];  // failed first
  activity: { kind: 'comment' | 'review' | 'line'; author, body, at: string; review?: 'approved' | 'changes' | 'commented';
              bot?: boolean;     // written by a GitHub App or bot account
              avatar?: string;   // the author's avatars.githubusercontent.com picture
              id?: string;       // GitHub's node id, for an edit or a reaction
              url?: string;      // the entry's own address
              mine?: boolean;    // gh's account wrote it
              reactions?: { content: 'THUMBS_UP' | 'THUMBS_DOWN' | 'LAUGH' | 'HOORAY' | 'CONFUSED' | 'HEART' | 'ROCKET' | 'EYES'; count: number; mine: boolean }[];
              code?: PrCode;       // where on the code a 'line' entry is
              replies?: Activity[]; // said under a 'line' entry, oldest first (no code or replies of their own)
            }[];  // oldest first
  files: { path: string; from?: string; additions, deletions: number; hunks: Hunk[]; binary?: boolean }[];
  filesError?: string;     // the diff couldn't be read
  filesCut?: number;       // lines left out past 20,000
  filesLater?: boolean;    // asked for with files: false
  attach?: boolean;        // gh is 2.99.0 or later, so a comment can take pictures
  linesError?: string;     // some or all of the comments on code couldn't be read, or came too late
  linesCut?: number;       // threads on code left out, past the newest 100
};
type PrCode = {
  thread: string;          // GitHub's node id for the thread, for reply and resolve
  path: string; line?: number; startLine?: number;  // no line: about the whole file
  outdated?, resolved?: boolean;
  canReply, canResolve: boolean;   // canResolve: may resolve it, or open it again
  hunk?: Hunk;             // the lines it's about, or the 4 up to its one line
  more?: number;           // replies past the first 100
};
```

`bot` and `avatar` are joined onto each entry by its author's login, so
both are missing for a login the GraphQL read didn't see (its last and
first 100 comments and reviews). An app reading an older runner, with
neither, draws every entry as a person's, with a letter for the picture.
The app fetches an `avatar` only where it fetches a PR's own pictures
(`pr_pictures.rs`).

`url`, `mine` and `reactions` are joined by the entry's `id`. An app reading
an older runner has none of them, nor `attach`, and leaves out what needs
them (Copy link, Edit, reactions, pictures).

A comment on a line of code (GitHub's review threads) is one entry of kind
`line`, from a GraphQL read of its own (`runner/src/pr-line-comments.ts`), at
the time its first comment was published. Comments in a review nobody's
submitted are left out. An older app draws one as an ordinary comment, without
its code or replies.

`github.prAct` does one thing to the PR and answers `{}`:

| `action` | With | Does |
| --- | --- | --- |
| `merge` | `method` | Merges it |
| `close`, `reopen`, `ready` | | As named |
| `comment` | `body`, `images?` | Comments. `images` are paths `media.import` answered with; any other file is refused. `gh pr comment --attach` uploads them, under plain names. `body` may be empty with pictures |
| `approve`, `requestChanges` | `body` | Reviews it, without pictures |
| `reply` | `thread`, `body` | Replies on a line of code, without pictures. Answers `{ pending: true }` when gh's account has a review begun on GitHub, as GitHub puts the reply in that until it's submitted |
| `resolve` | `thread`, `on` | Resolves a comment on code, or opens it again with `on: false` |
| `edit` | `id`, `body` | Changes a comment, a review or a comment on code |
| `react` | `id`, `content`, `on` | Adds a reaction, or takes it off with `on: false` |

`github.prDraft` (`{ url, text?, replyTo?, threadId? }`) writes a comment for
the user to edit and answers `{ text, read: 'thread' | 'pr', note? }`. It
posts nothing. `text` is what's in the box, which steers it; `replyTo` is an
entry's or a reply's `id`, or the last comment by someone else without one; `threadId` is
the thread it may read as well as the PR. That's the thread's last messages
and replies, never its tools, and never a thread in a private folder (`note`
says so). It can take 90 seconds. `~/.threadbear/pr-reply.md`, when it's
there, says how the user writes (`runner/src/pr-draft.ts`).

A big PR's diff is the slowest read (two seconds for 600 KB), so the app
asks `github.pr` with `files: false` and `github.prFiles` together, and
shows the PR while its files are on their way. A runner older than that
ignores `files` and answers `github.prFiles` with `-32601`, and the app
keeps the files the first answer brought.

`github.prStates` gives the state and title of each PR link in a transcript, for its pill or mark,
one `gh pr list` per repo (its latest 300), kept a minute; `github.prAct`
forgets that repo's states so the icons catch up. `github.repoPrs` lists a
project's open (or all) pull requests across the GitHub repos resolved from
its folders (through `safe-git.ts`'s `untrustedGitRunSync`, never executing
repo hooks, and `gh pr list -R owner/repo` from the temp folder), cached 45
seconds per repo and cleared on `github.prAct`; clicking one opens the normal
PR tab. None of these is in a
thread key's reads (rpc-gate.ts): a thread can't merge or comment through
the app's connection. Another runner's thread still opens its PRs through
this Mac's gh.

Highlights lists a thread's PRs (its `pr` highlights that aren't pinned) under
Pull requests, above Links, which no longer lists them. While that shows, the
app asks `github.prStatus` for them: one `gh api graphql` call for up to 40 PRs,
each answer kept 30 seconds (`PrStatus`: `title`, `state`, `ci`, `review`,
`mergeable`, `unresolved`, `updatedAt`). Each open PR row has an auto-fix wand
(`prWatch.set`, `prWatch.list`, kept in `pr-watch.json`). While any PR is
watched, the runner checks GitHub for the ones due a look (a minute apart for
a PR's first quiet hour, 5 minutes up to a day, 15 up to a week, hourly
after; quiet is since it last changed on GitHub, its wand went on or a
message was sent for it) and sends the thread a message for new problems (conflict, failing CI, unresolved review threads, changes
requested, or new non-bot reviews/comments), asks whether to merge once
approved, and snoozes for a day while all watched PRs wait for review. The
message has the thread fix what's obvious and ask about the rest. An archived
thread is sent it too (which brings it back), told to archive itself after.

A PR a thread opens (a `gh pr create` tool call whose result is ok and prints
its link) is watched for that thread from then on, marked `auto`, while
`Settings.prAutoFix` is on (runner.json `prAutoFix`, on unless false). Once,
as it's opened: a wand turned off stays off, and a PR another thread watches
stays with it. An `auto` watch leaves out review threads, reviews and comments
whose author can't push to the repo (`authorAssociation` other than `OWNER`,
`MEMBER` or `COLLABORATOR`, and not a bot or you), and never snoozes its
thread. With the setting off, the next look drops the `auto` watches.

An `auto` watch is only kept in a repo whose owner is the login `gh` is signed
in as, or one `Settings.prAutoFixAlso` names, and never in one
`Settings.prAutoFixNever` names (an owner, `owner/repo`, or `*`; `owner/*`
is the owner). A PR opened where the login of the last look, or
`prAutoFixAlso`, says it may be is watched at once; anywhere else `gh` is
asked who it is first, and the PR is watched only if that makes the repo its
own (so not at all when `gh` can't say). Every look re-checks the watches
against the login and both lists before anything is sent, so a change to
either, or `gh auth switch`, takes effect at the next look. An `auto` watch
is also let go once its PR has been quiet for 30 days, or GitHub has left
it out three looks running with nothing known to have happened on it for
that long (a repo deleted). A wand turned on by hand is kept
in any repo, for as long as the PR is open, and clicking the wand of an
`auto` watch on makes it one. A thread's watched PRs are looked at together,
at the pace of its least quiet one. In a hand-edited `runner.json` an entry
of either list that isn't an owner or a repo is ignored, the rest kept.

## Connectors

Mike's agents get MCP services from his Connectors gateway on Bruce
(~/dev/me/connectors) and from claude.ai's connectors on each login.
Either can need signing in again. The runner watches the gateway so the
app can show what's signed in, and turns a sign-in error in a thread into
an ask (below).

**Where the gateway is.** runner.json's `connectors.url` (any URL on it;
the base is used), else the `connectors` MCP server's `url` in the main
login's `~/.claude.json` (only that field is read). `connectors.url: ""`
or `connectors.enabled: false` turns it off, as does
`THREADBEAR_CONNECTORS_URL=off` (tests); `THREADBEAR_CONNECTORS_URL`
set to a URL wins over both. Its calls carry the gateway's token, so the
URL must be `https:`, or plain `http:` only to this machine (`localhost`,
`127.0.0.0/8`, `[::1]`), with no name or password in it
(`runner/src/secure-url.ts`). One that isn't is not used, and doesn't
fall back on the next place: the gateway stays off, `connectors.status`
says why (`error` with state `off`) and so does the log. Every request to
it (`/health` too) refuses redirects, so a 307 can't pass the call on.

**Status.** The runner asks the gateway's open `GET <base>/health` every
3 minutes, and when the app passes `refresh` to `connectors.status`
(the panel opening, or its refresh button). One ask at a time, 5
seconds at most. The app never calls the gateway itself.

```ts
type ConnectorsStatus = {
  // off: no gateway set up. checking: no answer yet. unreachable: the
  // last ask failed, and error says how in a few words.
  state: "ok" | "unreachable" | "off" | "checking"
  url?: string          // the gateway's base, https://host:port
  checkedAt?: string    // when the last ask finished
  error?: string
  version?: string      // the gateway's, from /health
  release?: string
  services: ConnectorService[]   // empty unless ok
}

type ConnectorService = {
  id: string            // "notion"
  title: string         // "Notion"; from the id when the gateway sends none
  // unknown: a state word the runner doesn't know (message says more).
  state: "connected" | "signed_out" | "connecting" | "error" | "disabled" | "unknown"
  message?: string
  connectUrl?: string   // where Mike signs it in; set on anything not connected or disabled
}
```

`/health` is read leniently: `upstreams` may be a map of id to state
word (the first gateway: `ready`, `needs_sign_in`, `idle`, `connecting`,
`error`, `disabled`) or a list of `{ id, title?, state, message?,
connectUrl? }`, and unknown fields are ignored. A service with no
`connectUrl` of its own gets `<base>/admin/connect/<id>`. A relative one
is made absolute against the base; anything but http(s) is dropped.

The app's Settings > Connectors lists the services with their state and a
Connect button (Reconnect for one in `error`) that opens `connectUrl` in
the browser. Its icon in the activity bar gets the accent dot while a
service is `signed_out` (only Mike can fix that), and a grey dot while the
gateway is unreachable or a service is connecting or in error (those
usually sort themselves out).

**Sign-in errors in a thread.** A sign-in problem comes from where a tool
result came from and whether the call failed, never from what the result
says: what a connector reads (an email, a Notion page) is anyone's words,
and an email saying "Gmail needs signing in again" made an ask until 5
Nov. So (`connectors.ts`, `signInSignal`):

- claude.ai's: a failed call to one of that server's own tools
  (`mcp__claude_ai_Gmail__*`) whose result starts with the CLI's auth
  error, `MCP server "claude.ai Gmail" needs you to sign in again`
  (optionally after `Error:`). The service is the name without
  `claude.ai`; the page is `https://claude.ai/settings/connectors`,
  signed in as the thread's login. A result that worked never counts.
- the gateway's: a call to a signed-out service's stub tool
  `mcp__connectors__<prefix>__sign_in`, or a failed call to any of a
  service's tools (`mcp__connectors__<prefix>__*`, not the gateway's own
  `connectors__*`). That only names candidates: the prefix, and the id in
  any `/admin/connect/<id>` link in the result (a prefix can differ from
  its id, `cf` for `cloudflare`). The runner then asks the gateway's
  `/health` afresh, and only a candidate it lists as `signed_out` is a
  problem, with `/health`'s title for it and its connect page. No gateway
  set up, or no answer from `/health`: no problem, and the agent's own
  reply is all Mike sees.

When the thread's agent calls `end_turn` and the turn so far has a
sign-in problem that no ask covers (an ask covers it when one of its
links is the page, or its action or why names the service), `end_turn`
is refused once that turn, with an error result that starts `Not ended
yet: this turn ran into`, names each service and its page, and asks for
an ask with that page as a link if the work needs it. Called again, it's
taken as it is. Nothing new reaches the app: the ask is an ordinary one.

### Shared MCP connections

Desktop-only `connectors.shared` returns `state` (available, starting, running,
remote, unavailable, error), optional `origin`, `managed` or `error`, `offered`, `services`
(id, title, enabled, state, message?, tools?, setup?) and `matches` (id, service,
provider, action, evidence, applied). Older runners return method-not-found.
`connectors.status` still covers a separate gateway. `connectors.configure`
returns fresh status for `action` dismiss, enable/disable/open with a service
`id`, apply/undo with a match `id`, or reload. Owner-only reload applies the
on-disk settings without restarting the runner. It takes no path or credentials,
waits up to 30 s for local calls to finish, and refuses if any are still
running then or remote connector sessions are active. Long polls (Gmail's
`wait_for_mail` with a `historyId`) don't hold it up: it ends them early, each
answering as if its wait ran out. Open starts sign-in on the host.
Changes affect new sessions.

`setup: "agent"` marks a built-in service that only works through an app the
user makes for themselves (Slack) and has no keys for it yet. Enable refuses
it. `connectors.configure` `action: "setup"` with its `id` starts a thread
that walks the user through making the app, and returns status plus
`threadId` and `thread` (a thread summary) for the app to open. The thread
saves the app's keys with `connectors.saveClient` (`id`, `clientIdFile` or
`clientId`, `secretFile`): the files are `ask_secret` answers that thread
asked for, the only files it reads (by name in the answers folder), and are
deleted once saved. A client ID must look like the service's own (Slack's
digits, a dot, digits), so a secret can't pass as one. It writes
`secrets/clients/<id>.json`, adds the service and returns `id`, `state` and
`opened`. Auto and Full threads may call it, only the thread `setup` last
started for that service (kept in `choices.json` as `setups`, until its
save succeeds), and only while nobody has signed in to that service; their user then clicks Connect, as a thread
never opens the sign-in (that hands the browser a connector admin session).
The app, or `tb` outside a thread, may also pass `clientSecret`, opens the
sign-in, and may replace a signed-in service's app, which signs it out.
Only a catalog entry for the service's own server (Slack's
`https://mcp.slack.com/mcp`) takes keys. `connectors.serviceStatus` (`id`) returns that
service's `id`, `state` and `message?`, for any thread. A client that doesn't
know `setup` shows the row with Add, which then says to set it up first. Local held calls use thread approval cards.

Only the connector agent that uploaded a file through `POST /uploads` can
attach it in Gmail. The host passes the authenticated agent ID to the built-in
Google helper on each call. A missing or different owner gives the same
response as an expired upload. A thread can reuse its own file until expiry.

On a Tailscale host the gateway checks that the client end of the loopback
connection belongs to Tailscale Serve before accepting its login on
`/admin`, `/admin/*` and `/oauth/*`. An unknown peer gets a 403.
The public host, login allowlist and form checks still apply. The local
mode sign-in code and cookie work as before.

On hosts with provider limits,
each session gets only services allowed for its provider and its runner.
Clients with `sendProvider` set include the provider ID in the signed `tb1`
claim. Omit it for older hosts. Missing or unlisted providers get no services
on a restricted host. See [setup](../shared-connectors.md).

A managed host keeps Add and Remove in its existing profile. Show each
service once when its ID and host origin match the gateway monitor.
A remote `connectors.shared` response lists enabled services for the enrolled
runner. An older host may return only its origin. Remote `open` opens that
service's sign-in page on the configured host. Add and Remove stay on the host.

The private HTTPS host accepts signed POSTs at `/runner/connectors` for
`status`. These use a separate signature over the whole request including
its origin and expiry. MCP grants cannot sign them. The host checks
enrollment on each request and lists only the services that runner may use.
Older runners also send `pending` and `decide`, from when the host held
calls for approval; the host answers those 401, which they read as nothing
waiting.

**The host's own tools.** Beside each service's tools (`<prefix>__<tool>`) a
session's MCP grant lists the host's: `connectors__status` and, for a
session with at least one service, `connectors__search` and
`connectors__open` (`connectors_search` and so on for a client on the `_`
naming). They come with the grant, so a thread on
another runner has them with nothing more to send
(`connector-engine/src/gateway.ts`, `search.ts`). A session that listed
tools before approvals were removed may still call
`connectors__await_approval`: it answers an error saying approvals were
removed and nothing waiting ran.

- `connectors__search` takes `query`, and optionally `keywords` (strings),
  `since` and `until` (`YYYY-MM-DD`, the host's time zone), `sources`
  (service prefixes) and `limit` (per service, 4 unless given, 10 at most).
  Unknown arguments are ignored. It answers in plain text: a `Keywords:`
  line, a `## <service>` heading per service with one `- title · who · when
  [<ref>]` line and an indented snippet per result, then `Nothing found in:`
  and `Couldn't search:` lines, then one line naming the open tool and the
  time zone, and one saying to search again with other words if the thing
  isn't there.
- `connectors__open` takes a `ref` and optionally `find`, `offset` and
  `maxChars` (6000 unless given, 20000 at most). It answers with a header
  line (title, length, the range shown and the offset to go on from), an
  empty line, then the text.
- A ref is `<prefix>:<id>`: a mail thread id, a calendar event id, a Notion
  page id, Slack's `<channel>/<ts>`, a chat's `<chatId>@<sentAt>` (split on
  the last `@`, as a chat id can hold one), or the id a `context_search`
  service gave.
- Each call either tool makes gets the policy decision and the call log row
  a direct call would. One the policy denies is skipped, and a service the
  session can't use is never called.
  The whole search or open counts as one call against the per-agent limit.

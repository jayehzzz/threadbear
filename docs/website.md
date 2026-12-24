# The website

Threadbear in a browser, so a thread has a link you can paste anywhere:
`https://<your-deployment>.convex.site/t/<threadId>`, or your custom
HTTP Actions domain followed by `/t/<threadId>`.
Built 28 Oct 2026 (thread 66935d23).

## What it is

- `web/`: a small Vite + React app, looking like the Mac app (refreshed
  3 Nov 2026, thread c1d311fd, from design B in
  `docs/web-refresh-design/`). Signed in, it's the Mac's window: a sidebar
  (`web/src/sidebar.tsx`) you can drag wider or narrower, with Starred,
  Inbox, Running, Hibernating and Archived under headings that fold and
  show their number. Which thread goes where is `web/src/sections.ts`, the
  same rules as the Mac's ThreadSections and the phone's InboxSections, so
  change them together. Hibernating and Archived start folded and are
  loaded only while open or while searching or filtering (`phone:counts`
  has their numbers until then). The Inbox heading sorts (needs you first,
  newest, oldest); the search looks through every section's titles, last
  replies and places, with `phone:search` for archived threads past the
  newest 100; the filter beside it picks needs you, unread, shared, or one
  project or folder; and the arrow keys walk the rows. Folds, the sort and
  the width are kept in this browser's localStorage. Down the left edge
  is a rail, as on the Mac (`web/src/rail.tsx`): Threads, Scheduled and
  Projects, a tile per runner with a dot for online, then Usage and a gear
  (appearance, sign out). Each opens a list in the sidebar and a page beside
  it (`web/src/pages.tsx`, at `/scheduled`, `/projects`, `/runners`, `/usage`,
  each with `/<id>`, a project's with `/<runnerId>/<id>` as its id is only
  its runner's own), which subscribe only while they're showing. A schedule
  has Pause and Run now (`phone:schedule`); anything else, and any change to a
  project other than adding and ticking its tasks, is on the Mac or through an agent. A project's page lists all its
  threads, live then archived, newest first, from `phone:projectThreads`
  for that runner's project (Show
  more for older ones), and above them its tasks and open questions
  (`phone:projectTasks`), grouped as the Mac's page
  has them by `web/src/project-tasks.ts`; a task's circle ticks it off or
  opens it again (`phone:setTaskState`), at once, rolled back with a short
  note if it's refused or the task changed meanwhile. A New task field at
  the top adds one (`phone:createTask`, titles up to 80 characters): it
  clears at once and a row with no number stands in until the live list has
  it, or goes with a short note and the title back in the field if it's
  refused. On a backend older than API 126 there's no field, and the section
  shows only when the project has tasks. A runner's page has its CPU, memory and disk, reported
  only while that view is open (docs/protocol/moves.md, Sync, "Runner figures"), and
  its tile an orange dot while it's low on memory or disk. The sidebar and rail
  read `phone:wakes`, not the schedules. On a phone the rail is a tab bar, with Runners and Usage under
  More. The pencil beside the search starts a thread (`/new`, `phone:create`)
  on the runner's default folder, with a model and effort picker (since 26
  Nov; `web/src/new-thread-choices.ts`, a port of the iPhone's
  `NewThreadChoices`) listing the models its runner has logins for. And a
  thread whose finished turns fold to "Worked for 4m 12s" and the reply
  (`web/src/turns.ts`, a port of the iPhone's `Turns.fold`), another
  thread's message folded to one line until it's clicked
  (`web/src/folded-message.ts`, a port of the Mac's `UserMessage::gist`), a
  schedule's message a blue "Scheduled message" pill that opens into a
  note's box holding the message (`scheduleView` in `web/src/note-card.ts`), with the
  pending approval, the end_turn card of asks or the done card's
  follow-ups joined to the composer. Return sends; Shift-Return is a new
  line. The header's Share button and ... menu (Copy link, Star,
  Hibernate or Wake, Archive or Bring back) do the rest. Opening a thread
  marks it seen.
- It's a client of the phone's API (`convex/phone.ts`, docs/convex-backend.md
  section 6) and nothing else, so it sees exactly what the phone sees: the
  text messages and one line per tool call, with no tool output, and only
  the images an agent showed Mike or a shared thread's. Thread actions
  go through a `commands` row the runner applies.
- Hosted by `@convex-dev/static-hosting` on the same Convex deployment.
  Since 3 Nov the app owns HTTP routing (`convex/http.ts`) rather than
  mounting the component's routes at `/`: `registerStaticRoutes` serves
  the site, and one route of our own, `/s/`, serves a shared thread's
  page (below). Unknown paths fall back to `index.html`, so `/t/<id>`
  works cold.
- When a runner opts in to the Tasks experiment (API 141), the signed-in
  rail adds **Tasks** at `/tasks`. It lists that runner's work as the Mac's
  Tasks page does (`web/src/task-view.ts`, a port of
  `desktop/core/src/task_view.rs`): newest added first, done and dropped
  hidden, subtasks folded under their parent with a count. Three menus
  beside the add box sort it, group it and pick what shows, kept in the
  browser's storage. Filter by project or tag, save a task
  to Backlog with optional projects and tags, or select a row for its
  history and comments. These go directly to Convex even if the runner
  is asleep. Saving or commenting leaves threads alone.
- The open tasks of the saved views ticked for the Inbox on the Mac show over
  its threads (`web/src/inbox-tasks.ts` has the rules, `inbox-tasks-view.tsx`
  the rows): a circle ticks one off, a click opens it at `/tasks/<id>`, and they
  count in the Inbox's number and the rail's. None show while searching or
  filtering. `npm run web:dev`, then `/inbox-fixture.html`, shows the site on
  sample threads and tasks with no backend.
- With the Mac's saved views synced (`userPrefs.taskViews`), the filter
  menu lists All tasks, the views, **＋ New view**, then the projects. A
  picked view gets the Mac's compact top (`web/src/view-top.tsx`): its
  name as the title (click to rename; Return saves, Escape cancels), a ⋯
  menu (Rename, Duplicate, Delete), its counts and the Mac's named Sort,
  Group and Show tools, then its conditions as chips, edited as on the Mac
  (docs/protocol/task-workspace.md, "Saved views (desktop)", editing by hand): the op ▾ for the
  field's ops (is, is not, contains, is empty..., and for Due date is on,
  is before, is after, is between..., with a month calendar for the day),
  the values for a menu
  to tick several (with Or…, And… on an "or" line, for another condition
  beside it as a group), × to take one away, ＋ for a field (a dashed chip
  saved once a value is ticked) or a Group, the first and ▾ / or ▾ between
  chips to switch the line, **Edit** to say what to change, and **Undo**
  (one level) for the last change. Status's menu has its three groups,
  each ticked whole or in part, and Needs you is a chip of its own, Yes or
  No. Dashed chips and unfinished groups
  live only on the page. Every change goes
  up at once as the whole list through `phone:setUserPrefs`, rolled back
  with a note if it's refused; a list from the Mac replaces what's shown
  and clears Undo. The moves are `web/src/task-view-edit.ts` (tested):
  they work on the list as it came, so a view, clause or field the
  website can't read is saved back exactly as it was. Edit and New view
  open the Mac's dialog (`web/src/view-dialog.tsx`); the sentence goes to
  the runner Tasks shows as a `parseView` command (`web/src/view-parse.ts`,
  `phone:parseView`, answered on `phone:command`'s `result`), offered only
  when that runner's row says `parseView` and it's online, and waited on
  for at most a minute. Without it, chips, rename, delete, Undo and Pick
  filters by hand still work. Reordering views stays on the Mac, and the
  website writes no list while the Mac hasn't synced one.
  An open task's **Ask librarian** opens the Mac's small box under its bar
  (`web/src/task-librarian-view.tsx`; its moves are `task-librarian.ts`,
  tested with the Mac's cases). It asks that same runner with an `askTask`
  command (`web/src/task-librarian-ask.ts`; docs/protocol/task-workspace.md,
  "Asking from the phone and the website").
- `web/prs-fixture.html` shows pull request pills on sample PRs with no
  backend: `?dark=1`, and `?shared=1` as a shared page draws them.
- `web/tasks-fixture.html` shows the Tasks page on sample tasks with no
  backend (`npm run web:dev`, then `/tasks-fixture.html`): `?dark=1`,
  `?views=1` for saved views with a pretend save and a pretend Mac that
  reads a few sentences (the dialog's examples, and "not in the backlog by
  friday" for the amber line), `?reading=offline` or `old` for one that
  can't, `?savefail=1` for a refused save, and `?asking=offline` or `old`
  for a Mac the librarian's box can't ask. What it would have saved is in
  `window.__viewsSaved`. Pictures come from it in headless Chrome
  (`taskpolicy -c utility`), driven through the DOM, never the real pointer.
- The Mac app's thread `...` menu has **Open on the web**. It takes the site
  from `runner.status`'s `sync.site` (configured in runner.json), falling
  back to `sync.url` (`.convex.cloud` → `.convex.site`), so
  it only shows while sync is on.

## Hosted HTML artifacts

Opening a local HTML preview in the desktop app uploads it automatically
through the owner runner. Publishing via the deployment's signed-in
Convex CLI also works. Run these from the repo root with the deployment
selected in `.env.local`:

```sh
node scripts/artifact.mjs publish trip.html "Trip plan"
node scripts/artifact.mjs update <slug> trip.html "Trip plan"
node scripts/artifact.mjs unpublish <slug>
```

Publish prints a standalone link anyone can open. It sends the HTML file
and title to Convex through the signed-in Convex CLI. Opening or editing the
local file leaves the published version alone. Update keeps the link, and
unpublish takes it down. The slug is the last part of the published URL.

When you paste a public Live page link into chat, Threadbear offers the
page title, a short description and a 1200 × 630 image. Give the page a
`<title>` and a `<meta name="description">` to choose the wording. Open Graph
tags take priority. Otherwise Threadbear looks for the first heading and a
paragraph in the uploaded HTML. It never runs the page or reads its tables
to make the card. Updates replace the card and making a page private takes
it down. Chat apps may keep copies they already fetched.

Hosted artifacts take one UTF-8 HTML file up to 10 MB, stored in Convex file
storage (`_storage`). Inline uploads up to 512 KiB live in `artifactBodies`.
The gate and status poll read only the page metadata. A private page reads
its HTML after the browser has presented a valid ticket. The first deploy
moves existing inline copies automatically. Page requests return 503 with
a retry time during that step.

Opening a local HTML preview in the desktop app uploads
it automatically as **Private** (viewable only when signed in to Threadbear in
that browser via a one-use HttpOnly ticket cookie) and shows **Open on web**,
a visibility menu (**Private** / **Anyone with link**), and **Copy link**.
Inline styles, embedded media and inline scripts run in an opaque iframe inside a
trusted viewer. The parent's `frame-src 'none'` also blocks the child's
self-navigation; networking, forms, popups and top-level navigation are blocked.
No browser enforces CSP `webrtc 'block'` yet, so the frame's first script (the
frame guard in `convex/artifactPage.ts`, Daybreak 229) takes WebRTC away before
the page runs and removes any nested frame the moment it appears (a nested
`srcdoc` frame would get WebRTC back), on the light DOM and in every shadow
root; declarative shadow roots, which it couldn't watch, are switched off by
renaming `shadowrootmode`. Workers never had `RTCPeerConnection`. The viewer
and gate send `Cross-Origin-Opener-Policy: same-origin`, so a page opened from
another site has no opener to post to.
`runner/test/unit/artifact-sandbox-browser.test.ts` tries all of it in
Chromium, WebKit and Firefox when playwright-core is around.
The page cannot download directly. The iframe sandbox omits
`allow-downloads`, while the response CSP keeps it for the outer viewer's
**Save** button. The frame sends a blob and a suggested name for each local
export. The viewer checks the size, file type and name before showing it in
the bottom tray. Each file needs a separate click. These checks don't verify
the contents. See `findDownloadName` in `convex/artifactPage.ts` for supported
formats. The tray holds eight files up to 32 MiB each and 64 MiB in total.

An external link appears in the viewer for a separate **Open link** click, so an
app interaction cannot send the browser elsewhere by itself. A `#section` in
the link scrolls the page there, and in-page `#links` move the address bar's
hash with them: the frame's `<base href="about:srcdoc">` (CSP `base-uri
about:`) makes them native jumps within the frame, and the viewer follows each
hash with `replaceState`, adding no history of its own. The public
route is `GET /a/<slug>`; it returns 404 for an unknown or removed link, a
private gate for private links, and its responses are never cached. On a
private link, visitors can click **Request access** (`POST /a/<slug>/access-request`,
rate-limited per IP and per page; API 129) with an optional name, then wait
while the page polls `GET /a/<slug>/access-status` and reloads automatically
once the owner flips it to **Anyone with link** from Mac, phone, or web (phones
get a push when away, throttled per page, using an opaque push id so the page slug never leaves the deployment). Only the
owner runner, deployment admins, and signed-in owner phones/browsers answering
an access request can change visibility; only the owner runner and deployment
admins can upload or remove artifacts.

For each page, one source can request 120 page loads or preview cards
a minute and make another 120 status polls. A tab waiting for approval
polls 20 times a minute. Visitors without a trusted address share larger
allowances of 1,200 per page per minute for each. When a limit is reached,
the server returns 429 with `Retry-After` before reading the
page contents. Sign-ins and table operations have separate limits.

A page can declare tables of its own (API 121; the guide's "Pages with
data"), parsed from its `<script id="threadbear-tables">` block by the runner
(`runner/src/artifact-tables.ts`, shared with Convex) and kept in the
`artifactData` component (`convex/components/artifactData/`), apart from
Threadbear's tables. Only then does the viewer give the page
`window.threadbear.data` and open `connect-src` to that one page's
`POST /a/<slug>/data`; the page's own frame still has no network and asks the
viewer by `postMessage`. That route answers CORS for any origin (the viewer is
itself a sandboxed, opaque origin) and never reads cookies: a visitor gets
only what each table's `access` allows on an **Anyone with link** page, and the
owner, after the same sign-in gate (`?owner=1` on a public page), gets a
two-hour bearer token that opens that one page's data (`artifactDataTokens`).
Removing the web copy deletes its rows and tokens. Each load's sign-in
(`POST /a/auth`) is counted before it writes anything, per phone or browser
sign-in, per sign-in and page, per source, per page and deployment-wide
(`VIEW_LIMITS` in `convex/artifacts.ts`, Daybreak 247; past one, a 429 and
"Too many sign-ins"), and a sign-in keeps at most 8 live tickets and, of
owner tokens, 8 for one page and 32 in all, the oldest going so the newest
load always gets one that works. Revoking a sign-in, or its running out,
deletes its tickets and owner tokens a batch at a time
(`artifacts:dropSignInViews`). Writes from anyone without
the owner's token are limited per source (the `X-Forwarded-For`
address, hashed with the slug and keyed with `RUNNER_KEY`): a share of each
table's rows (kept on the row as `source`, never returned) and a rate; and
per page and deployment-wide (`VISITOR_WRITE_LIMITS` in `convex/artifacts.ts`,
Daybreak 233). Only writes that go through count. The rates are counted in
the component's `writeLimits` table, pruned hourly. Convex's cloud edge sets
`X-Forwarded-For` to the caller's address itself, so a visitor can't make up
sources; an IPv6 caller counts by its /56, and a source also has a limit
across all pages. Self-hosted deployments count all visitors as one source
by default. Set `ARTIFACT_TRUST_PROXY=1` only if every request passes
through a proxy that replaces `X-Forwarded-For` with the caller's address.
A missing address always counts against the shared limit. This also
applies to signed-in page loads and access requests. Visitors sharing
an address share one pending request per private page.

## Sharing

A thread can be shared by link (docs/protocol/runners.md, "Sharing"): from the
share button beside the Mac app's ... menu, Share… in a thread's menu in the
iPhone and Android apps, or from the website, where
Mike's own thread page and the shared page (when he's signed in) have a
Share button: Share with a link, Copy, Stop sharing, and on his thread
page New link. Those queue a `share` command (`phone:share`) the runner
applies, as the Mac's button does. The phones (since 22 Nov:
`ios/Threadbear/ShareThreadSheet.swift`, Android's `ShareThreadSheet.kt`)
add the system share sheet to Copy, and build the link from `phone:me`'s
`site`. Built 28-29 Oct 2026 (thread ec75fe8b,
backend APIs 7 and 8).

The link is `<site>/s/<slug>`, a page with no sign-in (`web/src/share.tsx`),
read-only and live, served by `share:view` (`convex/share.ts`), the only
function that takes no phone token. It gives the title, when the thread
started, the model, the messages (with origin, summary and turn, so the
page folds each turn as the apps do), the tool lines and the thread's
pictures, and nothing else; or `gone` for a link that isn't shared.

Both private threads (`/t/<id>`, `web/src/App.tsx`) and public shared links
(`/s/<slug>`, `web/src/share.tsx`) draw through the same Desktop-matched
transcript component (`web/src/transcript-rows.tsx`), using the Mac app's Allo
font, `#1e1e1e` / `#ffffff` surfaces, right-aligned accent-tinted 18 px user
bubbles, folded hammer work lines (including tool-only turns), left-aligned
schedule and other-thread cards, and slim 38 px header bar. Public shared pages
add the model and date in the header, a light/dark toggle, Copy link top right,
and a quiet "Made with Threadbear" footer at the end.

**Link previews.** Slack, X and Messages read a page's meta tags without
running its script, so `/s/<slug>` is served by `convex/http.ts`: the
site's `index.html` with the thread's title, the start of its last reply
(`share:preview`, Markdown flattened to sentences) and its first shared
picture as Open Graph and Twitter card tags, `no-store` so a link that
stops being shared stops unfurling. Mike's Share panel shows the same
preview. With Mike's token it also answers while the
thread isn't shared, with `manage`, so his page keeps its controls.

Pictures are in file storage (`shareImages`), uploaded by the runner only
while the thread is shared and dropped when it stops, and served to
anyone with the link through `/share/image/<slug>/<id>` (`convex/http.ts`),
which checks at every request that the thread is still shared under that
link, so a saved picture URL stops with the share, and only real
pictures from the thread's media folder (attachments, tool pictures, and
what the agent copies into `THREADBEAR_MEDIA_DIR`), never its working
folder or a temp folder (docs/protocol/runners.md, "Sharing"). A picture written in
a message's Markdown (`src`) takes the place of that Markdown image; the
rest go after the row they came with. Mike's own thread page shows them
too (`phone:messages` returns them), with what he pasted into his own messages
(`src` `picture:N`, `web/src/picture-chips.ts`), which goes up for every thread as
it's sent, never for a shared page. A Markdown picture that wasn't
uploaded shows as its alt text, not a broken image.

Sharing with specific people (an emailed code, through Resend) was built
on 28 Oct and taken out on 29 Oct: Mike wanted a public link and nothing
else for now, and it needed a Resend key Threadbear doesn't have.

## Design reviews

A thread's design reviews open as the comparison board, over the whole
window (since 27 Nov 2026, thread 5e71442b): from the header's Reviews
button while the thread has pending ones, a `review:<id>` link in a reply,
or an ask's review link. It's a port of the iPhone's board
(`ios/Threadbear/ReviewBoard.swift`), which ports the Mac's: the logic
(layout, tour, camera, ink, the draft and its marks) is
`web/src/review-model.ts` with its tests, the drawing
`web/src/review-board.tsx`, and the calls `web/src/review-backend.ts`:
`phone:designReviews` and `phone:respondReview` as commands followed with
`phone:command`, the stills and media through `phone:reviewImages`, and each
mark's cut-out cropped in a canvas and uploaded with `phone:imageUploadUrl`
(fresh every attempt, discarded with `phone:discardImage` if the send
fails). The browser token works for all of these, as for the rest of
`phone:*`. The board follows the site's light or dark theme, with the Mac's
colours for each, and the notes' handwriting is Caveat, served from
`web/public/fonts/` with its licence (no font CDN).

Cut-outs read the stills from file storage on `.convex.cloud`, which
answers with CORS for the site, so the canvas stays readable. The upload
goes to `/phone/upload` on `.convex.site`, the site's own origin, so it
only works on the hosted site, not from Vite on localhost (no CORS there):
from localhost a send with marks fails and keeps the answer.

To check the board without a runner, `web/review-fixture.html` (dev only;
the build takes `index.html` alone) draws it with sample data and a
pretend backend: `npm run web:dev`, then `/review-fixture.html`
(`?fail=1`, `?answered=1`, `?id=` for the list; what it would have sent is
in `window.__reviewSent`).

## Signing in

The browser holds a browser token (`convex/tokens.ts`) in localStorage. The
Mac app gets one for it through the runner (docs/protocol/moves.md "Devices"):
Settings › Phone & browser › "Open signed in" (or clicking "Sign in with Threadbear" on a private HTML page or the sign-in screen, which deep-links `threadbear://sign-in` into a dedicated approval modal on your Mac) opens the site in the default
browser with a one-use sign-in code in the link's `#fragment`, which the
page trades for the token (`tokens:claim`) and wipes from the address bar,
and the same tab lists the signed-in browsers with Revoke. Since 28 Oct
that's the usual way. The code works once, for ten minutes; the link
never holds the token (since 16 Nov: a token in a link stayed good for 90
days wherever the link was seen), and the page doesn't keep one from an
old link's `#token=`. A browser that's already signed in asks before it
trades a link's code ("Sign this browser in again?", `web/src/replace-sign-in.tsx`),
as a thread's words can link to this site with a `#code=` of their own;
until you say yes nothing is claimed, and a swap that fails keeps the
sign-in it had.

Every link the site draws from a thread (a reply's Markdown, an ask's
links, a draft's addresses, a picture shown as a link) goes through one
rule, `web/src/link-policy.ts`: a web page (http or https with a host)
opens; any other kind (`mailto:`, `slack:`, `intent:`) asks first, naming
the whole address (`web/src/link-confirm.tsx`), and has no `href` for a
middle click to take past the question; and `javascript:`, `data:`,
`file:` and the like, or an address over 2,048 characters, are just
words. The backend also keeps only web links on a thread's asks and links
(API 82).
Every page the backend serves, the shared ones (`/s/`) too, says no
other site may frame it (`X-Frame-Options: DENY`, `frame-ancestors
'none'`; `NO_FRAMES` in `convex/http.ts`), so that question can't be
clicked through from a page laid over a hidden frame.

From a terminal, by someone logged in to the Convex team:

    npm run web:sign-in                  # the default browser, prod, 90 days
    npm run web:sign-in -- --qr          # a QR code for another device
    npm run web:sign-in -- --dev         # the dev deployment's site
    npm run web:sign-in -- --local       # Vite on localhost:5181, dev data

`web/scripts/sign-in.swift` puts a one-use sign-in code
(`tokens:issueCode` with `kind: "browser"`) in the link's `#fragment`,
which browsers never send to a server; the page trades it for the token
and wipes it from the address bar. Neither is ever printed. Revoke a browser from Settings ›
Phone & browser, or with `npx convex run tokens:revoke '{"name":"web-mac"}'
--prod`; it then shows the sign-in page. The page is `noindex` and sends no referrer.

## Working on it

    VITE_CONVEX_URL=https://earnest-puffin-640.ap-southeast-2.convex.cloud npm run web:dev
    npm run web:sign-in -- --local

The dev deployment has no threads unless a dev runner mirrors to it, so for
a real look use prod data with a throwaway token (`--name web-test --days 1`,
revoke after).

**Deploying:** `npm run web:deploy` runs `convex deploy` (prod) and then
uploads `web/dist`. It asks before pushing to prod; from an agent, answer
through a pseudo-terminal (`(sleep 40; printf 'y\r') | script -q /dev/null
npm run web:deploy`). For a site-only change,
`npx static-hosting upload --build --build-command 'npm run web:build' --dist web/dist --prod`.
A plain `npm run web:build` refuses to run without `VITE_CONVEX_URL`, which
the static-hosting CLI sets: a build without it can't reach Convex.
In a thread's worktree there's no `.env.local` (it isn't in git), and the
upload says it "Could not reach component staticHosting": copy the main
checkout's in for the upload and delete it after.

## Custom domain

Add your domain in the production deployment's **Settings > Custom Domains**
with **HTTP Actions** as the request destination. Set the CNAME and verification
TXT records shown there, then wait for verification and test HTTPS before
changing any links. Override `CONVEX_SITE_URL` on that page and set `sync.site`
in each runner's runner.json to `https://<your-domain>`. Runners read that
configuration at startup. `npm run web:sign-in` uses `sync.site` too.
Push registration still uses the deployment's original `.convex.site`
address, which Threadbear gets from `CONVEX_CLOUD_URL` on Convex Cloud.

The iPhone and Android apps get the website address from `phone:me.site`,
which reads `CONVEX_SITE_URL`. Their Convex API address, and each runner's
`sync.url`, stay on the `.convex.cloud` endpoint: a custom HTTP Actions domain
does not serve the sync API. Keep both original domains enabled so existing
links, paired devices and browser sessions continue working.

Browser sign-in uses one-use pairing codes, with no external OAuth callback.
A new origin has its own browser storage, so open it signed in from the Mac
or with `npm run web:sign-in`. The automatic backend deploy rebuilds the
website when `sync.site` changes, adding that address to its image policy
through `VITE_CONVEX_SITE_URL`. For a manual website build, set that variable
to the custom address so shared pictures also work through the original host.
When `sync.site` is unset, the automatic deploy also honors a validated
`VITE_CONVEX_SITE_URL` from its environment. Both settings require HTTPS
(or loopback HTTP), with no userinfo, query, fragment or embedded whitespace.
Commas and semicolons are refused so an address cannot change the image policy.

## Not done

- Signing in from a browser without the Mac to hand (e.g. approve a new
  browser from the iPhone app). A QR code for another device's browser is
  still `npm run web:sign-in -- --qr`.
- Sharing from an agent's tools (the iPhone and Android apps have it,
  from a thread's menu).

Stored pictures are checked before browser decoding, including files uploaded by older runners. Compressed files stay below 10 MiB; canvases stay below 16 megapixels and 8,192 pixels per side. Animations allow at most 120 frames, 64 megapixels across composed frames and 64 megapixels per second. Four picture downloads run at once, with an aggregate 64 megapixel budget for decoded media near the viewport; offscreen pictures release their object URLs. Pictures outside these limits remain links to open deliberately. Remote comparison-board results are validated before storage and layout: 100 review summaries, 12 options, 48 shots and 96 agent marks total, bounded strings and finite coordinates.

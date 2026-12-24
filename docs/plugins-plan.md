# Plugins: the plan that replaces patches

Status, 23 Dec 2026 (thread eef61e14): stages 1 and 2 are built and on for Mike
as an experiment, and stage 3 is under way ("Built in stages"). Mike has
decided that patches go and plugins replace them. The rest is a proposal, from
a council of Codex, Grok and Gemini, a look at Mike's own patches, and a read of
Ghostex's public extension catalogue. Plugins get a page of their own on the left
bar (Mike's pick, 22 Dec), which can be hidden like any other button there.

## What a plugin is for

A plugin can add things you see (buttons, side panels, badges), things that
happen (a check after a turn) and things agents use
(skills, MCP servers). One plugin can hold any mix.

Rules everything below follows:

1. **Opening a repo never runs its code.** A repo can suggest plugins. You
   install them, on a screen that says what they do.
2. **You approve what a plugin can reach, not every version of it.** Threadbear
   enforces the list, and asks again when it grows. A plugin that can't be held to
   a list says so, and is treated differently.
3. **A plugin needn't be published.** A folder on your computer or in a repo is
   as good as one from the directory.
4. **The directory never vouches for anything.**
5. **A plugin written today still works in two years**, and one written for a
   newer Threadbear says plainly what an older one can't do.

## The package

The Agent Plugins folder Threadbear already loads (`runner/src/agent-plugins.ts`),
with one section of ours in the place the specification keeps for clients:

```text
walkies-stats/
├── plugin.json
├── skills/                      optional, as now
├── mcp.json                     optional, as now
└── app.mikecann.threadbear/     our files (the spec names the folder after the namespace)
    ├── ui.json                  what it adds: data, read without running anything
    └── stats.js                 the script behind a live panel, if it has one
```

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "walkies-stats",
  "version": "1.2.0",
  "extensions": {
    "app.mikecann.threadbear": {
      "api": 1,
      "ui": "app.mikecann.threadbear/ui.json"
    }
  }
}
```

It stays on the 1.0.0 schema, as copies of Threadbear already out there refuse
any other. The namespace is a domain Mike owns, as the specification asks.

A plugin holding only our section must need approval. Today a plugin with no
skills or servers gets no digest and turns on as it's added
(`agent-plugins.ts`, "What trusting it binds"), harmless only because the
section is ignored.

## What it can add (API 1)

`ui.json` is a list of contributions. Each has an `id` that never changes, as
your settings and other plugins may refer to it.

| Kind | What it is | Runs code? |
| --- | --- | --- |
| `button` | A chip above the message box: a `url`, a `prompt`, or a `run` command | Only when pressed, and only `run` |
| `panel` with `url` | A web page beside the thread | No |
| `panel` with `read` | Rows, a badge and a summary from the plugin's script | Yes, held to its list |
| `afterTurn` | A command after a turn that changed matching files | Yes, by itself, where the agent has Full access |

```json
{
  "contributions": [
    { "id": "site", "kind": "button", "title": "Website", "url": "https://example.com" },
    {
      "id": "stats", "kind": "panel", "title": "Walkies stats", "icon": "chart.bar",
      "read": { "script": "stats.js", "cacheMs": 300000 },
      "where": { "repo": true }
    },
    {
      "id": "typecheck", "kind": "afterTurn", "title": "Runner typecheck",
      "run": ["npx", "tsc", "--noEmit", "-p", "runner"],
      "edited": "runner/src/**/*.ts", "tell": "failures"
    }
  ]
}
```

`where` says which threads it's for without running anything: this plugin's
own repo, a file name such as `*.tandem`, a project, a platform. A live
condition ("only while a release is waiting") comes from the script.

**Row toggles wait.** The council had them in the first version. None of Mike's
20 patches uses one, so they're API 1.1.

### Live panels

Threadbear gives the script one request and takes one answer:

```js
export async function read({ panel, thread, run, fetch }) {
  const o = JSON.parse(await run("overview"));
  return { badge: o.waiting, summary: [`${o.users} people`], items: [{ title: `${o.users} people`, icon: "person.2" }] };
}
```

- **One answer for everything:** rows, badge, summary and whether to show.
  Patches ask for each separately, which is why so many of Mike's have the same
  hand-written cache.
- **Threadbear keeps the answer** for `cacheMs`, and callers who ask meanwhile
  share the run in progress.
- **Nothing is kept between reads** except what the script saves through Threadbear.
- **Rows are data, not drawing**, so the phone and website can show the same panel
  later without the plugin changing.

## What a plugin can reach

Mike, 22 Dec 2026: nobody should have to approve every update, only when a
plugin's permissions grow, as with OAuth. That works for OAuth because the other
side refuses anything you didn't grant. A list nobody enforces would be worse than
none. So a plugin is one of two kinds, and Threadbear works out which.

**Limited.** Its scripts run in a small JavaScript engine (QuickJS, compiled to
WebAssembly) with no files, network, programs or Node. The only way out is a
handful of functions Threadbear provides, each checked against the plugin's list:

| It asks for | You see | What's enforced |
| --- | --- | --- |
| `fetch: ["api.example.com"]` | Talks to api.example.com | Exact hosts, https, no redirects elsewhere, nothing on your own network |
| `run: { "overview": ["npx","convex","run","--prod","stats:overview"] }` | Runs `npx convex run --prod stats:overview` | The whole command, fixed. The script picks one by name and can't add to it |
| `files: ["docs/*.md"]` | Reads docs/*.md in this project | Inside the project, never hidden files or keys |
| `git: true` | Reads this project's history | A few set questions, with the project's own git settings ignored |
| `thread: ["title"]` | Sees thread titles | Only the named fields |

**Full access.** Anything with its own native program, an MCP server, a skill, a
command that runs one of the plugin's own files.
The screen says "It can do anything you can do on this computer". No list is
shown, as it would promise something we can't keep.

Rules that make Limited mean something:

- **Commands run by themselves only in projects you've turned the plugin on for.**
  Even `npm run storybook` runs whatever that project's files say, so a plugin on
  everywhere must not do it in a repo you've just opened. Anything else is one yes for
  every project (Mike, 23 Dec 2026: "Do I have to approve it for every single
  project?"): reading git runs nothing of the repo's, a button is pressed, and a check
  that names its files runs by itself only where an agent with Full access has just changed
  one, and could have run it anyway (his Lint is on everywhere this way).
- **What it reads and where it talks are shown together:** "Can send what it reads
  to api.example.com".
- **A prompt button's words are part of the list**, as they tell an agent with your
  access what to do.
- **The engine has a process of its own.** In a trial on 22 Dec 2026 it held:
  a command not on the list was refused, a script had no Node, files or network,
  and an endless loop was stopped. A read took under 1 ms and loading the engine
  10 ms. But a script filling memory took the process past 2 GB despite a 32 MB
  limit, so it can't live in the runner: its process is capped and restarted.

A Limited plugin can still show you something false, or misuse what you did
allow. The engine could have a bug. This is much less than running as you, not
nothing.

## Versions

- **`api`** is a whole number. Additions never change it.
- **Features have names** (`rows`, `badge`, `toggle`, and each thing it can ask to
  reach). A contribution can list
  `needs` (without these it's off, and Threadbear says why) and `uses` (nice to
  have). The script is told what this Threadbear has.
- **Old plugin, new Threadbear:** API 1 is kept for at least two years after an
  API 2, with a recorded plugin from each version in the tests.
- **New plugin, old Threadbear:** it skips what it doesn't know, one
  contribution at a time, and says so. The rest works.
- **A Threadbear from before all this** ignores our section and loads the skills
  and MCP servers. In the 1 Dec 2026 release, read but not run, servers wait
  for trust but skills turn on straight away.
- **Trying something out:** a feature named `x-…` works only from a local
  folder, never from the directory, and can change or go without notice.
- **Retiring something:** a warning to its author's users for 12 months, and
  what to use instead.

## Where plugins come from

| | A folder on your computer | Inside a repo | The directory |
| --- | --- | --- | --- |
| How it's found | You add it | `.threadbear/plugins.json` suggests it | You look, or a repo suggests it |
| What's approved | What it can reach | What it can reach | What it can reach |
| A new version, Limited | Loads as you save | Loads | Goes in after 3 days |
| A new version, Full access | Waits for you | Waits for you | Waits for you, unless you've let it follow |

`.threadbear/plugins.json` is only ever read as data:

```json
{ "suggests": [
  { "path": "./tools/walkies-stats", "why": "Live numbers from production" },
  { "directory": "mikecann/storybook", "why": "Our component gallery" }
] }
```

**Branches.** Every worktree of a repo uses the main checkout's version, so an
agent changing a plugin in its own worktree tries it with `tb plugin preview`, and
threads get it once it lands. (The first plan had each thread use its own
worktree's version. A second list of what's allowed per branch wasn't worth it.)

**After-turn checks are Limited** (23 Dec 2026). This plan first had them as Full
access, each repo script they run approved by its bytes and asked about again when it
changed, as patches do. But a panel's command already runs by itself approved by its words
alone, so that was half a wall, and a click for every change to a script is what Mike said
no to. Instead the thread decides: with Full access the check just runs, as its agent could
have run it, and in any other thread it waits as a button. Live panels that run commands
now go by the same rule. (Gemini Neon's second opinion, checked against the code.) It
leaves one gap patches don't have: a script changed by an agent that asks first, in a
checkout it shares with a Full access thread, runs after that thread's turn. That thread's
agent would run it too.

**Worktree setup isn't a plugin.** One of Mike's 20 or so patches has it, it means nothing
outside its own repo, a repo can have only one, and `tb land` reads it with no runner
running. So it's a setting of the repo's own (`.threadbear/worktree.json`: `setup`,
`check`, `teardown`, `keep`). Mike passed over a card on the new thread page for it (23 Dec
2026): almost nobody would see it, and he'd said yes to his already. It's held by the
trust patches have (`patch-trust.ts`), with one yes of its own per repo, given on the
button above the message box that patches had. Threadbear's own checkout is trusted
already, so he's asked nothing. When patches go, that
trust stays for this file, Claude settings and schedule checks.

### Working on your own plugin

A Limited plugin on your computer just reloads as you or an agent save it. It
can't reach anything you didn't allow, so there's nothing to ask. This is most
plugins an agent will write for you, and it replaces the "I'm working on this"
switch for them.

A Full access one still waits for a click on each change. Whether a Full access
agent's own edits can skip that is Mike's to decide in stage 2, once it's been
tried against races.

## Updates

VS Code installs updates by itself, 12 hours after they come out, and has no
permissions at all. Chrome installs them too, but switches an extension off until
you accept if it now wants more. We take Chrome's rule.

**Limited: updates go in by themselves.** They ask only when the list grows:

- a new or wider host, command, file pattern or thread field
- a button whose message or command changes, or the title on one
- showing in more projects than before
- becoming Full access
- the repo or its owner changing (we keep GitHub's own ids for both)

Fewer permissions, new text, new pictures and changed code all go in.

**They wait three days first**, and Update now skips that. When a popular VS Code
extension was hijacked on 18 May 2026, the bad version was up for well under an
hour, and automatic updates were part of how it spread. A three-day wait would
have missed it.

**Full access: you choose, per plugin** (Mike's pick, 22 Dec). By default a new version waits for your
click. **Keep this one up to date** lets it follow like a VS Code extension, a week
behind. We say plainly that this trusts the author with your computer.

**An agent reads what's worth reading** (Mike's pick). When an update does need
you, it gets the changed files as text, no tools, and not the author's
description, and says what it noticed. For a Full access plugin that follows by
itself, it reads each new version too, and anything it's unsure of makes that
version wait for you. It can hold an update back, never let one in, and never says
"safe". It can be fooled.

In every case:

- **The version you have keeps running** while a new one waits.
- **Go back** is one click. It can't undo what a version already did.
- **Installed shows what went in and when**, with every changed file.
- **A blocked version stops at once**, as does an approved copy that's been
  tampered with, or a program outside the folder that has changed.
- **Nothing pops up** for an update that went in by itself.

## Getting agents to make them

- **They're told once, where they already look.** The line in every agent's
  instructions about writing a patch becomes one about writing a plugin, so the
  byte budget doesn't grow. The how-to is behind `tb plugin guide`.
- **The tools do the fiddly parts:** `tb plugin new` starts from a working example,
  `check` says what's wrong in plain words, and `preview` draws the panel and
  takes its picture, so an agent can see what it made.
- **Any agent can draft one.** A new plugin in a drafts folder runs nothing until
  you approve it, so it doesn't need Full access. Changing a Full
  access one still does.
- **Offered at the right moment.** When you've asked for the same thing a few
  times, the done card can offer "Make this a button". Once for each thing, never
  as a nag.
- **Sharing is always your click.** After one has been useful for a while, an agent
  may offer to share it, and it prepares everything first.

## A good plugin page

Built on 23 Dec 2026, the layout Mike picked (permissions asked when you turn it on, over
a page with everything on it and a box at the side): `page.json` has the icon, colour,
paragraph, three lines on using it and made-up rows, which the app draws as a picture of
the plugin in a thread (docs/protocol/plugins.md, "The page"). The rest of this is for the
directory's pages, and `sample` there takes the place of `preview.json`.

The page is the author's files, laid out by us. Beside `ui.json`:

```text
README.md        what it's for, setting it up, what it reads and sends
CHANGELOG.md     a line or two for each version
icon.svg
media/           pictures (dark and light) and a short clip
preview.json     made-up rows for each panel
```

- **`preview.json` lets the page draw the real panel before you install it**, with
  sample rows and nothing running. It also keeps private numbers out of pictures.
  It's labelled as the author's sample, and its links and buttons do nothing.
- **`tb plugin shots`** takes the pictures and the clip from that sample.
- **"It adds" and "It runs" are written by Threadbear** from the plugin itself. The
  author can't leave something out.
- `check` suggests what would make the page better, such as a clip or a clearer
  first line. To be listed it needs a description, a README and an icon, and a
  picture if it draws anything.
- READMEs show no pictures or scripts from other sites, as those tell the site who
  looked. Pictures are at most 2 MB and clips 10 MB.

A polished page isn't a safe plugin, so the warning stays above it and nothing is
ranked by how it looks.

## The directory

A public GitHub repo, `threadbear-plugins`, with one small file per plugin: its
repo, a commit, the digest of its files, and a one-line description. Threadbear
reads the list and downloads from the author's repo at that commit. We don't keep
copies of other people's code.

- **Anybody can submit**, person or agent: **Share one of yours**, or
  `tb plugin submit`. Both open a pull request from the author's own GitHub
  account. It's posting in public, so an agent always asks first.
- **Before it goes,** `check` looks for things you wouldn't want public: your home
  folder, computer names, account ids, keys. It lists exactly which files will be
  seen. It can't catch everything, and an old commit in the repo is public too.
- **Named by owner,** `mikecann/storybook`, so nobody can take a well-known name.
- **Checks:** the listing is well formed, the commit exists, the digest matches,
  and the repo's owner is who sent it (or the plugin names them as allowed to).
  Nothing looks at what it does.
- **Listing is automatic when those pass.** If Mike merged each one by hand,
  merging would look like approval. The check treats the pull request only as
  text, never runs anything from it, and takes one listing file and nothing else.
  Anything unusual, a changed owner included, waits for a person.
- **Each entry stands alone.** An older Threadbear skips an entry it can't read and
  shows the rest.
- **Taking one down:** `withdrawn` stops new installs and tells people who have
  it. `blocked`, for harmful ones, also stops that version where it's installed,
  its servers included. The block list is signed, like releases.
- **Reporting:** a Report link on every entry opens an issue.

Shown at the top of the directory, and again when installing from it:

> **Nobody has checked these plugins.** Anyone can list one. We only check that
> the listing is filled in properly. Each one says what it can reach.

No "verified", "official", "trusted", "safe", "featured" or ticks. No install
counts or stars either, as people read those as approval.

### What Ghostex does, and what we take

Read on 22 Dec 2026 from its public catalogue and app code.

| Ghostex | Us |
| --- | --- |
| A person reviews every submission. Its catalogue is called "reviewed" | Nobody does, and we say so |
| The code itself lives in the catalogue repo | A link to the author's repo at one commit |
| README, changelog, icon and a folder of pictures for each | The same, plus `preview.json` and a clip |
| A template and a command to start one, and one to check it | The same, plus pictures taken for you |
| Run a folder in place, reloading as you save | The same, for Limited plugins |
| Asks again when an update adds a permission, a background process or a website | The same idea, plus a three-day wait. A command server there isn't sandboxed, and ours counts as Full access |
| Staff picks | None |

It learned one thing the hard way: older Ghostex refuses the *whole* catalogue
over one kind of extension it doesn't know, so it now publishes four versions of
it. That's why each of our entries stands alone. It has 12 extensions listed after
about four months, some by outside authors, so a directory grows slowly.

## Built in stages

1. **Buttons and one live panel** (built 22 Dec 2026). The new section, the Limited engine in its own
   process with `run` and `git`, the list of what it can reach, repo
   suggestions, the Plugins page, asking only when the list grows, Go back, and
   `tb plugin new`, `check` and `preview`. This repo's own Worktrees panel moves
   over. Behind an experiment, off by default. Not in it: scripts with imports,
   `fetch` and `files`, a command that runs the plugin's own files, commands on
   Windows, and other computers' threads.
2. **After-turn checks** (built 23 Dec 2026), then **worktree setup** as a repo's own
   setting, not a plugin (above, built 23 Dec 2026). With both, this repo's
   `checks.ts` goes, once every runner of Mike's reads the setting.
3. **Mike's other patches move**, 18 in 15 projects and his two personal ones.
   An agent can do each. Built-in panels (Convex, Simulator) become ordinary
   built-in features and stop being "patches" underneath. Under way:
   - Built for it, 23 Dec 2026: a button that comes and goes (`button.read`), a
     count beside a web page (`panel.url.read`), plugins that follow a thread's
     projects as patches do, and `replaces`, which takes over a patch's parts one
     at a time while the plugin is on, so the two never show together and turning
     it off brings the patch back.
   - 11 of Mike's repos have one each, 23 Dec 2026: Walkies, Poddle, Stash It,
     Cannvas, Sammy Cam, Bruce, Dad's shed, Pool, Stocks, Port Geo and the blog.
     Every panel and button gave the same rows as its patch on live data. Turn on
     all is for this: one yes to a list of what each can do, rather than eleven.
   - A pipe or `~` moves into a script in the repo. A script's own code can't be
     approved that way, only its name, which is why a plugin that runs one is on
     per project.
   - This repo's App Store panel is Mike's alone, so a plugin suggested here would
     be offered to everyone with a copy. His own are suggested from
     `~/.threadbear/plugins.json` instead, each for the project it names (built 23
     Dec 2026). It can't take over a repo's patch, which isn't beside it, so
     `app-store.ts` goes once he has the plugin on.
   - Built for the rest, 23 Dec 2026: a page on this computer whose port is worked
     out as it's shown (`storybook`), a picture for an icon (`tandem`), and his own
     list's `for` taking several folders or every project (`lint`, `storybook`).
4. **Plugin pages and the directory.** Sample panels, pictures and clips, then
   listing, updates from it, reports and the block list.
5. **Patches go.** First a release that says so in What's new, with a prompt
   that has an agent convert a patch. The release after it deletes the code.
   Anyone who hasn't moved sees which files stopped working and that prompt.

Later, with no change to the design: row toggles, app-wide pages (a
contribution with no thread), background checks (a `read` on a timer), and
panels on the phone and website.

Mike also wants a plugin to add a section of its own to the thread list, beside
Inbox and Running (23 Dec 2026). That's a new kind of contribution with no
thread: read like a panel, listed in the menu that ticks sections on and off. An
older Threadbear leaves out a kind it doesn't know, so it needs no new API
number. To settle first: a plugin that runs commands by itself is on per project,
in that project's folder, and a section has none.

## What Mike's patches showed

The council left this open as the thing that could change its answer. Read, not
run, on 22 Dec 2026:

- 14 of the 20 run live code. The other six are only links, pages or checks.
- That code joins, sorts, counts and words things. A data-only format, the
  other design, would need most of a programming language to match it.
- 9 of the 14 keep answers for minutes, so a fresh run for each read is enough.
- None writes files. None uses toggles.
- Most only run a fixed command and lay out the answer, which fits Limited. The
  ones that run a script from another folder (App Store status) or a shell
  pipeline (Worktrees, until it uses `git`) need Full access or a small rewrite.

## Where this departs from the council

- **Namespace** `app.mikecann.threadbear`, not `app.threadbear.ui`: a domain
  Mike owns, and room for more than UI.
- **Scripts run in an engine that holds them to a list**, not as programs with your
  full access. The council chose a native program and said permissions couldn't be
  enforced. That was true of its design, and it meant approving every update.
- **One `read` for rows, badge, summary and showing**, not a call for each.
- **Toggles later**, as nothing of Mike's uses them.
- **Directory listings are automatic.** The council didn't say who merges.
- **A changed plugin keeps its approved version running.**

## Still to prove

1. **The list holds.** A hostile test plugin that tries to reach files, programs and
   hosts it didn't ask for, redirects, addresses on your own network, project git
   settings, and engine escapes. Reviewed by another lab. Before stage 1 is on for
   anybody but Mike. *Held on a Mac (22 Dec): Codex and Gemini went over it in three
   rounds, and what they found is fixed, with a test each. Not tried on Windows,
   where commands are refused anyway. The list holds a plugin's script; a command
   you allow does whatever it does.*
2. **Opening a repo runs nothing.** A suggested plugin that would write a marker
   file: no marker, no process. Stage 1. *Held on a dev runner (22 Dec).*
3. **An old copy is safe with a mixed plugin.** Install one on
   `release/2026-12-01` and record what starts and what it asks. Stage 1. *Held
   there and on `release/2026-12-22`: our section is listed as ignored, nothing
   starts, and it stays off until it's trusted, as before.*
4. **A repo's worktree setup can't run what you didn't say yes to.** Change
   `runner/scripts/find-node.sh`, which setup runs, and see it wait. Stage 2.

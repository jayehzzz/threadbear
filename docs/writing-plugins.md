# Writing a plugin

How to make a Threadbear plugin that adds buttons above the message box, panels beside a
thread, or a check that runs after an agent's turn. Written for agents as much as people. Every field is in
[protocol/plugins.md](protocol/plugins.md); this is how to get one working. It needs the
**Plugins** experiment (Settings > Advanced > Experiments).

## Start one

```sh
tb plugin new .threadbear/plugins/build-times   # a working example, in the repo it's for
tb plugin check .threadbear/plugins/build-times    # what it adds, what it can reach, what's wrong. Runs nothing
tb plugin preview .threadbear/plugins/build-times  # runs the panel's script here and draws its rows on a page
```

`preview` prints the rows, the page's path and anything the script passed to `console.log`.
Look at the page before you call it done.

## Where to put it

- **For one repo:** in the repo, at `.threadbear/plugins/<name>/`, with a line in
  `.threadbear/plugins.json` so it's suggested to anyone with a thread in the repo, or a project that has it:

  ```json
  { "suggests": [{ "path": "./.threadbear/plugins/build-times", "why": "How long each build took" }] }
  ```

  Threadbear reads the main checkout's copy. Written in a worktree, it shows up once it lands
  on main, so use `preview` until then.
- **For one project, but only you:** in your home folder, at `~/.threadbear/plugins/<name>/`,
  with a line in `~/.threadbear/plugins.json` that says which project. It's suggested to you
  and nobody else with a copy of the repo:

  ```json
  { "suggests": [{ "path": "./.threadbear/plugins/app-store", "for": "~/dev/app", "why": "Where it stands with Apple" }] }
  ```
- **For everywhere:** any folder of its own, added with **Add a folder**.

  `for` can also be a list of folders, or `"*"` for every project.

One yes can cover every project, unless it runs commands by itself (`reach.run`, or an
`afterTurn` without `edited`): then it's turned on for the projects picked. So read git with
`git` rather than a command, say which files a check is about, and give it `where` if it only
makes sense in some projects (`{ "files": [".git"] }`).

Nothing runs until the user turns it on, on the **Plugins** page. You can't do that for them:
tell them it's there, what it adds and what it can reach.

## A panel's script

```json
{
  "reach": { "git": true, "run": { "times": ["node", "scripts/build-times.mjs", "--json"] } },
  "contributions": [
    { "id": "times", "kind": "panel", "title": "Build times", "icon": "clock",
      "read": { "script": "app.mikecann.threadbear/times.js", "cacheMs": 60000 } }
  ]
}
```

```js
export async function read({ run }) {
  const builds = JSON.parse(await run("times"));
  const slow = builds.filter((b) => b.seconds > 300);
  return {
    badge: slow.length,
    summary: slow.length ? `${slow.length} over five minutes` : "All quick",
    items: builds.map((b) => ({ title: b.name, trailing: `${b.seconds}s`, tone: b.seconds > 300 ? "warning" : "done" })),
  };
}
```

- The script is one `.js` file with no imports, files, network or timers. It has `run(name)`,
  `git("branch" | "log" | "status" | "worktrees")` and the `thread` fields it asked for.
- A command is a list of words, run as they are with no shell: no pipes, `$VARS` or `~`. Put
  anything longer in a script in the repo and run that. `sh -c`, `node -e` and the like are
  refused: the user can't judge code in a list of commands.
- A command can't run a file in the plugin's own folder yet. The user approves the command's
  words, and those don't say what's in the file.
- There's no `Intl`: times are this computer's, but `toLocaleString("en-AU")` leaves out the
  commas and takes no options. Write the few lines, or have the command print it ready.
- A row has `title` and any of `detail`, `trailing`, `section`, `icon`, `url`, `path` and
  `tone` (`attention`, `working`, `done`, `failed`, `warning`).
- A row's `url` needs its host in `reach.links` (`["github.com"]`). That's for https: one at
  home with only http is listed whole (`"http://nas.example"`).
- `"live": true` keeps the badge and summary fresh while the panel is closed, for every
  thread in the inbox. Leave it out unless the badge matters.
- A read gets 25 seconds in all, and each command 20.
- Scripts run only where the runner is on Node 25 or newer. Elsewhere the panel says so.

## A button that shows only when there's something to do

Give the button a `read` as well as what it does. It's there once the script says so, with
a count if it gives one:

```json
{ "id": "release", "kind": "button", "title": "Release it", "prompt": "Apple has approved a version. Release it.",
  "read": { "script": "app.mikecann.threadbear/app-store.js", "cacheMs": 900000 }, "needs": ["button.read"] }
```

```js
export async function read({ panel, run }) {
  const versions = JSON.parse(await run("versions"));
  if (panel === "release") return { show: versions[0]?.state === "PENDING_DEVELOPER_RELEASE" };
  return { items: versions.map((v) => ({ title: v.version, detail: v.state })) };
}
```

- `panel` is the id of whatever is being read for, so one script can serve a panel and its
  buttons. They share what a command printed for as long as `cacheMs`, so keep that the same
  on all of them and the command runs once.
- A script that fails hides its button. In a thread without Full access, one whose plugin
  runs commands doesn't show.
- A panel with a `url` can have a `read` beside it too, for a count and a summary
  (`"needs": ["panel.url.read"]`).

## A check after each turn

```json
{ "id": "types", "kind": "afterTurn", "title": "Typecheck",
  "run": ["npx", "tsc", "--noEmit"], "edited": "src/**/*.{ts,tsx}" }
```

- It runs at the top of the project once a turn has changed a file `edited` matches, and the
  agent gets what it printed if it fails. `"tell": "always"` tells it either way, `"never"`
  only leaves the result in the thread.
- Make it quick, and quiet when all is well: it runs after every matching turn.
- The same rules as any command: a list of words, no shell, no file of the plugin's own.
- In a thread without Full access it waits as a button instead of running by itself.

## Moving a patch to a plugin

Do it an item at a time, and leave the patch where it is. `replaces` names what each part
takes over, by the patch's file name and the title in small letters with hyphens:

```json
{ "id": "release", "kind": "button", "title": "Release it", "replaces": ["walkies.release-it"], "prompt": "…" }
```

While the plugin is on, the patch's own isn't there. Until then, and on a computer or in a
copy of Threadbear without plugins, it is. The plugin has to be in the same repo as the patch.

- `when` and `badge` become a button's `read`; `items`, `summary` and `badge` a panel's.
- A cache of the patch's own goes: `cacheMs` does that.
- Shell in a command (`&&`, a pipe, `~`, `$HOME`) goes in a script in the repo that the
  plugin runs by name. Have it print JSON.
- `where.files` is the nearest to `appliesTo`. A panel of rows with switches can't move yet.
- Try it with `tb plugin preview`, and compare the rows with the patch's.

## Ask for as little as you can

`reach` and every button's command, message and page are what the user reads before turning
it on. A new version that reaches nothing new goes in by itself. One that wants more waits
for them. So:

- Name the narrowest command that does the job, and prefer `git` to running git yourself.
- Don't add skills or an MCP server to a plugin that's only a panel: that makes it Full
  access, and then every change waits. Make two plugins.
- Give things ids you'll never change. The plugin's `name` is one too; the `title` beside
  `api` in `plugin.json` is what people see, so make it a proper name ("Build times").

## Give it a good page

The user decides from its page, so write that too. `tb plugin new` makes one to fill in, the
`page` file named beside `ui` in `plugin.json`, and `check` says what's missing.

- `description` in `plugin.json` is the line under its name: what they get, not how it works
  ("See which worktrees still have work that isn't on main").
- `about` is a short paragraph on when it helps. `use` is up to three lines on using it,
  starting with where to find it ("Open Worktrees on the right of a thread"), each with an
  `icon`. Not a tick, a cross or a warning: those are Threadbear's to give.
- `sample` is made-up rows for the picture of it in a thread. Make them look real, but never
  copy real ones: names, numbers and paths there are public if the repo is.
- `icon` and `color` are its tile. Pick a symbol for what it's about. One this app doesn't
  have is drawn as a box.
- Leave out what it's allowed to do and how it updates. Threadbear says that itself.

## Old and new Threadbears

- `"api": 1` is the contract this is written to. New things are added to it, never changed.
- `needs` on any of them lists what it can't work without (`["badge"]`). A Threadbear
  that lacks one turns off that part and says why. Without `needs`, unknown extras are
  ignored.
- In a script, look in `features` before using something newer.

## Not yet

Switches on rows are still for patches ([protocol/patches.md](protocol/patches.md)), and so is a
panel that has to run its own files. [plugins-plan.md](plugins-plan.md) says when each comes
over. How a repo sets up each thread's own copy isn't a plugin at all: that's
`.threadbear/worktree.json` ([thread-worktrees.md](thread-worktrees.md)).

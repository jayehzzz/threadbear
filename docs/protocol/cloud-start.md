# Starting a thread on Cloud

Cloud is the owner's [personal cloud runner](../cloud-runner.md). In Runs on it's
one entry, there before it has been set up. A thread for it is always asked for
the same way, and the main Mac's runner does the rest: it holds the thread while
Cloud is set up, then starts it there with its repo. Behind the `cloudRunner`
experiment, on the main Mac only (`cloudRunner.state` is refused anywhere else,
and the apps then show no entry).

## `threads.create` with `cloud: true`

`cwd`, `accountId` or `poolId`, `model`, `effort`, `permissionMode`, `text` and
`images` are this Mac's, as for a thread here. `runnerId`, `serviceId` and
`startedBy` don't go with it, and a thread's own key can't use it.

The answer is always a thread of this Mac's with `cloudStart` set, at once,
whether Cloud is ready or has still to be made. Its message is in its queue, and
no turn starts. `cloudStart` is in the thread's record, so it waits through a
restart of the app or the runner.

What goes with it:

- **The repo.** `{ origin, subfolder, baseBranch }`, read as for a
  [virtual runner](../virtual-runners.md) (`repoOf`): an https address, or
  GitHub's ssh form as its https one, never with credentials. Cloud uses its own
  copy in `~/work` or clones one, and starts on the base branch as origin has
  it, unless that copy has changes, commits or a thread of its own on another
  branch, or a thread at work in it: then it starts from what's there and the
  thread says so. Work that hasn't been
  pushed stays on this Mac, which the thread says too. A folder in no repo
  starts in `~/work`. A repo Cloud can't reach is `failed`.
- **The login.** By its provider and email, as ids differ between machines. A
  pool's thread can go on any of the pool's logins with that provider. One Cloud
  doesn't have is `failed`.

## `ThreadSummary.cloudStart`

`{ step, message?, repo? }` while a thread waits. `step`:

| Step | Means | The card |
|---|---|---|
| `setup` | Cloud isn't set up | goes by `cloudRunner.state` |
| `starting` | it's ready, and the thread is being started there | a spinner |
| `github` | Cloud can't fetch `repo` until it's signed in to GitHub. The code, once asked for, is `cloudRunner.state`'s `github` | the code, and a button that copies it and opens `url` |
| `failed` | `message` says why | Try again, or run here |

`repo` is `owner/name` or the address without its scheme.

`threads.cloudStart { threadId, action }` answers `{ thread? }`:

- `here`: runs it on this Mac. The hold goes and its message starts a turn.
  Once Cloud has been asked for it, Cloud is first asked to promise it won't
  start it, which can take a minute or two if it has to wake: it's refused if
  Cloud has started it already or can't say, so it never runs in both places.
- `retry`: from `failed`, tries again.
- `github`: from `github`, asks Cloud for a code. One code does for every thread
  waiting for it.

It can't be moved to another runner while it waits. Archived, it waits until it's
brought back.

When it has started on Cloud, the thread here is deleted, and every client gets
`thread.deleted { threadId, movedTo }`: `movedTo` is the new thread's id, already
ready to open, so an app showing the old one opens it. Its messages go
in order, each once, whatever is lost or restarts on the way: the thread's new id
is chosen and saved before anything is sent, each message keeps the id it has
here, and Cloud takes an id once. Each goes with what held it back here (who
wrote it, outside content, the most access its sender had).

## What Cloud is asked

`call`s of the main Mac's only, through `relay:queueCommand`, which wake it:

- `cloud.prepare { repo?, logins: [{ provider, email }] }` finds or clones the
  repo and picks a login: `{ state: "ready", cwd, accountId, note? }`,
  `{ state: "working" }` (ask again), `{ state: "github", repo }`,
  `{ state: "noLogin" }` or `{ state: "failed", message }`. Safe to repeat.
- `cloud.thread { id, refuse? }`: `{ had, refused? }`, whether it has started that
  thread, even one moved or deleted since. With `refuse: true` it never starts it
  from then on if it hasn't, and says so (`refused`) each time it's asked.
- Then a `create` for each message, with that `cwd` and `accountId` and `cloud:
  { id, messageId, note?, notOwner?, outside?, ceiling?, origin? }`: the new
  thread's id, the message's, and a line shown under the first. It makes the
  thread if it isn't there, and gives it the message if it hasn't had it.

## `cloudRunner.changed`

`{ state }`, `cloudRunner.state`'s answer, to the Mac app each time it changes.
`state` also has `logins`: the emails of this Mac's Claude logins that Cloud
would get (`login-share.ts` says which can go), `sharing`, whether they do, and
`github`: `{ code, url }` while GitHub waits for a code to be entered. It isn't on
the thread, as agents' connections get those.
`cloudRunner.create` takes `shareLogins: true` to send them once it's up, which
is Use this Mac's Claude logins for that runner, and can be switched off in
Settings > Runners.

## GitHub

A `call` of `github.signIn { action: "start" | "check" | "cancel" }`, the main
Mac's only, answers `{ state, code?, url?, login?, message? }` with `state` one of
`signedIn`, `waiting`, `idle` and `failed`. Cloud runs GitHub's own `gh auth
login` in its browser form. The code goes to the person and the token it makes
stays on Cloud's disk, where agents there can use it, as on a Mac. No token is
ever read or sent by Threadbear.

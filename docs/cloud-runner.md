# Cloud runner on Fly

One private Linux machine in your own Fly account, shared by all the threads
you send there. It's an ordinary [runner](protocol/runners.md#personal-cloud-runner)
with a key of its own. Its disk keeps its threads and files while it sleeps,
and a message wakes it, with your Mac on or off. Behind the `cloudRunner`
[experiment](experiments.md). The earlier [per-thread boxes](virtual-runners.md)
have a separate lifecycle.

**An awake machine costs money, and so does its disk while it sleeps.** See
[Fly pricing](https://fly.io/docs/about/pricing/). The encrypted 10 GB
volume has automatic backups turned off, so push work you want to keep.

## Setting it up

The main Mac's runner does this for the person at the app
(`cloudRunner.*` in [the protocol](protocol/connection.md)). A thread's key
is refused, as someone pays for it.

1. **Sign in to Fly.** [fly-connect.ts](../runner/src/fly-connect.ts) opens
   the same browser sign-in as `flyctl`, with PKCE and a listener on
   127.0.0.1 for 15 minutes.
2. **Say who pays.** The name "Personal" alone doesn't tell you, as an
   account can have two, so the app shows Fly's own short name as well. An
   organization with no way to pay is refused.
3. **One app, one key.** It makes a Fly app for this runner alone, on a
   private network of its own, and a deploy key that lasts a year. Fly's
   deploy keys can also add tunnels into the organization's private networks,
   so [fly-key.ts](../runner/src/fly-key.ts) limits it to the one app before
   it leaves the Mac. A key it can't limit isn't used. Then it ends the Fly sign-in, which was only ever in
   memory. If Fly won't end it, `create` says so.
4. **The machine.** The key goes to your Convex deployment, which makes the
   disk and machine in the Fly region nearest your Mac.

Setup gives your deployment `BOX_SEAL_KEY` if it has none. It must be able
to reach the release your Mac runs on `mikecann/threadbear`, as the machine
installs that.

### The first thread

Cloud is in Runs on before it exists. A thread sent to it waits on the Mac while
it's set up, then starts there ([cloud-start.md](protocol/cloud-start.md)).
Later threads go the same way, in seconds when it's awake.

- **Logins.** With "Use this Mac's Claude logins", each login with a year-long
  token goes to the machine sealed to its own key, as in
  [settings.md](protocol/settings.md). Codex isn't covered: sign in there.
- **Repos.** Each gets one copy in `~/work`, shared by its threads, on the
  branch the Mac was on as origin has it.
- **GitHub.** A repo it can't fetch asks for GitHub's own sign-in, with a code
  you enter on github.com. The Mac's GitHub token is never read. The one GitHub
  gives stays on the machine's disk, where every agent there can use it.

### Who holds what

| Secret | Where | Reaches |
|---|---|---|
| Your Fly sign-in | the Mac runner's memory, until the app's key is made | your whole Fly account |
| The app's Fly key | your Convex deployment, sealed | makes, wakes and deletes machines in that one app |
| The boot token | the machine's settings | says which key is the runner's, once, before it first checks in |
| Claude logins you share, and GitHub's | the machine's disk | those accounts, for every agent on the machine |
| The runner key | the machine's disk, where it's made | that runner's own threads and commands |

Convex can wake the machine for a year without your Mac. The price is that
whoever controls the deployment can also create machines in that one app.
The machine never has a Fly key. Anyone you let into that Fly organization
can reach the machine and its disk, so they can act as the runner.

### Lifecycle

[cloudHostMachine.ts](../convex/cloudHostMachine.ts) holds it: `creating`,
`booting`, `ready`, `removing` and `failed`. Each step on Fly lists what's
there first, so a lost answer never makes a second machine.

- Making it is tried again every 90 seconds for up to 10 minutes.
- The first boot has 15 minutes to check in. It downloads the release, its
  packages and the CLIs.
- Anything that fails goes through `removing` first, so `failed` means
  nothing is left on Fly.
- One step on Fly runs at a time, so two tries never overlap.
- Its runner key can't be revoked or replaced by itself: without one it
  couldn't ask whether to sleep, and would stay on.
- Deleting revokes the runner key at once and goes on, up to an hour apart,
  until the app itself is gone, with the machine and disk in it.
  Anything you put in that app yourself is left alone, and so is the app.
- If Fly stops taking the app's key first, only you can delete the app, on
  fly.io. Saying you have (`gone`) then puts the runner away here.
- A copy of the data on another deployment never touches the machine.
  Deleting the runner there only drops the row.

### Tools

The machine's own [boot step](../convex/cloudFly.ts) puts the release on the
disk and hands over to [fly-runner.sh](../runner/scripts/fly-runner.sh),
under the unprivileged `node` user, with its home at `/data`. The image
brings Node and git. Each boot then runs the
[tools script](../runner/scripts/cloud-tools.sh), which puts Claude Code and
GitHub's `gh` in `/data/.local/bin` when they aren't there, checking each
download first. The runner installs its own Codex and keeps Claude Code and
Codex up to date, as on any machine. Fly's disk reads about 16 MB a second,
so the runner remembers its check of the Codex files
([codex-integrity.ts](../runner/src/updates/codex-integrity.ts)) and reads
again only the ones that changed, instead of all 600 MB at every wake. If a download fails the runner starts
without that tool and the next boot tries again. Signing in is still by hand.
The image has no bubblewrap, jq, lsof or rsync.

## Waking

The [command queue](protocol/runners.md#personal-cloud-runner) handles both
the phone and the Mac. A title edit or a message from another agent waits
until the next start. The Mac shows the runner as reachable even after its
last heartbeat ages out. Convex checks that the machine is the one it made,
and that the message is still waiting, right before it starts it.

## Sleep and crash recovery

The machine shuts down after five minutes with all its threads
idle. A turn, command, background job, hook or move keeps it up. So does
an active schedule assigned to this runner, since a stopped runner cannot
fire a local timer. Pause those schedules to let it sleep. For a short
test set `CLOUD_RUNNER_IDLE_SECONDS` on the deployment to an integer from
10 to 7200. The runner picks it up on its next heartbeat.

Before exiting it sends outstanding changes to Convex and checks the
queue again. A message arriving during shutdown stays in the queue while
Convex waits for the machine to stop and starts it again. If the runner
can't confirm the queue is clear, it stays up. A machine that's running still
shuts down when idle after its Fly key has run out, but nothing can wake it then.

Fly [retries a crash](https://fly.io/docs/machines/guides-examples/machine-restart-policy/)
up to three times in five minutes. A normal idle exit leaves the machine
stopped. An explicit runner restart uses one of the retries. The next boot reads interrupted turns from disk. Once a runner
has taken a command, Convex won't hand it out again. A crash between the
take and saving the message can leave delivery uncertain. Check the thread
and the result of any external action before retrying.

## Private usage estimate

Convex reads [Fly machine events](https://fly.io/docs/machines/api/machines-resource/)
on boot and shortly after shutdown. Every 15 minutes a live runner also
leaves a delayed check for stops that happen without a goodbye. These
checks only read existing events. To see the most recent 512 completed
intervals, run the internal query on your deployment. The machine ID is in
the `cloudHosts` row. Replace the two
rates with the cost of 30 days of compute and the full volume in your
region. This example uses [Ashburn rates](https://fly.io/docs/about/pricing/)
for two shared CPUs, 2 GB of memory and a 10 GB volume.

```bash
host=${URL#https://}
npx convex run cloudRunner:usage \
  "{\"machineId\":\"$MACHINE\",\"computeUsd30Days\":13.39,\"volumeUsd30Days\":1.5}" \
  --deployment "${host%%.*}"
```

The times are UTC milliseconds. `runningMs` and `stoppedMs` cover observed
pairs of events. `unknownMs` covers gaps between them. The open interval
since the last event is excluded. `null` means there is no complete pair.
Check `from`, `until` and `more` for the covered window. Volume cost covers
that whole window. The estimate omits the stopped root filesystem, traffic,
backups and discounts. Fly's invoice is authoritative.

## Not built yet

- The buttons in the app, signing in to Claude, Codex and GitHub on the
  machine, and cloning a thread's repo there.
- Moving the runner to a newer release: it stays on the one it was made with.
- Renewing the app's Fly key before its year is up.
- Its threads stay listed after it's deleted, on a runner that's offline.

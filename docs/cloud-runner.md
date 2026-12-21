# Personal cloud runner on Fly

This developer trial gives several threads one private Linux machine. The
[setup script](../runner/scripts/fly-runner.ts) starts the ordinary runner,
which checks in with Convex under one runner ID. Its disk keeps the runner
history and working files when the machine stops. The earlier
[per-thread boxes](virtual-runners.md) have a separate lifecycle.

**A running machine costs money until it stops.** A stopped machine still
incurs storage charges. See [Fly pricing](https://fly.io/docs/about/pricing/).
Automatic wake and sleep are opt-in. Use disposable test data.
The encrypted 3 GB volume has automatic backups turned off.

## First setup

Use a new, dedicated Fly app with no public IPs, services or other machines.
Check its [organization](https://fly.io/organizations) and billing page
first. The name "Personal" alone doesn't tell you which organization pays.
Fly app secrets are available to every machine you create in that app.
Use Node 24, flyctl and an app-scoped Fly token in `FLY_API_TOKEN`. Keep that
token on the provisioning computer. Use a test Threadbear deployment and
a fresh runner ID. Run these commands yourself in a terminal on the owner
runner, from the root of the checkout.

```bash
# Set APP to the dedicated app and URL to your Convex deployment URL.
ID=cloud-test
REV=$(git rev-parse HEAD)  # use a trusted commit published on mikecann/threadbear
(
  set -eu
  private=$(mktemp -d)
  trap 'rm -f "$private/key"; rmdir "$private"' EXIT
  tb runner add "$ID" --id "$ID" --out "$private/key"
  { printf 'TB_RUNNER_KEY='; cat "$private/key"; } | flyctl secrets import --stage -a "$APP"
)
```

Check the key was staged before continuing. This issues a dedicated
[runner key](protocol/keys.md). Never put an owner key in the app.

## Create or check

```bash
node runner/scripts/fly-runner.ts "$APP" iad "$ID" "$URL" "$REV"
```

Run one setup at a time per app. The script prints the machine ID, volume ID
and Fly state. It does not wait for a heartbeat. The first boot downloads the
selected public revision from GitHub and installs the locked dependencies from
npm under the unprivileged `node` user. The [boot script](../runner/scripts/fly-runner.sh)
keeps the home at `/data`, runner data at `/data/.threadbear` and a work folder
at `/data/work`. Verify the named runner appears in Threadbear before using it.

If a response is lost, inspect both lists below and let any in-progress create
settle. Repeat only the create or check command with the same arguments. It
can finish a partial setup with an unattached volume. It leaves a matching
machine alone even when stopped. An unexpected disk or machine needs review.
Use `flyctl machine stop MACHINE_ID -a "$APP"` and
`flyctl machine start MACHINE_ID -a "$APP"` to exercise a restart.

## Wake on a message

On the provisioning computer, sign in to the Convex CLI and set
`FLY_API_TOKEN` to a [dedicated deploy token](https://fly.io/docs/security/tokens/)
for this one app. Create it separately from the token used for provisioning
so you can revoke it independently. Set its expiry to cover the trial.
After the first heartbeat, substitute the machine and volume IDs from setup.

```bash
node runner/scripts/fly-control.ts "$APP" "$ID" "$MACHINE" "$VOLUME" "$URL" --watch
```

The [helper](../runner/scripts/fly-control.ts) uses flyctl to narrow the
grant to read and control that machine. It checks the runner key and live
machine, then pipes the scoped grant to a single Convex environment variable
on the named deployment. Only one personal runner can be enrolled at a time.
Keep both deploy tokens off the Fly machine and out of Convex.

The grant lasts up to 14 days or until the parent token expires, whichever
comes first. The helper replaces it halfway through its lifetime while the
trusted computer is online. Omit `--watch` for a single check. For short
trials, `--seconds=90` sets a 90-second grant. Keep just one helper running.
The laptop can disconnect between renewals. Convex can wake the machine
until the grant expires. After that, run the helper again with a valid
parent token before sending more work.

On a stopped machine, start a thread with the runner selected or send a
message to one already there. The [normal command queue](protocol/runners.md#personal-cloud-runner)
handles both the phone and Mac. A title edit or a message from another agent can wait until the next
start. The Mac can show the runner as reachable even after its last
heartbeat ages out.

## Sleep and crash recovery

The enrolled machine shuts down after five minutes with all its threads
idle. A turn, command, background job, hook or move keeps it up. So does
an active schedule assigned to this runner, since a stopped runner cannot
fire a local timer. Pause those schedules to let it sleep. For a short
test set `CLOUD_RUNNER_IDLE_SECONDS` on the deployment to an integer from
10 to 7200. The runner picks it up on its next heartbeat.

Before exiting it sends outstanding changes to Convex and checks the
queue again. A message arriving during shutdown stays in the queue while
Convex waits for the machine to stop and starts it again. If the runner
can't confirm the queue is clear, it stays up. A machine that is already running still
shuts down when the grant expires and it becomes idle. Renew the grant
before relying on another automatic start.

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
intervals, run the internal query on the test deployment. Replace the two
rates with the cost of 30 days of compute and the full volume in your
region. This example uses [Ashburn rates](https://fly.io/docs/about/pricing/)
for two shared CPUs, 2 GB of memory and a 3 GB volume.

```bash
host=${URL#https://}
npx convex run cloudRunner:usage \
  "{\"machineId\":\"$MACHINE\",\"computeUsd30Days\":13.39,\"volumeUsd30Days\":0.45}" \
  --deployment "${host%%.*}"
```

The times are UTC milliseconds. `runningMs` and `stoppedMs` cover observed
pairs of events. `unknownMs` covers gaps between them. The open interval
since the last event is excluded. `null` means there is no complete pair.
Check `from`, `until` and `more` for the covered window. Volume cost covers
that whole window. The estimate omits the stopped root filesystem, traffic,
backups and discounts. Fly's invoice is authoritative.

## Withdraw access

To withdraw access, stop the helper, revoke its dedicated parent in the
app's Tokens page on Fly and remove the grant from the named deployment.
Removing the variable alone leaves any issued copies valid until expiry.

```bash
host=${URL#https://}
npx convex env remove CLOUD_RUNNER_FLY --deployment "${host%%.*}"
```

## Cleanup

List both resources even after a failed setup. A volume can exist without a
machine. Check the IDs against the trial before removing anything.

```bash
flyctl machine list -a "$APP"
flyctl volumes list -a "$APP"
```

Once you have saved any work you want to keep, stop and destroy the trial
machine. Destroying the volume discards its files. Revoke the trial runner's
access from the owner runner and remove the staged secret.

```bash
flyctl machine stop MACHINE_ID -a "$APP"
flyctl machine destroy MACHINE_ID -a "$APP"
flyctl volumes destroy VOLUME_ID -a "$APP"
tb runner revoke "$ID"
flyctl secrets unset TB_RUNNER_KEY --stage -a "$APP"
```

Repeat both lists and check that no running or stopped trial machine or
allocated trial volume remains.

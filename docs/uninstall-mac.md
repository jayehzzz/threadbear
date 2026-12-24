# Uninstall Threadbear on a Mac

**Quit the app and stop the runner separately.** Setup installs a LaunchAgent
that starts the runner at login and restarts it if it exits. Even with the app
closed, the runner can start Claude or Codex sessions for schedules and
upstream updates. Deleting a chat leaves the runner in place.

If you just want to stop the automatic update threads on a fork, choose
**Settings > General > Updates from Mike > Never** where available. This
leaves the runner and other scheduled work on.

## Stop the background service

These steps are for the default Mac install, signed in as the user who
installed it. Use **Terminal.app**, outside Threadbear. You don't need sudo.

1. Save your work, including anything in Threadbear's terminals. Let running
   turns and updates finish. Check this yourself as the script can miss
   busy turns if Node or the runner's connection details are unavailable.
   If retiring the whole setup, revoke paired devices
   under Settings > Phone & browser and disconnect any services you no longer
   want before losing access. Turn off any agent plugins to unlink their
   skills. Quit Threadbear with Command-Q.
2. Run the following from a trusted copy of the checkout. Change the path if
   you cloned elsewhere. If the checkout is gone, use the manual steps below.

   ```sh
   bash "$HOME/threadbear/runner/scripts/install-runner.sh" --uninstall
   ```

   This asks macOS to unload the runner, removes its login plist and takes
   out Threadbear's own `~/.local/bin/tb` wrapper. It leaves the apps and
   your data in place. Let busy threads or an update finish and retry.
   If the script can't run, for example because the checkout or settings
   are damaged, use the manual steps. Avoid `--force`, which skips the
   busy check and can cut a turn short.
3. **Check even if the script says Removed.** Older copies could report
   success while the job was still loaded. A one-time updater can also
   rewrite the login file. Run all three checks.

   ```sh
   launchctl print "gui/$(id -u)/com.mikerosoft.threadbear.runner"
   launchctl print "gui/$(id -u)/com.mikerosoft.threadbear.runner.reinstall"
   ls -l "$HOME/Library/LaunchAgents/com.mikerosoft.threadbear.runner.plist"
   ```

   The first check should report it couldn't find the service. The second
   should say the same or show `state = not running` for a completed update.
   The last should say there's no such file. A permissions error leaves
   the result unknown. If a job is active or the file remains, follow the
   manual steps. A finished updater stays registered until logout. You can
   unload it now using the steps below. Keep the output private as it can
   include your environment.

### If the checkout is gone or the service is still there

Run the checks above first. Once your work has stopped, unload the runner
if the first check lists it.

```sh
launchctl bootout "gui/$(id -u)/com.mikerosoft.threadbear.runner"
```

If the second check lists a job, check its path. The one-time updater
uses a plist under `runner/reinstall` in the data folder. If you used that
label for a separate runner, handle it as an extra runner below first.
Let an update finish. It has no login entry. If desired, unload the
finished updater with
`launchctl bootout "gui/$(id -u)/com.mikerosoft.threadbear.runner.reinstall"`.

In Finder, use Go > Go to Folder to open `~/Library/LaunchAgents`. Move
only `com.mikerosoft.threadbear.runner.plist` to the Trash if present.
Repeat all three checks before removing other files.
If you installed extra runners with `--home` and `--label`, repeat the
uninstall with each original pair. Substitute that label in all three
checks, including the one ending in `.reinstall`.

## Check for remaining processes and chats

In Activity Monitor choose View > All Processes, Hierarchically. Look for
Threadbear Runner, its Node processes and agent CLIs. The desktop app also
runs terminal shells and can run web helpers. If a session is still locked,
check which app owns it and close it there. Avoid quitting unrelated Node,
Claude or Codex processes. After saving your work, logging out and back in
is another way to end remaining user sessions. Repeat the service checks.

Claude and Codex keep their own history. Use the provider's own session
controls for individual chats you want to remove. Don't delete shared
`~/.codex` or `~/.claude` folders, databases or locks.

## Choose what to keep

You can stop here and keep your files. For a full removal, first back up
your work and any data you might need. Keep the backup private. **Don't run
`scripts/remove-self-hosted-install.sh` on a working Mac.** It wipes a
test installation, including work and backend data.

- **Apps and permissions.** Revoke grants you gave Threadbear and Threadbear
  Runner in System Settings > Privacy & Security. Check Login Items &
  Extensions for anything you added. In `~/Applications`, move
  `Threadbear.app` and `Threadbear Runner.app` to the Trash. Check for an
  older `Threadbear GPUI.app`, copies in `/Applications` and hidden staged
  or previous copies such as `.Threadbear.app.next`, `.Threadbear.app.old`
  and `.Threadbear Runner.app.staged`. Check any custom `--runner-app` path
  (Command-Shift-period shows hidden files).
- **Your work.** `~/ThreadbearThreads` is the default working folder.
  `~/threadbear` is the usual clone. `~/threadbear-threads` holds Git
  worktrees such as `slot-1`. Check `git -C "$HOME/threadbear" worktree list`
  before moving the clone. Save edits, untracked files and local branches
  from all worktrees. Keep the clone with its worktrees until you're sure
  you have everything. Other projects and their worktrees belong to you.
- **Hooks and commands.** If keeping the clone, check its shared
  `.git/hooks` for `pre-push`, `pre-rebase` and `reference-transaction`.
  Only remove [Threadbear's copies](../scripts/git-hooks/install.sh)
  (second line `# threadbear-<hook> <number>`). Keep custom hooks.
  Check `~/.local/bin` for a remaining `tb` marked
  `Written by Threadbear (runner/scripts/link-tb.sh)` or an old
  `threadbear` link pointing into the clone. Leave other commands alone.
- **Plugin links.** If you couldn't turn plugins off, use
  `agent-plugins-links.json` in the data folder below to check
  `~/.claude/skills`, `~/.codex/skills` and `~/.config/opencode/skills`.
  Recent links point into `agent-plugins-snapshots`. Older links can point
  straight into a plugin listed in `agent-plugins.json` and may be missing
  from the list of links. Remove only links you can confirm Threadbear
  created. Keep the original skills.
- **Private data.** `~/Library/Application Support/Threadbear` holds
  threads, attachments, local accounts, secrets, runner releases, settings,
  memory and the optional web runtime. Before trashing it, review
  `memory-vault` and `vault-rules-kept` for rules to restore. If you approved
  global rules or synced memory, check `~/.claude/CLAUDE.md`,
  `~/.claude/rules`, `~/.claude/rule-topics` and Codex's `AGENTS.md` for
  changes to keep or restore from backup. Preserve your own instructions.
  Check beside the data folder for the hidden
  `~/Library/Application Support/.asked-Threadbear` folder. It can contain
  temporary answers to secret cards. After stopping the runner, remove
  that folder too if you're erasing local data. Don't share its contents.
- **Caches and logs.** Check `~/Library/Caches/Threadbear`,
  `~/Library/Logs/Threadbear` and the `threadbear-runner.log`,
  `threadbear-update.log` and `threadbear-desktop-update.log` files and
  their rotations in `~/Library/Logs`. Crash reports may remain in
  `~/Library/Logs/DiagnosticReports/threadbear-gpui-*.ips`. Look for
  `com.mikerosoft.threadbear.desktop` and the older `com.mikerosoft.threadbear`
  in `~/Library/Preferences` and `~/Library/Saved Application State`. On
  build machines, check `~/.cache/threadbear-check` and
  `~/.cache/threadbear-perf.lock*` only after all builds have stopped.
- **Shared tools.** Keep shared logins such as `~/.convex/config.json`.
  If you used Grok, review its `~/.grok/trusted_folders.toml` for folders
  you no longer want to trust.
- **Optional developer jobs.** Setup doesn't install these. If you separately
  installed `app.mikecann.threadbear-nightly-fuzz` or
  `app.mikecann.threadbear-nightly-mutation`, save your results first.
  Run the matching `scripts/nightly-fuzz.sh --uninstall` or
  `scripts/nightly-mutation.sh --uninstall` from the checkout on that
  test Mac. Both delete their working folders and results. Check each
  service and login plist as above using its own label.
- **Other machines and services.** Removing the Mac app leaves other
  runners, your GitHub fork and your Convex deployment in place.
  Check what still uses them before revoking access or retiring them. For
  Docker and Tailscale, follow [self-hosted backup and removal](self-hosting.md#backing-up-upgrading-taking-it-out).

See [what setup installs](on-your-mac.md#what-setup-and-install-add) and
[what runs in the background](on-your-mac.md#what-runs-in-the-background)
for optional components and the source behind each entry.

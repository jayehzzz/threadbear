# Installing Threadbear (for an agent)

You're an agent (Claude Code, Codex or similar) installing Threadbear on the
Mac you're running on, for the person you're working with. Follow these steps
in order. Stop and ask them at the points marked **Ask**; everything else you
can do yourself. `README.md` says what Threadbear is.

Before setup, tell them the Mac runner starts at login and keeps working
after they quit the app. It can start update threads on their Claude or Codex
login. Show them [how to stop it and uninstall](docs/uninstall-mac.md).

## 1. Check the Mac

Run these and fix what's missing before going on:

- `sw_vers -productVersion` and `uname -m`: macOS on `arm64` (Apple silicon).
- `xcode-select -p`: Xcode's command line tools. If it fails, run
  `xcode-select --install` and **Ask** them to click Install in the window
  it opens, then carry on. Full Xcode isn't needed, and the app's build
  fetches the exact Rust it needs itself (no rustup).
- `node -v`: 24 or newer. If not, install it with nvm
  (`nvm install 24 && nvm use 24`) or Homebrew (`brew install node@24`), and
  use that `node` for the rest.
- Claude Code (`~/.local/bin/claude` or `claude` on the PATH) or Codex
  (`codex`): one of them installed and logged in. You're probably running in
  one of them already.
- `launchctl print gui/$(id -u) >/dev/null && echo yes`: says `yes` when
  someone is logged in to the desktop. The runner only starts for a desktop
  login, so if it says nothing, **Ask** them to log in to the Mac's desktop.

## 2. Get the code

If you aren't in a copy of the repo already, fork it rather than cloning
it, so their changes have a home of their own and Mike's updates can still
come in:

```sh
cd ~ && gh repo fork mikecann/threadbear --clone
```

If `gh` isn't logged in (`gh auth status` fails, which an expired login
does too), run `gh auth login --web` and **Ask** them to approve it in the
browser. If they'd rather not use GitHub, a plain
`git clone https://github.com/mikecann/threadbear ~/threadbear` works too:
setup then makes Mike's repo their `upstream`, and they can fork later.
Work from `~/threadbear` from here on.

## 3. Run setup

Look first, without changing anything:

```sh
./threadbear setup --dry-run --yes
```

**Ask** them, in one message:

- whether this Mac is joining a Threadbear they already have on another Mac
  (then: the name of that Convex project),
- otherwise, what to call their new Convex project (default `threadbear`),
- and if the dry run said their Convex login has several teams, which team
  it goes in (pass it as `--team <slug>`).

Then run it, with their answers:

```sh
./threadbear setup --yes --project <name>
# joining an existing project instead:
./threadbear setup --yes --existing --project <name>
```

**Only if they ask to self-host** (keep their threads off Convex cloud):
say first that we recommend Convex cloud, and that self-hosting means no
phone notifications, the phone needing Tailscale on, nothing working while
this Mac sleeps, and share links only opening on their tailnet
(docs/self-hosting.md). If they still want it, check `docker info` works
(**Ask** them to install and start Docker Desktop or OrbStack if not) and
that `tailscale status` shows this Mac logged in (**Ask** them to install
and log in to Tailscale if not), to a tailnet of their own: setup puts the
backend on whichever tailnet that is, so **Ask** if it looks like their
work's. Then, in place of the commands above:

```sh
./threadbear setup --self-hosted --dry-run --yes
./threadbear setup --self-hosted --yes
```

No Convex login or team is needed. If it stops asking for HTTPS
certificates or MagicDNS, **Ask** them to turn those on in the Tailscale
admin console (DNS), then run it again.

**If they won't use the phone, or can't use Tailscale** (their work keeps
them on its own tailnet, and Tailscale only has one on at a time), add
`--local`: the same backend on this Mac's 127.0.0.1 only, with no
Tailscale at all. Say what that leaves out first: no iPhone app at all, no
second Mac, and the website and share links only open on this Mac. Don't
pick it for them because Tailscale is missing; ask which they want. Check
`docker info` as above, then:

```sh
./threadbear setup --self-hosted --local --dry-run --yes
./threadbear setup --self-hosted --local --yes
```

Running setup again later keeps it local. To move it onto a tailnet once
they have Tailscale, `./threadbear setup --self-hosted --tailnet`; their
threads stay.

**If their phone already reaches this Mac their own way** (a reverse
proxy such as Caddy or nginx, cloudflared, their own Tailscale or VPN),
`--url` and `--site-url` take the two https addresses their proxy answers
on, pointed at `127.0.0.1:13210` and `127.0.0.1:13211`, and setup leaves
Tailscale alone. **Ask** them for both addresses; don't make them up or set
up their proxy for them unless they ask. Check `docker info` as above, then:

```sh
./threadbear setup --self-hosted --url https://<their api address> --site-url https://<their site address> --dry-run --yes
./threadbear setup --self-hosted --url https://<their api address> --site-url https://<their site address> --yes
```

If it stops because an address doesn't reach the backend, it says which
one and from where (this Mac or inside Docker): pass that on, as it's
their proxy or DNS to fix.

If your own permission check refuses to run setup (Claude Code's auto mode
does: it's a script you've just downloaded), that's its job, so don't try to
get round it. **Ask** them to allow it, by running the command themselves
with `! ` in front or by adding a permission rule for `./threadbear setup`,
then carry on from what it printed.

New threads start in `~/ThreadbearThreads`, which setup makes (not
`~/Threadbear`: macOS ignores case, so that would be this repo's folder).
They can change it in the app's Settings, and pick a folder for each
thread as they start it.

The first run takes 30 to 45 minutes, most of it building the Mac app
(fetching the exact Rust the repo pins the first time), and needs about 5 GB free.
Tell them, so they can leave it running. Along the way:

- If they aren't logged in to Convex, it opens a Convex page in the browser
  and waits. **Ask** them to approve it (and to make a free account if they
  haven't got one).
- If their Convex login has several teams, it stops and lists them. **Ask**
  which one, and run it again with `--team <slug>`.
- Any other stop says what's wrong; fix it and run the same command again. It
  carries on from where it got to.

It opens the app once it's built (`~/Applications/Threadbear.app`) and
finishes with "Threadbear is set up." The app starts with a few setup cards:
their agents, where threads start, the phone, and a few things worth turning
on. **Ask** them to go through them.

Setup also puts `Threadbear Runner.app` in `~/Applications`. It's the small
program that runs the runner in the background; it isn't for opening. When
an agent in a thread first reads a protected folder (Desktop, Documents,
Downloads, iCloud or Dropbox), macOS asks whether to let "Threadbear Runner"
do that. Tell them that prompt is Threadbear's, so they can answer it.

## 4. The phone and the browser

Both happen in the app, in Settings (⌘,) › Phone & browser. **Ask** them to
open it there:

- "Show the code" shows a QR code to scan with the Threadbear iPhone or
  Android app. The Android one isn't on Google Play yet: docs/guide.md, "On
  Android", says how to install it from GitHub.
- "Open signed in" opens their Threadbear website in their browser, signed in.
- The same tab lists what's paired, each with Revoke.

The terminal scripts still work when there's no app window to hand
(`npm run web:sign-in`, and `swift ios/scripts/pair-qr.swift --prod --url
<the URL setup printed>`), but never show or print a pairing link or token
yourself: it can run their agents.

## 5. Tell them it's done

Say what was set up (their Convex project and its URL, where the app is), and
that the runner and app update themselves when their `main` changes. Also say,
in a line, that full sync is off: it would let their phone, the website and other
machines show tool output and diffs too, and `tb settings full on` turns it on.

## Another Mac (optional)

Running Threadbear on several machines is supported, for example a laptop and a
Mac mini that's always on. Each runs its own threads in its own folders, and
project files aren't copied between them. To add a Mac, follow this file on it
and say yes to joining (`setup --existing`), then on the first Mac run
`tb runner add <name> --ssh <user>@<that Mac>.local` and `tb restart` on the new
one; setup prints the exact command at the end. The new Mac needs Remote Login
on (System Settings > General > Sharing > Remote Login; setup says if it's off),
and the first Mac has to reach it by ssh without a password or a question, as
`tb runner add` can't answer either: run `ssh -o ForwardAgent=no -o
ClearAllForwardings=yes -o ForwardX11=no <user>@<that Mac>.local` once by hand and say yes to its host key only if the
fingerprint matches the new Mac's own (`ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` there), and run `ssh-copy-id -o
ClearAllForwardings=yes <user>@<that Mac>.local` if it asks for a password.
Setup prints both with the right names filled in. (With no
ssh between them, `--out <file> --id <runnerId>` writes the key to a file, which
goes in the new Mac's `secrets/convex-key`.) Only the first Mac's app lists every
machine's threads, so that's best as the Mac they sit at; the phone and website
show them all. The guide's "If you run Threadbear on more than one Mac" has the
rest, and `docs/setup-and-updates.md`, "A Mac nobody sits at", covers one left on
its own.

## 6. A runner on Linux (optional)

Once Threadbear works on the Mac, a Linux server can be a second, always-on
runner, like a second Mac: its threads show in the Mac app's sidebar and on
the phone, and the composer's machine chip starts threads there. It runs the
runner only, no app. Ubuntu 24.04 on x86_64 is what's been tried, on a
Hetzner cloud server with 8 GB. Do this as an ordinary user with sudo, not root.
Threads on it are opened and steered from the Mac through Convex, so nothing connects to it directly.

1. **Packages:** `sudo apt-get install -y git build-essential imagemagick
   librsvg2-bin bubblewrap jq lsof rsync` (ImageMagick and rsvg-convert stand in for
   macOS's sips and Quick Look when pictures are converted, rsvg-convert
   alone drawing SVGs; Codex's sandbox
   wants bubblewrap; lsof checks who's on the other end of a handover's
   socket, and minimal images leave it out; rsync is needed by the installation
   checks). zsh isn't needed: patch
   commands run in the account's own shell, else bash. Set the account's full name, which agents are told:
   `sudo chfn -f "Their Name" $USER`. And a git identity, as on any machine
   that commits: `git config --global user.name` and `user.email`.
2. **Node 24 or newer**, from nvm (`nvm install 24`), your package manager or
   nodejs.org. The scripts take the `node` on PATH, else nvm's newest, so an
   ssh session without nvm on its PATH still finds it; `--node` on the install
   script, or `THREADBEAR_NODE`, picks one yourself.
3. **The CLIs, logged in on this server:** Claude Code with its native
   installer (`curl -fsSL https://claude.ai/install.sh | bash`, which puts
   it in `~/.local/bin/claude`, where the runner looks), then
   `claude auth login`; Codex with `npm i -g @openai/codex`, then
   `codex login --device-auth`. Both print a link for them to open in their
   own browser. Never copy credentials over from the Mac.
4. **Tailscale (optional):** install it and `sudo tailscale up --hostname=<name>`, and
   **Ask** them to open the link it prints. Once it's on their tailnet, close
   the server's public SSH port in the cloud's firewall and use the tailnet
   name instead.
5. **The code:** clone their fork to `~/dev/me/threadbear` (any folder
   works) and, in `runner/`, `npm ci`.
6. **Join their backend:** make `~/Library/Application Support/Threadbear`
   here (the folders keep their macOS names on Linux, so every path in these
   docs is the same). Write `runner.json` there: `port` 8797, `defaults` with
   `cwd` (the work folder, which must exist) and `permissionMode` `"auto"`, as
   setup gives a new Mac (threads that name no mode start on Auto), and
   `sync.name` (what the sidebar calls this machine). Then, on the first Mac,
   run `tb runner add <name> --ssh <user@server>`. It writes the backend URL,
   a runner id and a separate runner key to this server. Add `sync.full`
   `true` to send this server's tool output to Convex too, so the Mac, the phone
   and the website can show it even when this server's off; a runner key's machine
   is never asked about it. Never copy the Mac's
   main key or deploy key.
7. **Install:** `runner/scripts/install-runner.sh`. On Linux it writes a
   systemd user service, `~/.config/systemd/user/com.mikerosoft.threadbear.runner.service`,
   in place of the LaunchAgent. Turn on lingering once, or it stops when
   nobody is logged in: `sudo loginctl enable-linger $USER`.
8. **Updates:** the runner follows its checkout's `main` like the Mac's
   does, so keep that checkout pulling theirs: a systemd user timer that runs
   `git -C <checkout> pull --ff-only` every few minutes.

What's left out on Linux: everything that needs a Mac, such as the iOS
simulator, Xcode, BrowserBear, ComputerCub and noticing dialogs on the screen.
Threads that need those belong on the Mac.

## 7. A runner on Windows (optional, new)

A Windows 10 or 11 PC can be a runner too, natively, with no WSL
(docs/gpui-port/runner-windows-plan.md). It's new, so expect rough edges:
patches run only when clicked, and the Mac-only
tools are off. Do this as the person who'll use it, in PowerShell, with no
admin rights needed.

1. **Git for Windows** from https://git-scm.com/download/win (its bash runs
   patch actions, checks and `tb land`, and it's what Claude Code's Bash
   tool uses). **Node 24 or newer** from nodejs.org (the zip, unpacked
   somewhere of yours such as `%LOCALAPPDATA%\Programs\node`, needs no admin).
2. **Claude Code** with its native installer (`irm https://claude.ai/install.ps1 | iex`,
   which puts it in `%USERPROFILE%\.local\bin\claude.exe`, where the runner
   looks), then `claude auth login`.
3. **The code:** clone their fork (any folder) and, in `runner\`, `npm ci`.
4. **Join their backend** as in section 6, step 6, with the data folder
   `%LOCALAPPDATA%\Threadbear` (not the Mac's names: on Windows it's there).
5. **Install:** `node scripts\install-windows.mjs` in `runner\`, with the
   Node from step 1 (`--dry-run` says what it will do). It builds the first
   release, registers a Scheduled Task for this user in Task Scheduler's
   Threadbear folder that starts the runner at logon with no window, puts
   `tb` on the user's PATH and waits until the runner is up. The runner then
   follows its checkout's `main` and builds its own releases, as on a Mac,
   so keep that checkout pulling theirs. `--uninstall` takes it off again.

The desktop app (the GPUI build for Windows) finds this runner by itself.

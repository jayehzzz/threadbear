#!/bin/bash
# Claude Code and gh for a personal cloud runner, on its disk so they outlive
# a stop (docs/cloud-runner.md, "Tools"). The Node image has git; the runner
# installs its own Codex and keeps both CLIs up to date (updates/manager.ts).
# Each is fetched to a temporary file, checked, then moved into place, so a
# boot cut short leaves nothing half made and the next one tries again.
set -euo pipefail
bin="$HOME/.local/bin"
mkdir -p "$bin"
# What a boot cut short left: only one of these runs at a time.
rm -rf -- "$HOME"/.local/tools.*
tmp=$(mktemp -d "$HOME/.local/tools.XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
case $(uname -m) in
  x86_64) claude_arch=linux-x64 gh_arch=amd64 gh_sha=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;;
  aarch64 | arm64) claude_arch=linux-arm64 gh_arch=arm64 gh_sha=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;;
  *) echo "No Claude Code or gh for $(uname -m)"; exit 1 ;;
esac
gh_version=2.108.0
fetch() { curl -fsSL --proto =https --proto-redir =https --retry 2 --max-time 240 "$@"; }

# As Claude Code's own installer lays it out, so its updates carry on from here.
claude() {
  local base=https://downloads.claude.ai/claude-code-releases version sum
  version=$(fetch "$base/latest")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Unexpected Claude Code version"; return 1; }
  sum=$(fetch "$base/$version/manifest.json" | node -e '
    const m = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    process.stdout.write(String(m.platforms[process.argv[1]].checksum));' "$claude_arch") || return 1
  [[ $sum =~ ^[a-f0-9]{64}$ ]] || { echo "Unexpected Claude Code checksum"; return 1; }
  fetch -o "$tmp/claude" "$base/$version/$claude_arch/claude" || return 1
  echo "$sum  $tmp/claude" | sha256sum -c --quiet - || return 1
  chmod 755 "$tmp/claude"
  mkdir -p "$HOME/.local/share/claude/versions"
  mv "$tmp/claude" "$HOME/.local/share/claude/versions/$version"
  ln -s "$HOME/.local/share/claude/versions/$version" "$tmp/claude-link"
  mv -T "$tmp/claude-link" "$bin/claude"
}

gh() {
  local name="gh_${gh_version}_linux_$gh_arch"
  fetch -o "$tmp/gh.tar.gz" "https://github.com/cli/cli/releases/download/v$gh_version/$name.tar.gz" || return 1
  echo "$gh_sha  $tmp/gh.tar.gz" | sha256sum -c --quiet - || return 1
  tar -xzf "$tmp/gh.tar.gz" -C "$tmp" "$name/bin/gh" || return 1
  mv "$tmp/$name/bin/gh" "$bin/gh"
}

failed=0
for tool in claude gh; do
  # -x follows the link: one left pointing at nothing is fetched again.
  [[ -x $bin/$tool ]] || "$tool" || { echo "Couldn't install $tool"; failed=1; }
done
exit "$failed"

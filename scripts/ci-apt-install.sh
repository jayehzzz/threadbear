#!/usr/bin/env bash
# Installs Ubuntu packages on a CI runner: scripts/ci-apt-install.sh <pkg>...
# Ubuntu's mirror sometimes stalls for half an hour or more (23 Nov, 3 Dec), so
# the network parts of each try get a timeout and a stalled one is retried. Only
# the download is timed: killing dpkg mid-setup (24 Nov) left it broken for every
# retry, so each try first finishes whatever a killed one left. A slow mirror
# stays slow (8 Dec: us-east-1.ec2 trickled for every try), so tries 2 and 3
# move the runner's mirror list to other mirrors; what already came down is kept.
# A source the image adds besides Ubuntu's can refuse (11 Dec: packages.microsoft.com
# answered 403), and that fails apt-get update though Ubuntu's lists came down,
# so update's own failure doesn't end the try: a missing package fails install.
set -u
mirrors=/etc/apt/apt-mirrors.txt
fallbacks=("http://archive.ubuntu.com/ubuntu/" "http://azure.archive.ubuntu.com/ubuntu/")
apt_opts=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)
for try in 1 2 3; do
  sudo dpkg --configure -a || true
  if [ "$try" -gt 1 ] && [ -f "$mirrors" ]; then
    next=${fallbacks[$((try - 2))]}
    echo "Switching apt to $next"
    printf '%s\n' "$next" | sudo tee "$mirrors" >/dev/null
  fi
  timeout 120 sudo apt-get "${apt_opts[@]}" update -q || echo "apt-get update failed or stalled; trying the install anyway"
  if timeout 300 sudo apt-get "${apt_opts[@]}" install -y -q --download-only "$@" \
    && sudo apt-get "${apt_opts[@]}" install -y -q "$@"; then
    exit 0
  fi
  echo "Installing $* failed or stalled (try $try of 3), retrying"
  sleep 5
done
exit 1

#!/usr/bin/env bash
# Installs Ubuntu packages on a CI runner: scripts/ci-apt-install.sh <pkg>...
# Ubuntu's mirror sometimes stalls for half an hour or more (23 Nov, 3 Dec), so
# the network parts of each try get a timeout and a stalled one is retried. Only
# the download is timed: killing dpkg mid-setup (24 Nov) left it broken for every
# retry, so each try first finishes whatever a killed one left.
set -u
apt_opts=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)
for try in 1 2 3; do
  sudo dpkg --configure -a || true
  if timeout 240 sudo apt-get "${apt_opts[@]}" update -q \
    && timeout 360 sudo apt-get "${apt_opts[@]}" install -y -q --download-only "$@" \
    && sudo apt-get "${apt_opts[@]}" install -y -q "$@"; then
    exit 0
  fi
  echo "Installing $* failed or stalled (try $try of 3), retrying"
  sleep 15
done
exit 1

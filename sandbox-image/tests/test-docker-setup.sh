#!/bin/bash
# Checks how assets/hooks/docker-setup.sh picks the directory for Docker's
# data. The hook is sourced, so dockerd does not start. Fixture mountinfo
# lines stand in for /proc/self/mountinfo. Only GNU stat matches the image,
# so other stats skip.

set -euo pipefail

bundle_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091  # the hook is checked on its own
source "$bundle_dir/assets/hooks/docker-setup.sh"
set +e

if ! stat --version 2>/dev/null | grep -q 'GNU coreutils'; then
  echo "test-docker-setup: skipped (needs GNU stat, as in the image)"
  exit 0
fi

# The hook refuses an upper dir on overlayfs, and /tmp in a container is on
# overlayfs, so keep the fixtures on tmpfs where there is one.
work="$(mktemp -d -p /dev/shm 2>/dev/null || mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
  echo "test-docker-setup: $1" >&2
  failures=$((failures + 1))
}

# The root of a smolvm machine: an overlay whose upper dir is on the storage
# disk.
smol_root() {
  echo "98 78 0:36 / / rw,relatime - overlay none rw,lowerdir+=/storage/layers/a,lowerdir+=/storage/layers/b,upperdir=$1,workdir=/storage/overlays/persistent-rig/work,index=off,uuid=on"
}
proc_line="99 98 0:39 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw"
tmp_line="108 98 254:0 /overlays/persistent-rig/tmp /tmp rw,nosuid,nodev,noatime - ext4 /dev/vda rw"

actual="$(printf '%s\n' "$(smol_root /storage/overlays/persistent-rig/upper)" "$proc_line" "$tmp_line" | root_overlay_upperdir)"
[[ "$actual" == /storage/overlays/persistent-rig/upper ]] \
  || fail "smolvm root: want the upper dir, got '$actual'"

if printf '%s\n' "98 1 254:0 / / rw - ext4 /dev/vda rw" "$proc_line" | root_overlay_upperdir >/dev/null; then
  fail "ext4 root: want no upper dir"
fi

# Only the last mount at / is visible, so a later one hides the overlay.
if printf '%s\n' "$(smol_root /storage/upper)" "120 98 254:0 / / rw - ext4 /dev/vda rw" | root_overlay_upperdir >/dev/null; then
  fail "ext4 mounted over an overlay root: want no upper dir"
fi

# Optional fields come before the separator.
actual="$(echo "98 78 0:36 / / rw shared:1 master:2 - overlay none rw,upperdir=/u,workdir=/w" | root_overlay_upperdir)"
[[ "$actual" == /u ]] || fail "optional fields: want /u, got '$actual'"

upper="$work/overlays/persistent-rig/upper"
mkdir -p "$upper"
smol_root "$upper" > "$work/mountinfo-smol"
actual="$(docker_data_dir "$work/mountinfo-smol")"
[[ "$actual" == "$work/overlays/persistent-rig/amika-docker" ]] \
  || fail "visible upper dir: want amika-docker beside it, got '$actual'"

# A nested Docker container names an upper dir on its host, not in its own
# mount namespace.
smol_root "$work/host-only/diff" > "$work/mountinfo-nested"
if docker_data_dir "$work/mountinfo-nested" >/dev/null; then
  fail "upper dir not visible: want no data dir"
fi

if [[ "$failures" -gt 0 ]]; then
  exit 1
fi
echo "test-docker-setup: ok"

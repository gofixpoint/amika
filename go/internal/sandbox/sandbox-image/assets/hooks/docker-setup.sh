#!/bin/bash

# docker-setup.sh starts the Docker daemon inside a DinD container.
# Called from pre-setup.sh when /usr/local/etc/amika/dind-enabled exists.

set -euo pipefail

DOCKERD_LOG="/var/log/amikad/dockerd.log"
DOCKERD_PID_FILE="/run/amikad/dockerd.pid"
DOCKER_READY_TIMEOUT=30
DOCKER_ROOT="/var/lib/docker"

main() {
  remove_stale_pidfiles
  move_docker_root_off_overlayfs
  start_dockerd
}

# A persistent-sandbox snapshot can capture the Docker and containerd pidfiles
# while the daemons are running. On a fresh boot from that snapshot neither is
# running, but the pidfiles survive pointing at PIDs that are no longer theirs
# (often reused by another process). Remove stale pidfiles before startup.
remove_stale_pidfiles() {
  if [ -f /var/run/docker.pid ] && ! pgrep -x dockerd >/dev/null 2>&1; then
    rm -f /var/run/docker.pid
  fi
  if [ -f /run/docker/containerd/containerd.pid ] && ! pgrep -x containerd >/dev/null 2>&1; then
    rm -f /run/docker/containerd/containerd.pid
  fi
}

# overlay2 cannot use overlayfs as its upper layer. When the rig's root is an
# overlay with nothing mounted at /var/lib/docker, dockerd falls back to vfs.
# vfs stores a full copy of every layer, so a few GB of images fill a 20 GB
# disk. smolvm rigs are this case: the container root is an overlay, and its
# upper dir is on the machine's ext4 storage disk, which the guest also sees
# at /storage. Bind-mount a directory beside that upper dir at /var/lib/docker
# so dockerd gets overlay2 on the same disk. Runtimes that hide the upper dir
# (a nested Docker container) keep vfs.
#
# smolvm packs never carry the storage disk outside the root overlay, so a
# snapshot of such a rig carries no Docker images, containers or volumes. A
# rig made from it pulls its images again.
move_docker_root_off_overlayfs() {
  local data_dir
  mkdir -p "$DOCKER_ROOT"
  if mountpoint -q "$DOCKER_ROOT"; then
    return
  fi
  if [[ "$(stat -f -c %T "$DOCKER_ROOT")" != overlayfs ]]; then
    return
  fi
  if ! data_dir="$(docker_data_dir /proc/self/mountinfo)"; then
    return
  fi
  # Data that an earlier boot wrote on overlayfs stays in use: a bind mount
  # over it would hide the rig's images and containers.
  if [[ -n "$(ls -A "$DOCKER_ROOT")" ]]; then
    echo "Keeping existing Docker data in $DOCKER_ROOT on overlayfs (vfs)." >&2
    return
  fi
  mkdir -p "$data_dir"
  if ! mount --bind "$data_dir" "$DOCKER_ROOT"; then
    echo "WARNING: could not bind $data_dir at $DOCKER_ROOT; Docker uses vfs" >&2
  fi
}

# Print the directory to keep Docker's data in: `amika-docker` beside the
# root overlay's upper dir, when that upper dir is visible here and is not
# itself on overlayfs. Fail when there is no such directory.
docker_data_dir() {
  local mountinfo="$1" upper
  upper="$(root_overlay_upperdir < "$mountinfo")" || return 1
  [[ -d "$upper" ]] || return 1
  [[ "$(stat -f -c %T "$upper")" != overlayfs ]] || return 1
  echo "$(dirname "$upper")/amika-docker"
}

# Read /proc/<pid>/mountinfo on stdin and print the upperdir of the overlay
# mounted at /. The last mount at / is the visible one. Fail when / is not an
# overlay or its options name no upperdir.
root_overlay_upperdir() {
  awk '
    $5 == "/" {
      for (i = 7; $i != "-"; i++) {}
      upper = ""
      if ($(i + 1) != "overlay") next
      n = split($(i + 3), opts, ",")
      for (j = 1; j <= n; j++) {
        if (opts[j] ~ /^upperdir=/) upper = substr(opts[j], 10)
      }
    }
    END {
      if (upper == "") exit 1
      print upper
    }
  '
}

start_dockerd() {
  local elapsed=0
  setsid dockerd > "$DOCKERD_LOG" 2>&1 &
  echo "$!" > "$DOCKERD_PID_FILE"

  until docker info > /dev/null 2>&1; do
    if [ "$elapsed" -ge "$DOCKER_READY_TIMEOUT" ]; then
      echo "ERROR: dockerd did not become ready within ${DOCKER_READY_TIMEOUT}s" >&2
      echo "  Check $DOCKERD_LOG for details." >&2
      exit 1
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done

  echo "dockerd is ready (took ${elapsed}s)."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi

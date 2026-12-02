#!/bin/bash
# Adds the Docker-in-Docker runtime and marks the image for daemon startup.

set -euo pipefail

: "${DOCKER_VERSION:?DOCKER_VERSION must be set}"
: "${BUILDX_VERSION:?BUILDX_VERSION must be set}"

case "$(uname -m)" in
  x86_64) release_arch="x86_64"; buildx_arch="amd64" ;;
  aarch64) release_arch="aarch64"; buildx_arch="arm64" ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends iptables uidmap

temporary_dir="$(mktemp -d)"
trap 'rm -rf "$temporary_dir"' EXIT
curl -fsSL \
  "https://download.docker.com/linux/static/stable/${release_arch}/docker-${DOCKER_VERSION}.tgz" \
  -o "$temporary_dir/docker.tgz"
tar -xzf "$temporary_dir/docker.tgz" -C "$temporary_dir"
install -m 0755 "$temporary_dir"/docker/* /usr/local/bin/

curl -fsSL \
  "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-${buildx_arch}" \
  -o "$temporary_dir/docker-buildx"
install -D -m 0755 "$temporary_dir/docker-buildx" \
  /usr/local/lib/docker/cli-plugins/docker-buildx

# Docker 29 stores images in containerd's overlayfs snapshotter by default,
# which cannot mount when /var/lib/docker itself sits on overlayfs (a nested
# container with no volume there) and, unlike the overlay2 graph driver, does
# not fall back to vfs. Keep the graph drivers so Docker starts everywhere it
# did on 28.x: overlay2 on a real filesystem, vfs on overlayfs. vfs is a last
# resort, not a target: it copies every layer in full. docker-setup.sh moves
# /var/lib/docker onto the rig's disk where the runtime exposes one (smolvm),
# so only a nested container with no volume at /var/lib/docker still gets vfs.
install -D -m 0644 /dev/stdin /etc/docker/daemon.json <<'JSON'
{"features": {"containerd-snapshotter": false}}
JSON

getent group docker >/dev/null || groupadd docker
usermod -aG docker amika
touch /usr/local/etc/amika/dind-enabled

rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

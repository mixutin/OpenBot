#!/bin/sh
# Build the OpenBot agent runtime image locally.
# Usage: runtime/build.sh [extra docker build args], e.g.
#   runtime/build.sh --build-arg CLAUDE_CODE_VERSION=2.1.337
#   IMAGE=openbot/agent-runtime:dev runtime/build.sh
set -eu

IMAGE=${IMAGE:-openbot/agent-runtime:latest}
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed. Install Docker Engine or Docker Desktop, then run this again." >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker is installed but not running (or you don't have access to it). Start Docker and try again." >&2
  exit 1
fi

echo "Building $IMAGE from $DIR"
docker build -t "$IMAGE" "$@" "$DIR"
echo "Built $IMAGE"

#!/usr/bin/env bash
# Build the Preview wheel: web app first, then the Python package that carries it.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
"$root/scripts/build-web.sh"
cd "$root/launcher"
rm -rf dist
uv build --wheel
ls -lh dist

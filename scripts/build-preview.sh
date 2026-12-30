#!/usr/bin/env bash
# Build the Preview wheel: the web app and the scriptable commands first, then
# the Python package that carries them.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
"$root/scripts/build-web.sh"
"$root/scripts/build-cli.sh"
cd "$root/launcher"
rm -rf dist
uv build --wheel
ls -lh dist

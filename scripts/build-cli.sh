#!/usr/bin/env bash
# Bundle the scriptable commands (packages/cli, with the analysis library
# compiled in) into the one file the launcher runs with node:
# launcher/src/trajectory_review/analysis_cli.mjs
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
# The bundle is made of both packages' sources, so both need their dependencies.
for package in analysis cli; do
  if [ ! -d "$root/packages/$package/node_modules" ]; then
    (cd "$root/packages/$package" && npm ci)
  fi
done
cd "$root/packages/cli"
node build.mjs "$root/launcher/src/trajectory_review/analysis_cli.mjs"

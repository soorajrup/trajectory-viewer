#!/usr/bin/env bash
# Build the web app and place it where the launcher serves it from.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/viewer"
npm run build
rm -rf "$root/launcher/src/trajectory_review/static"
cp -R build/client "$root/launcher/src/trajectory_review/static"
echo "Web app copied to launcher/src/trajectory_review/static"

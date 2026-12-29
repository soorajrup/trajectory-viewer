#!/usr/bin/env bash
# Does the launcher still work against Harbor's newest release?
#
# The launcher pins Harbor to one release series because it calls an internal
# function of Harbor's (harbor.viewer.create_app). This check installs the
# newest Harbor into a throwaway environment and runs the launcher's tests and
# the fixture-job generator against it. A failure means the pin must not be
# raised until the launcher (and the forked web app) are updated.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

uv venv --quiet --python 3.12 "$work/venv"
uv pip install --quiet --python "$work/venv/bin/python" harbor pytest httpx
latest="$("$work/venv/bin/python" -c 'from importlib.metadata import version; print(version("harbor"))')"
pinned="$(sed -n 's/^HARBOR_SERIES = "\(.*\)"/\1/p' "$root/launcher/src/trajectory_review/__init__.py")"
echo "Newest Harbor: $latest   Pinned series: $pinned.x"

PYTHONPATH="$root/launcher/src" "$work/venv/bin/python" -m pytest -q "$root/launcher/tests"
PYTHONPATH="$root/launcher/src" "$work/venv/bin/python" "$root/e2e/make_fixture_job.py" "$work/jobs" >/dev/null
echo "OK: launcher tests and fixture job pass against Harbor $latest"
case "$latest" in
  "$pinned".*) ;;
  *) echo "NOTE: Harbor $latest is outside the pinned series $pinned.x. Raising the pin also means re-forking viewer/ at that release." ;;
esac

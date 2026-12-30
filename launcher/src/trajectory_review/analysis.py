"""`trajectory-review failures|flags|files|triage|diff|search`: results for scripts.

The review app works its results out in the browser, with an analysis library
written in TypeScript. These commands give the same results on the command
line by running that same library with Node.js: one bundled file,
``analysis_cli.mjs``, built by scripts/build-cli.sh and shipped in the wheel.
Nothing is worked out in Python, so a command and the app cannot disagree.

This module only finds Node.js, checks that it is new enough, and hands over:
the arguments, standard input and output, and the exit status pass straight
through. The review app itself does not use Node.js.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from . import __version__

# Words that, as the first argument, mean one of these commands instead of a
# folder to review. A folder with one of these names can still be reviewed as
# ./search.
COMMANDS = ("failures", "flags", "files", "triage", "diff", "search")

BUNDLE = Path(__file__).parent / "analysis_cli.mjs"
MIN_NODE = 18

# The commands themselves end with 0 (read), 1 (something unreadable) or 2
# (usage). This one says the command could not be started at all.
EXIT_CANNOT_RUN = 3

NEEDS_NODE = (
    f"The failures, flags, files, triage, diff and search commands need Node.js {MIN_NODE} or newer "
    "(https://nodejs.org). The review app itself does not: `trajectory-review <folder>` works without it."
)


class CannotRun(Exception):
    """A problem the person can fix; the message says how."""


def node_major(node: str) -> int | None:
    """The major version of the Node.js at ``node``, or None when it does not say."""
    try:
        answer = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    found = re.match(r"v?(\d+)\.", answer.stdout.strip())
    return int(found.group(1)) if found and answer.returncode == 0 else None


def find_node() -> str:
    """Node.js from PATH, checked to be new enough."""
    node = shutil.which("node")
    if node is None:
        raise CannotRun(f"Node.js was not found on this machine. {NEEDS_NODE}")
    major = node_major(node)
    if major is None:
        raise CannotRun(f"{node} did not report a version. {NEEDS_NODE}")
    if major < MIN_NODE:
        raise CannotRun(f"Found Node.js {major} at {node}, which is too old. {NEEDS_NODE}")
    return node


def main(argv: list[str]) -> int:
    """Run one of the commands; ``argv`` starts with its name."""
    try:
        if not BUNDLE.is_file():
            raise CannotRun(
                f"The commands are missing from this build ({BUNDLE}). Rebuild it with scripts/build-preview.sh."
            )
        node = find_node()
    except CannotRun as problem:
        print(f"trajectory-review: {problem}", file=sys.stderr)
        return EXIT_CANNOT_RUN

    # Output printed before the hand-over must not arrive after the command's own.
    sys.stdout.flush()
    sys.stderr.flush()
    environment = {**os.environ, "TRAJECTORY_REVIEW_VERSION": __version__}
    try:
        status = subprocess.call([node, str(BUNDLE), *argv], env=environment)
    except KeyboardInterrupt:
        return 130
    except OSError as error:
        print(f"trajectory-review: Node.js could not be started ({error}). {NEEDS_NODE}", file=sys.stderr)
        return EXIT_CANNOT_RUN
    # A command stopped by a signal reports it the way a shell does.
    return status if status >= 0 else 128 - status

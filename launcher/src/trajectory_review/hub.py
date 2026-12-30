"""`trajectory-review fetch`: turn a Harbor Hub link into files on this machine.

Harbor Hub shows trials in the browser. To review one with this tool it has to
be a folder on disk, and Harbor's own command line does that download. This
command reads the kind of thing (a trial or a whole job) and its id out of a
Hub address, runs Harbor's download for it, and then opens the review on the
result.

This is the one part of the local tool that contacts the network, and only
when asked: it talks to Harbor Hub through Harbor's own client, with the
sign-in Harbor already holds on this machine. The review server it starts
afterwards stays offline.
"""

from __future__ import annotations

import argparse
import re
import shlex
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_TRIAL_IN_URL = re.compile(rf"/trials/({UUID})(?:[/?#]|$)")
_JOB_IN_URL = re.compile(rf"/jobs/({UUID})(?:[/?#]|$)")
_BARE = re.compile(rf"^{UUID}$")


class FetchError(Exception):
    """A problem the person can fix; the message says how."""


@dataclass(frozen=True)
class HubTarget:
    kind: str  # "trial" or "job"
    id: str


def parse_target(text: str, *, as_job: bool = False) -> HubTarget:
    """What a Hub address, or a bare id, points at.

    A trial page's address holds both a job id and a trial id; the trial wins,
    because that is the page the person was looking at. A bare id is taken as a
    trial unless ``as_job`` says otherwise: nothing in an id tells the two apart.
    """
    value = text.strip()
    if _BARE.match(value):
        return HubTarget("job" if as_job else "trial", value.lower())
    trial = _TRIAL_IN_URL.search(value)
    if trial and not as_job:
        return HubTarget("trial", trial.group(1).lower())
    job = _JOB_IN_URL.search(value)
    if job:
        return HubTarget("job", job.group(1).lower())
    if trial:
        raise FetchError(
            "That address is a trial page and holds no job id. Leave out --job to fetch the trial, "
            "or open the job's own page on Harbor Hub and copy that address."
        )
    raise FetchError(
        "That is not a Harbor Hub trial or job. Open the trial (or the job) on "
        "hub.harborframework.com and copy the address from the browser: it looks like "
        ".../jobs/<job id>/trials/<trial id>. A bare id works too."
    )


def harbor_command() -> list[str]:
    """Harbor's command line from the same environment this tool runs in."""
    beside = Path(sys.executable).parent / "harbor"
    if beside.is_file():
        return [str(beside)]
    found = shutil.which("harbor")
    if found:
        return [found]
    raise FetchError(
        "Harbor's command line was not found. Run this tool with "
        "`uvx --from <wheel> trajectory-review ...`, which installs it."
    )


def download_command(target: HubTarget, out: Path) -> list[str]:
    return [*harbor_command(), "hub", target.kind, "download", target.id, "--output-dir", str(out)]


def default_output(target: HubTarget) -> Path:
    # Harbor's own defaults: ./trials for one trial, ./jobs for a job.
    return Path("trials" if target.kind == "trial" else "jobs")


def newest_child(folder: Path, before: set[str]) -> Path | None:
    """The folder a download just created inside ``folder``."""
    if not folder.is_dir():
        return None
    fresh = [d for d in folder.iterdir() if d.is_dir() and d.name not in before]
    if not fresh:
        return None
    return max(fresh, key=lambda d: d.stat().st_mtime)


def fetch(target: HubTarget, out: Path, *, overwrite: bool = False) -> Path:
    """Download ``target`` into ``out`` and return the folder that now holds it."""
    out.mkdir(parents=True, exist_ok=True)
    before = {d.name for d in out.iterdir() if d.is_dir()}
    command = download_command(target, out)
    if overwrite:
        command.append("--overwrite")
    print(f"Downloading the {target.kind} from Harbor Hub with Harbor's own command line:")
    print("  " + " ".join(command), flush=True)
    done = subprocess.run(command, capture_output=True, text=True)
    output = (done.stdout or "") + (done.stderr or "")
    if done.returncode != 0:
        lowered = output.lower()
        if "auth" in lowered or "401" in lowered or "403" in lowered or "log in" in lowered or "login" in lowered:
            raise FetchError(
                "Harbor Hub refused the download. If the trial is private, sign in first with "
                "`trajectory-review fetch --login` (it runs `harbor auth login`), then try again.\n"
                + output.strip()[-600:]
            )
        if "exist" in lowered and not overwrite:
            raise FetchError(
                "That trial or job is already in the output folder. Open it with "
                f"`trajectory-review {shlex.quote(str(out.resolve()))}`, or pass --overwrite to download it again.\n"
                + output.strip()[-400:]
            )
        raise FetchError("Harbor's download failed:\n" + output.strip()[-800:])
    created = newest_child(out, before)
    # With --overwrite the folder existed before; name it from Harbor's own message.
    if created is None:
        named = re.search(r"→\s*(\S.*?)\s*$", output, re.MULTILINE)
        if named and Path(named.group(1)).is_dir():
            created = Path(named.group(1))
    if created is None:
        raise FetchError(
            f"Harbor reported success but no new folder appeared in {out}.\n" + output.strip()[-400:]
        )
    return created


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="trajectory-review fetch",
        description=(
            "Download a trial or a whole job from Harbor Hub and open it for review. "
            "Copy the address of the trial's (or job's) page on hub.harborframework.com. "
            "The download is done by Harbor's own command line (`harbor hub trial download` or "
            "`harbor hub job download`), with the sign-in Harbor holds on this computer. "
            "This command contacts Harbor Hub; the review it opens afterwards does not contact the network."
        ),
        epilog="`trajectory-review guide` explains where the files land and what the app shows from each.",
    )
    parser.add_argument("address", nargs="?", help="a Harbor Hub trial or job address, or a bare id")
    parser.add_argument("--job", action="store_true", help="fetch the whole job the address belongs to")
    parser.add_argument("-o", "--output-dir", help="where to put it (default: ./trials for a trial, ./jobs for a job)")
    parser.add_argument("--overwrite", action="store_true", help="download again over an existing copy")
    parser.add_argument("--no-review", action="store_true", help="only download; do not open the review")
    parser.add_argument("--login", action="store_true", help="sign in to Harbor Hub first (runs `harbor auth login`)")
    parser.add_argument("--port", default="8090-8099", help="port or range for the review (default: 8090-8099)")
    parser.add_argument("--no-open", action="store_true", help="do not open the browser")
    args = parser.parse_args(argv)

    try:
        if args.login:
            code = subprocess.run([*harbor_command(), "auth", "login"]).returncode
            if code != 0 or not args.address:
                return code
        if not args.address:
            parser.error("give the address of a trial or job on Harbor Hub")
        target = parse_target(args.address, as_job=args.job)
        out = Path(args.output_dir).expanduser() if args.output_dir else default_output(target)
        folder = fetch(target, out, overwrite=args.overwrite)
    except FetchError as problem:
        print(f"trajectory-review: {problem}", file=sys.stderr)
        return 2

    # The whole path is printed and passed on, never a bare name: a downloaded folder
    # can be called "search" or "share", and a bare name like that is a command.
    saved = folder.resolve()
    print(f"Saved to {saved}")
    if args.no_review:
        print(f"Next: `trajectory-review {shlex.quote(str(saved))}` opens it for review. Press ? in the app for help.")
        return 0
    print(f"Open it again later with: trajectory-review {shlex.quote(str(saved))}")

    from .cli import main as review_main

    rest = [str(saved), "--port", args.port]
    if args.no_open:
        rest.append("--no-open")
    return review_main(rest)

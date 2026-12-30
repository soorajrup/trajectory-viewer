"""Command line entry point: start a private review server for a jobs folder (or for the demo job)."""

from __future__ import annotations

import argparse
import atexit
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import webbrowser
from importlib import metadata
from pathlib import Path
from urllib.parse import quote

from . import HARBOR_SERIES, __version__
from .notes_store import NotesStore, default_dir as default_notes_dir
from .safety import TOKEN_PARAM, SafetyMiddleware, new_token

STATIC_DIR = Path(__file__).parent / "static"
HOST = "127.0.0.1"

# The demo job: made-up trials for learning the tool, written by
# scripts/make_demo_job.py and carried in the package. DEMO_JOB is the name
# the app shows it under, so every page that names the job says it is a demo.
DEMO_DIR = Path(__file__).parent / "demo_job"
DEMO_JOB = "demo-made-up-trials"


class StartError(Exception):
    """A problem the person can fix; the message says how."""


def _subdirs(folder: Path) -> list[Path]:
    """Visible sub-folders. One that cannot be read is treated as not there."""
    try:
        return [d for d in folder.iterdir() if d.is_dir() and not d.name.startswith(".")]
    except OSError:
        return []


def _is_trial(folder: Path) -> bool:
    """A trial folder holds result.json or config.json beside agent/ or verifier/.

    This is how trials look both under `harbor run` and after
    `harbor hub trial download`, which writes no job-level files at all.
    A folder that cannot be read is not a trial.
    """
    try:
        has_record = (folder / "result.json").is_file() or (folder / "config.json").is_file()
        return has_record and ((folder / "agent").is_dir() or (folder / "verifier").is_dir())
    except OSError:
        return False


def _is_job(folder: Path) -> bool:
    return any(_is_trial(d) for d in _subdirs(folder))


# When a staged copy cannot be made of links and has to be real copies, refuse
# past this size instead of quietly filling the temporary folder.
COPY_LIMIT_BYTES = 1024**3


def _mirror(source: Path, destination: Path, budget: list[int] | None = None) -> None:
    """Rebuild ``source`` under ``destination`` out of hard links.

    Links add no data and are indistinguishable from the original files, so
    Harbor's own "is this path inside the folder" checks keep working. Symbolic
    links are left out: following one could bring in a file from outside the
    folder the person named. Where linking is not possible (another disk), the
    files are copied, up to COPY_LIMIT_BYTES.
    """
    # ``budget`` is shared by every folder staged for one launch, so the copy
    # limit applies to the whole job and not to each trial separately.
    spent = budget if budget is not None else [0]
    for current, dirnames, filenames in os.walk(source, followlinks=False):
        here = Path(current)
        target = destination / here.relative_to(source)
        target.mkdir(parents=True, exist_ok=True)
        dirnames[:] = [name for name in dirnames if not (here / name).is_symlink()]
        for name in filenames:
            original = here / name
            if original.is_symlink() or not original.is_file():
                continue
            try:
                os.link(original, target / name)
            except OSError:
                spent[0] += original.stat().st_size
                if spent[0] > COPY_LIMIT_BYTES:
                    raise StartError(
                        f"{source} is on a different disk from the temporary folder and is larger "
                        "than 1 GB, so a private copy of it cannot be made. Start the tool on the "
                        "folder that holds your jobs instead; everything in that folder is then "
                        "readable through the tool."
                    ) from None
                shutil.copy2(original, target / name)


# Files Harbor writes at the top of a job folder. They describe the job as a
# whole (its configuration and totals) and are staged with it.
JOB_FILES = ("config.json", "result.json", "job.log", "lock.json")


def _stage(job_name: str, sources: list[tuple[Path, str]], job_dir: Path | None = None) -> Path:
    """A private jobs folder holding one job made of the given trial folders.

    ``job_dir`` is given when a whole job was named: its own top-level files
    are staged too, so the job's configuration and totals still show.
    """
    root = Path(tempfile.mkdtemp(prefix="trajectory-review-"))
    atexit.register(shutil.rmtree, root, ignore_errors=True)
    budget = [0]
    for source, trial_name in sources:
        _mirror(source, root / job_name / trial_name, budget)
    if job_dir is not None:
        for name in JOB_FILES:
            original = job_dir / name
            if original.is_file() and not original.is_symlink():
                try:
                    os.link(original, root / job_name / name)
                except OSError:
                    shutil.copy2(original, root / job_name / name)
    return root


def resolve_jobs_dir(folder: Path) -> tuple[Path, str]:
    """Return the folder of jobs to serve and the page to open first.

    Harbor's server reads a folder whose sub-folders are jobs, and lists every
    sub-folder it finds there. So the folder handed to it must hold nothing the
    person did not name:

    - A folder of jobs is served as it is.
    - One job folder, or one trial folder, is never served through its parent
      (for a trial downloaded to ~/Downloads that would be the home folder).
      A private folder is built instead, holding links to that job or trial
      only, and that is what the server reads.
    """
    folder = folder.expanduser()
    if not folder.exists():
        raise StartError(f"Folder not found: {folder}")
    if not folder.is_dir():
        raise StartError(f"Not a folder: {folder}")
    folder = folder.resolve()

    if _is_trial(folder):
        job_name = folder.parent.name or "job"
        staged = _stage(job_name, [(folder, folder.name)])
        return staged, f"/jobs/{job_name}/trials/{folder.name}"
    if _is_job(folder):
        trials = [(d, d.name) for d in _subdirs(folder) if _is_trial(d) and not d.is_symlink()]
        staged = _stage(folder.name, trials, job_dir=folder)
        return staged, f"/jobs/{folder.name}"

    subdirs = _subdirs(folder)
    if any(_is_job(d) for d in subdirs):
        return folder, "/"
    if any((d / "task.toml").is_file() for d in subdirs):
        raise StartError(
            f"{folder} holds task definitions, not job results. "
            "Name the folder `harbor run` wrote its jobs to (by default ./jobs)."
        )
    raise StartError(
        f"No Harbor trials found in {folder}. Expected a trial folder (result.json "
        "beside agent/ and verifier/), a job folder holding trial folders, or a "
        "folder of job folders, as `harbor run` writes under ./jobs."
    )


def resolve_demo() -> tuple[Path, str]:
    """A private copy of the demo job, and the page to open first.

    Staged like any named job: the server reads a temporary folder of links
    (or copies), never the package's own folder, and nothing is written there.
    """
    trials = [(d, d.name) for d in sorted(_subdirs(DEMO_DIR)) if _is_trial(d)] if DEMO_DIR.is_dir() else []
    if not trials:
        raise StartError(
            f"The demo job is missing from this build ({DEMO_DIR}). "
            "Write it with `python3 scripts/make_demo_job.py` and rebuild."
        )
    staged = _stage(DEMO_JOB, trials, job_dir=DEMO_DIR)
    return staged, f"/jobs/{DEMO_JOB}"


def default_folder() -> Path | None:
    """The folder to open when none was named: ./jobs, else the current folder if it holds trials."""
    if Path("jobs").is_dir():
        return Path("jobs")
    here = Path.cwd()
    if _is_trial(here) or _is_job(here) or any(_is_job(d) for d in _subdirs(here)):
        return Path(".")
    return None


def check_harbor() -> str:
    try:
        version = metadata.version("harbor")
    except metadata.PackageNotFoundError as exc:
        raise StartError(
            f"The Harbor package is not installed. This build needs harbor {HARBOR_SERIES}.x: "
            f"run it with `uvx --from <wheel> trajectory-review <folder>`, which installs the right version."
        ) from exc
    if not version.startswith(HARBOR_SERIES + "."):
        raise StartError(
            f"Found harbor {version}, but this build needs harbor {HARBOR_SERIES}.x. "
            f"Run it with `uvx --from <wheel> trajectory-review <folder>` so it gets its own copy."
        )
    return version


def pick_port(spec: str) -> int:
    try:
        first, _, last = spec.partition("-")
        start, end = int(first), int(last or first)
    except ValueError as exc:
        raise StartError(f"--port must be a number or a range like 8090-8099, got: {spec}") from exc
    for port in range(start, end + 1):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            # Same option the server sets, so a port just released by an earlier
            # run of this tool counts as free instead of busy for a minute.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((HOST, port))
            except OSError:
                continue
            return port
    raise StartError(f"No free port between {start} and {end}. Pass another range with --port.")


def build_app(
    jobs_dir: Path,
    *,
    port: int,
    token: str,
    static_dir: Path | None = None,
    notes_dir: Path | None = None,
    demo_job: str | None = None,
):
    """Harbor's viewer server for ``jobs_dir``, wrapped in the safety checks."""
    # Harbor's pricing route imports litellm, which by default downloads its
    # price table from the internet when first imported. This makes it use the
    # table bundled with the package, so the tool stays offline.
    os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
    # Harbor lets other origins read its answers, with cookies, when this
    # variable names them (for its own front-end development). This tool
    # serves its own pages and no other origin has any business reading
    # trials, so a value left in the environment is not passed on.
    os.environ.pop("HARBOR_VIEWER_DEV_ORIGINS", None)
    from harbor.viewer import create_app

    static = STATIC_DIR if static_dir is None else static_dir
    if not (static / "index.html").is_file():
        raise StartError(
            f"The web app is missing from this build ({static}). "
            "Rebuild it with scripts/build-preview.sh."
        )
    inner = create_app(jobs_dir, mode="jobs", static_dir=static)
    notes = NotesStore(notes_dir) if notes_dir is not None else None
    return SafetyMiddleware(inner, token=token, port=port, index_html=static / "index.html", notes=notes, demo_job=demo_job)


# Words that, as the first argument, mean a sharing command instead of a folder
# to review. A folder with one of these names can still be reviewed as ./share.
SHARING_COMMANDS = ("login", "logout", "share", "shares")

# The same for the scriptable commands (see analysis.py), which print the
# review's results for trials on disk instead of starting the app.
ANALYSIS_COMMANDS = ("failures", "flags", "files", "triage", "diff", "search")

# Every word that is a command when it is the first argument.
COMMANDS = (*SHARING_COMMANDS, *ANALYSIS_COMMANDS, "fetch", "guide")


def command_of(arguments: list[str]) -> str | None:
    """The command the first argument names, or None when it is a folder to review (or an option).

    Only the bare word is a command. `./search`, `search/` or a full path is
    always a folder, so a job or a download that happens to be called like a
    command can still be opened.
    """
    first = arguments[0] if arguments else None
    return first if first in COMMANDS else None


def main(argv: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if argv is None else list(argv)
    command = command_of(arguments)
    if command in SHARING_COMMANDS:
        from . import client

        return client.main(arguments)
    if command == "fetch":
        from . import hub

        return hub.main(arguments[1:])
    if command in ANALYSIS_COMMANDS:
        from . import analysis

        return analysis.main(arguments)
    if command == "guide":
        from . import guide

        return guide.main(arguments[1:])

    parser = argparse.ArgumentParser(
        prog="trajectory-review",
        description=(
            "Review Harbor trials on this computer, in an app that opens in your browser. "
            "The app reads the folder you name and does not contact the network."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "other commands (each has its own --help):\n"
            "  `trajectory-review guide`\n"
            "      print the getting-started guide and every command with an example\n"
            "  `trajectory-review fetch <address of a trial or job page on Harbor Hub>`\n"
            "      download it with Harbor's own command line, then open it (contacts Harbor Hub)\n"
            "  `trajectory-review failures|flags|files|triage|diff|search <folder> [--json]`\n"
            "      print what the app shows, for scripts (needs Node.js 18 or newer)\n"
            "  `trajectory-review login --server URL`, `share <folder>`, `shares`, `logout`\n"
            "      share a trial or a job as a link on a share server (uploads, only when run)\n"
            "\n"
            "A folder named like one of these commands is opened when given as ./name or as a full path:\n"
            "`trajectory-review ./search`.\n"
            "\n"
            "In the app, press ? for help and use the Guide button to learn each feature."
        ),
    )
    parser.add_argument(
        "folder",
        nargs="?",
        help=(
            "a trial folder, a job folder, or a folder of job folders "
            "(default: ./jobs, or the current folder when it holds trials)"
        ),
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="open the demo job instead of a folder: made-up trials for learning the tool",
    )
    parser.add_argument("--port", default="8090-8099", help="port or range (default: 8090-8099)")
    parser.add_argument("--no-open", action="store_true", help="do not open the browser")
    parser.add_argument(
        "--notes-dir",
        help="where your notes, verdicts and guide progress are saved (default: ~/.local/share/trajectory-review/notes)",
    )
    parser.add_argument(
        "--no-notes-store",
        action="store_true",
        help="save nothing on disk; notes, verdicts and guide progress then live in the browser only",
    )
    parser.add_argument("--version", action="version", version=f"trajectory-review {__version__}")
    args = parser.parse_args(arguments)

    if args.demo and args.folder:
        print("trajectory-review: --demo opens the demo job. Leave out the folder, or leave out --demo.", file=sys.stderr)
        return 2
    named: Path | None = None
    if not args.demo:
        named = Path(args.folder).expanduser() if args.folder else default_folder()
        if named is None:
            # Nothing was named and nothing is here to open: say how to start.
            from .guide import getting_started

            print(getting_started(Path.cwd()), file=sys.stderr, end="")
            return 2

    try:
        harbor_version = check_harbor()
        jobs_dir, first_page = resolve_demo() if named is None else resolve_jobs_dir(named)
        port = pick_port(args.port)
        token = new_token()
        notes_dir = None
        if not args.no_notes_store:
            notes_dir = Path(args.notes_dir).expanduser() if args.notes_dir else default_notes_dir()
        app = build_app(jobs_dir, port=port, token=token, notes_dir=notes_dir, demo_job=DEMO_JOB if named is None else None)
    except StartError as problem:
        print(f"trajectory-review: {problem}", file=sys.stderr)
        return 2
    # Someone who has never saved a note, a verdict or a step of the guide is taken to be new.
    new_here = named is not None and not (notes_dir or default_notes_dir()).exists()

    import uvicorn

    url = f"http://{HOST}:{port}{quote(first_page)}?{TOKEN_PARAM}={token}"
    if named is None:
        print("Reviewing the demo job: made-up trials for learning the tool. Nothing in it is a real run.", flush=True)
    else:
        print(f"Reviewing {named.resolve()}", flush=True)
        if first_page != "/":
            print("  (only this folder is readable through the tool; files added to it after now are not picked up)")
    print(f"  harbor {harbor_version}, this machine only; trial folders are only read", flush=True)
    if notes_dir is not None:
        print(f"  your notes, verdicts and guide progress are saved in {notes_dir}", flush=True)
    else:
        print("  nothing is saved on disk (--no-notes-store); notes stay in the browser", flush=True)

    # The link is printed, and the browser opened, only once the server answers:
    # a link shown a moment too early opens on "connection refused".
    threading.Thread(
        target=announce_when_ready,
        args=(port, url, not args.no_open, new_here),
        daemon=True,
    ).start()

    uvicorn.run(app, host=HOST, port=port, log_level="warning")
    return 0


def wait_until_listening(port: int, timeout: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(0.25)
            if probe.connect_ex((HOST, port)) == 0:
                return True
        time.sleep(0.05)
    return False


def announce_when_ready(port: int, url: str, open_browser: bool, new_here: bool = False) -> None:
    from .guide import DEMO_HINT, HELP_HINT

    if not wait_until_listening(port):
        print("  The server did not start listening within 30 seconds.", file=sys.stderr, flush=True)
        return
    print(f"  Open: {url}")
    print("  Stop with Ctrl+C.")
    print(f"  {HELP_HINT}")
    if new_here:
        print(f"  {DEMO_HINT}")
    sys.stdout.flush()
    if open_browser:
        webbrowser.open(url)


if __name__ == "__main__":
    raise SystemExit(main())

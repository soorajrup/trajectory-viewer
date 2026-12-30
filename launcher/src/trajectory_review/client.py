"""Sharing from the terminal: login, logout, share, shares.

The local review tool sends nothing anywhere. These commands are the one place
that does, and only to the share server the person signed in to, only the
folder they name, and only after a scan for likely secrets and a typed
confirmation.

Only the standard library is used for HTTP. Redirects are refused, so the API
key is never passed along to an address the person did not name.
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import stat
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import quote, urlencode, urlsplit

from . import __version__, scan
from .cli import StartError, _is_trial, _subdirs, resolve_jobs_dir

COMMANDS = ("login", "logout", "share", "shares")
VISIBILITIES = ("private", "unlisted", "public")
NOTES_NAME = "review-notes.json"
NOTES_LIMIT = 5 * 1024 * 1024
ENV_SERVER = "TRAJECTORY_REVIEW_SERVER"
ENV_KEY = "TRAJECTORY_REVIEW_KEY"


class ClientError(Exception):
    """A problem the person can fix; the message says how."""


# --- where the sign-in is kept -------------------------------------------------


def config_path() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or ""
    root = Path(base) if base and Path(base).is_absolute() else Path.home() / ".config"
    return root / "trajectory-review" / "config.json"


def read_config_file() -> dict[str, Any]:
    try:
        data = json.loads(config_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def load_config() -> dict[str, Any]:
    """The saved sign-in, with the two environment variables taking precedence."""
    config = read_config_file()
    server, key = os.environ.get(ENV_SERVER), os.environ.get(ENV_KEY)
    if server and not key and config.get("key") and server.strip().rstrip("/") != config.get("server"):
        # The saved key belongs to the saved server. A variable naming another
        # server must not send it there.
        raise ClientError(
            f"{ENV_SERVER} names a different server from the one you signed in to. Set {ENV_KEY} "
            f"for it as well, or unset {ENV_SERVER}."
        )
    if server:
        config["server"] = server
    if key:
        config["key"] = key
    return config


def save_config(server: str, key: str, allow_http: bool = False) -> Path:
    """Write the sign-in so that only this account can read it (mode 0600, folder 0700)."""
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    body = json.dumps({"server": server, "key": key, "allow_http": allow_http}, indent=2) + "\n"
    # Written to a new file created with the right mode, then moved into place,
    # so the key is never in a file others can read, not even for a moment.
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as out:
            out.write(body)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    return path


def remove_config() -> bool:
    path = config_path()
    try:
        path.unlink()
    except FileNotFoundError:
        return False
    return True


# --- talking to the server -----------------------------------------------------


def normalize_server(url: str, *, allow_http: bool = False) -> str:
    url = url.strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ClientError(f"The server address must start with https:// (got: {url or 'nothing'}).")
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        raise ClientError("The server address must be just scheme and host, for example https://share.example.com")
    local = parts.hostname in ("localhost", "127.0.0.1", "::1") or parts.hostname.endswith(".localhost")
    if parts.scheme == "http" and not local and not allow_http:
        raise ClientError(
            "That address is plain http, which would send your API key and your files unencrypted. "
            "Use the https:// address, or pass --allow-http if you are sure (for example on a private network)."
        )
    return f"{parts.scheme}://{parts.netloc}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: D401
        return None


class _Progress:
    """Reads a file for upload and keeps one line on the terminal up to date."""

    def __init__(self, source: BinaryIO, total: int, out: Any) -> None:
        self._source = source
        self._total = max(total, 1)
        self._sent = 0
        self._out = out
        self._live = bool(getattr(out, "isatty", lambda: False)())
        self._shown = -1

    def read(self, size: int = -1) -> bytes:
        data = self._source.read(size)
        self._sent += len(data)
        percent = min(100, self._sent * 100 // self._total)
        if self._live and percent != self._shown:
            self._shown = percent
            self._out.write(f"\r  Uploading {_size(self._sent)} of {_size(self._total)} ({percent}%)")
            self._out.flush()
        return data

    def finish(self, done: bool) -> None:
        if self._live:
            self._out.write("\r" + " " * 60 + "\r")
        if done:
            self._out.write(f"  Uploaded {_size(self._sent)}.\n")
        self._out.flush()


def _size(count: int) -> str:
    if count < 1024:
        return f"{count} B"
    if count < 1024**2:
        return f"{count / 1024:.0f} KB"
    if count < 1024**3:
        return f"{count / 1024**2:.1f} MB"
    return f"{count / 1024**3:.2f} GB"


class Api:
    def __init__(self, server: str, key: str) -> None:
        self.server = server
        self._key = key
        self._opener = urllib.request.build_opener(_NoRedirect)

    def call(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, str] | None = None,
        data: Any = None,
        length: int | None = None,
        content_type: str | None = None,
        timeout: float = 60.0,
    ) -> Any:
        url = self.server + path + ("?" + urlencode(query) if query else "")
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Authorization", f"Bearer {self._key}")
        request.add_header("Accept", "application/json")
        request.add_header("User-Agent", f"trajectory-review/{__version__}")
        if content_type:
            request.add_header("Content-Type", content_type)
        if length is not None:
            request.add_header("Content-Length", str(length))
        try:
            with self._opener.open(request, timeout=timeout) as response:
                return json.loads(response.read() or b"null")
        except urllib.error.HTTPError as problem:
            if 300 <= problem.code < 400:
                raise ClientError(
                    f"{self.server} answered with a redirect, which is not followed (your API key would go "
                    "with it). Sign in again with the server's exact address."
                ) from None
            raise ClientError(_explain(problem)) from None
        except (urllib.error.URLError, OSError) as problem:
            reason = getattr(problem, "reason", problem)
            raise ClientError(f"Could not reach {self.server}: {reason}") from None
        except ValueError:
            raise ClientError(f"{self.server} did not answer like a share server. Check the address.") from None


def _explain(problem: urllib.error.HTTPError) -> str:
    try:
        detail = json.loads(problem.read()).get("error", "")
    except Exception:
        detail = ""
    if problem.code == 401:
        return "The server did not accept your API key. Sign in again with `trajectory-review login --server URL`."
    if not isinstance(detail, str):
        detail = ""
    if problem.code == 404 and not detail:
        return "The server has nothing at that address. Is it a share server, and is the address right?"
    return f"The server refused ({problem.code}): {_plain(detail or problem.reason)}"


def _api() -> Api:
    config = load_config()
    server, key = config.get("server"), config.get("key")
    if not server or not key:
        raise ClientError(
            "Not signed in. Run `trajectory-review login --server URL` first "
            f"(or set {ENV_SERVER} and {ENV_KEY})."
        )
    return Api(normalize_server(str(server), allow_http=bool(config.get("allow_http"))), str(key))


# --- what is being shared ------------------------------------------------------


def stage(folder: Path) -> tuple[Path, str, list[str]]:
    """A private copy (of links) of the one job or trial to share: (jobs folder, job name, trial names).

    The same rules as viewing: a trial folder or a job folder, symbolic links
    left out. A folder of several jobs is refused; shares are one job each.
    """
    try:
        staged, first_page = resolve_jobs_dir(folder)
    except StartError as problem:
        raise ClientError(str(problem)) from None
    if first_page == "/":
        raise ClientError(
            f"{folder} holds several jobs. Share one job at a time: name one job folder "
            "(or one trial folder) inside it."
        )
    job = next(d for d in _subdirs(staged))
    trials = sorted(d.name for d in _subdirs(job) if _is_trial(d))
    return staged, job.name, trials


def add_notes(staged: Path, job: str, trials: list[str], notes: Path) -> None:
    """Put a review-notes file in the single trial being shared."""
    if len(trials) != 1:
        raise ClientError(
            f"--notes goes with one trial, and this folder holds {len(trials)}. Name the trial folder the notes are about."
        )
    try:
        if not notes.is_file():
            raise ClientError(f"Notes file not found: {notes}")
        if notes.stat().st_size > NOTES_LIMIT:
            raise ClientError(f"{notes} is larger than 5 MB; that is not a review-notes file.")
        content = notes.read_bytes()
        json.loads(content)
    except OSError as problem:
        raise ClientError(f"Could not read {notes}: {problem}") from None
    except ValueError:
        raise ClientError(f"{notes} is not a JSON file. --notes takes the notes file the review tool saved.") from None
    target = staged / job / trials[0] / NOTES_NAME
    # The staged copy is made of links to the person's own files. Removing the
    # link first means the write makes a new file and leaves theirs untouched.
    target.unlink(missing_ok=True)
    target.write_bytes(content)


def pack(staged: Path, out: BinaryIO) -> tuple[int, int]:
    """Write a gzip tar of the staged folder: regular files and folders only. Returns (files, bytes)."""
    files = 0
    total = 0
    with tarfile.open(fileobj=out, mode="w:gz", format=tarfile.PAX_FORMAT, compresslevel=6) as tar:
        for current, dirnames, filenames in os.walk(staged, followlinks=False):
            here = Path(current)
            dirnames[:] = sorted(name for name in dirnames if not (here / name).is_symlink())
            relative = here.relative_to(staged)
            if relative.parts:
                folder = tarfile.TarInfo(relative.as_posix())
                folder.type = tarfile.DIRTYPE
                folder.mode = 0o755
                tar.addfile(folder)
            for name in sorted(filenames):
                path = here / name
                try:
                    if not stat.S_ISREG(os.lstat(path).st_mode):
                        continue  # a symbolic link, pipe, socket or device
                    # Non-blocking, so that a pipe swapped in between the check
                    # and the open cannot make the command hang.
                    descriptor = os.open(
                        path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
                    )
                except OSError:
                    continue  # gone, or not readable
                with os.fdopen(descriptor, "rb") as source:
                    status = os.fstat(source.fileno())
                    if not stat.S_ISREG(status.st_mode):
                        continue
                    # Only the name, size, time and content go in: no user or
                    # group names or ids from this machine.
                    info = tarfile.TarInfo((relative / name).as_posix())
                    info.size = status.st_size
                    info.mtime = int(status.st_mtime)
                    info.mode = 0o644
                    tar.addfile(info, source)
                files += 1
                total += status.st_size
    return files, total


def scan_archive(archive: BinaryIO) -> scan.Report:
    """Scan the files inside a packed archive: exactly the bytes that would be uploaded."""
    report = scan.Report()
    archive.seek(0)
    with tarfile.open(fileobj=archive, mode="r:gz") as tar:
        for member in tar:
            if not member.isreg():
                continue
            if member.size > scan.MAX_FILE_BYTES:
                scan.count(report, "large", [])
                continue
            source = tar.extractfile(member)
            data = source.read() if source is not None else b""
            scan.count(report, *scan.scan_bytes(data, member.name))
    archive.seek(0)
    return report


def visibility_words(visibility: str, server: str) -> str:
    return {
        "private": f"private: only you can open it, signed in at {server}",
        "unlisted": "unlisted: anyone who has the link can open it; it is not listed anywhere",
        "public": f"public: anyone can open it, and it is listed at {server}/explore",
    }[visibility]


# --- commands ------------------------------------------------------------------


def _login(args: argparse.Namespace) -> int:
    address = args.server or os.environ.get(ENV_SERVER)
    if not address:
        raise ClientError("Name the server: trajectory-review login --server https://share.example.com")
    server = normalize_server(address, allow_http=args.allow_http)
    key = getpass.getpass(f"API key for {server} (typing is hidden): ").strip()
    if not key:
        raise ClientError("No key entered. Nothing was saved.")
    me = Api(server, key).call("GET", "/api/me")
    if not isinstance(me, dict) or "handle" not in me:
        raise ClientError(f"{server} did not answer like a share server. Check the address.")
    path = save_config(server, key, allow_http=args.allow_http)
    print(f"Signed in to {server} as {_plain(me['handle'])}.")
    print(f"  Saved in {path} (readable by you only). Remove it with `trajectory-review logout`.")
    return 0


def _logout(args: argparse.Namespace) -> int:
    if remove_config():
        print(f"Signed out: removed {config_path()}.")
    else:
        print("Not signed in; nothing to remove.")
    if os.environ.get(ENV_KEY):
        print(f"  {ENV_KEY} is still set in this shell.")
    return 0


def _share(args: argparse.Namespace) -> int:
    api = _api()
    folder = Path(args.folder).expanduser()
    staged, job, trials = stage(folder)
    # Checks the sign-in before any work is done. Only the key is sent.
    limits = (api.call("GET", "/api/me") or {}).get("limits") or {}
    if args.notes:
        add_notes(staged, job, trials, Path(args.notes).expanduser())

    print(f"Sharing {folder.resolve()}")
    print(f"  job {_plain(job)}, {len(trials)} trial{'s' if len(trials) != 1 else ''}")
    print(f"  to {api.server}, {visibility_words(args.visibility, api.server)}")

    with tempfile.TemporaryFile(prefix="trajectory-review-upload-") as archive:
        # Packed first, then scanned: the scan reads the archive itself, so what
        # is checked is exactly what would be sent, even if a file in the folder
        # changes while the question below is waiting for an answer. Nothing
        # has left the machine yet.
        files, unpacked = pack(staged, archive)
        packed = archive.tell()
        print(f"  {files} files, {_size(unpacked)} ({_size(packed)} packed)")
        report = scan_archive(archive)
        for line in scan.describe(report):
            print(line)

        if limits.get("max_files") and files > limits["max_files"]:
            raise ClientError(f"This folder holds {files} files; the server takes at most {limits['max_files']} per share.")
        if limits.get("max_extracted_bytes") and unpacked > limits["max_extracted_bytes"]:
            raise ClientError(
                f"This folder is {_size(unpacked)}; the server takes at most {_size(limits['max_extracted_bytes'])} per share."
            )
        if limits.get("max_upload_bytes") and packed > limits["max_upload_bytes"]:
            raise ClientError(
                f"Packed, this folder is {_size(packed)}; the server takes at most {_size(limits['max_upload_bytes'])} per upload."
            )

        interactive = sys.stdin is not None and sys.stdin.isatty()
        if report.findings and not interactive:
            raise ClientError(
                "The scan found possible secrets and there is no terminal to confirm on, so nothing was "
                "uploaded. Remove the secrets, or run the command in a terminal and confirm there."
            )
        if report.findings or not args.yes:
            if not interactive:
                raise ClientError("There is no terminal to confirm on. Pass --yes to share without being asked.")
            if report.findings:
                print("Sharing uploads these files as they are, secrets included.")
            try:
                typed = input('Type "share" to upload, anything else to cancel: ')
            except (EOFError, KeyboardInterrupt):
                typed = ""
            if typed.strip() != "share":
                print("Cancelled. Nothing was uploaded.")
                return 1

        archive.seek(0)
        progress = _Progress(archive, packed, sys.stdout)
        query = {"visibility": args.visibility}
        if args.title:
            query["title"] = args.title
        try:
            share = api.call(
                "POST",
                "/api/shares",
                query=query,
                data=progress,
                length=packed,
                content_type="application/gzip",
                timeout=600.0,
            )
        except BaseException:
            progress.finish(False)
            raise
        progress.finish(True)

    share_id, link = _plain(share["id"]), _plain(share["url"])
    print(f"Shared: {link}")
    print(f"  {_plain(share['title'])} ({visibility_words(_known(share['visibility']), api.server)})")
    print(f"  Change who can open it: trajectory-review shares set {share_id} --visibility unlisted")
    print(f"  Remove it:              trajectory-review shares delete {share_id}")
    return 0


def _known(visibility: object) -> str:
    return visibility if visibility in VISIBILITIES else "private"


def _plain(text: object) -> str:
    """Text from the server, safe to print: no control characters."""
    return "".join(c if c.isprintable() else "?" for c in str(text))


def _shares(args: argparse.Namespace) -> int:
    api = _api()
    action = getattr(args, "action", None)
    if action == "set":
        share = api.call(
            "PATCH",
            f"/api/shares/{quote(args.id, safe='')}",
            data=json.dumps({"visibility": args.visibility}).encode("utf-8"),
            content_type="application/json",
        )
        print(f"{_plain(share['url'])} is now {visibility_words(_known(share['visibility']), api.server)}.")
        return 0
    if action == "delete":
        api.call("DELETE", f"/api/shares/{quote(args.id, safe='')}")
        print(f"Deleted {_plain(args.id)}. Its link no longer works and its files are removed from the server.")
        return 0
    shares = (api.call("GET", "/api/shares") or {}).get("shares", [])
    if not shares:
        print(f"You have no shares on {api.server}.")
        return 0
    for share in shares:
        print(
            f"{_plain(share['id'])}  {_plain(share['visibility']):<8}  {_size(int(share['size_bytes'])):>9}  "
            f"{_plain(share['title'])}"
        )
        print(f"    {_plain(share['url'])}")
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="trajectory-review",
        description="Share a trial or a job from this machine as a link, on a share server you were invited to.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    login = commands.add_parser("login", help="sign in to a share server with your API key")
    login.add_argument("--server", metavar="URL", help=f"the server's address (or set {ENV_SERVER})")
    login.add_argument("--allow-http", action="store_true", help="accept a plain http:// address that is not this machine")
    login.set_defaults(run=_login)

    commands.add_parser("logout", help="remove the saved sign-in").set_defaults(run=_logout)

    share = commands.add_parser("share", help="upload one trial folder or one job folder and print its link")
    share.add_argument("folder", help="a trial folder or a job folder")
    share.add_argument("--title", help="what the share is called (default: the trial's or job's name)")
    share.add_argument("--visibility", choices=VISIBILITIES, default="private", help="who can open the link (default: private)")
    share.add_argument("--notes", metavar="FILE", help="a review-notes JSON file to include (one trial only)")
    share.add_argument("--yes", action="store_true", help="do not ask before uploading, when the secret scan finds nothing")
    share.set_defaults(run=_share)

    shares = commands.add_parser("shares", help="list your shares, change who can open one, or delete one")
    shares.set_defaults(run=_shares)
    actions = shares.add_subparsers(dest="action")
    change = actions.add_parser("set", help="change who can open a share")
    change.add_argument("id")
    change.add_argument("--visibility", choices=VISIBILITIES, required=True)
    actions.add_parser("delete", help="delete a share; its link stops working").add_argument("id")
    return parser


def main(argv: list[str]) -> int:
    args = _parser().parse_args(argv)
    try:
        return int(args.run(args))
    except ClientError as problem:
        sys.stdout.flush()  # so the explanation comes after what was already printed
        print(f"trajectory-review: {problem}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        return 130

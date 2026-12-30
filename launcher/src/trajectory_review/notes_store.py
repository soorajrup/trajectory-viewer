"""Where the local tool keeps a reviewer's notes, verdicts and preferences.

The review server never writes into a trial folder. Notes are the one thing a
reviewer creates, and they have to outlast the browser tab: browsers keep their
own storage per port, so notes held only there vanish when the tool next starts
on another port. They are saved here instead, as one JSON file per trial, in
the person's own data folder (by default ~/.local/share/trajectory-review/notes).

These are the only routes of the local tool that accept a write. They are
narrow on purpose: one document per trial (and one small preferences document
for the guide's progress), a size cap, a checked shape, names that cannot
leave the notes folder, and a request that must come from the tool's own page.

A save replaces the whole document, and one trial can be open in two browser
tabs. So that the second tab's save cannot wipe out the first tab's, every
document has a version (a hash of the bytes on disk), handed out with every
read and every save. A save says which version it was made from. When the
file has moved on since, the save is refused with status 409 and the current
document and version, and the page merges and saves again.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, unquote

MAX_BYTES = 5 * 1024 * 1024
ROUTE = re.compile(r"^/review-api/notes/([^/]+)/([^/]+)/?$")

# The reviewer's preferences: one small document for the whole tool (which
# lessons of the guide are done, whether the first-use offer was answered).
# Browsers keep their own storage per port, so this too would be lost on the
# next start if it lived only there. "@" cannot begin the name of a job's
# folder (job names are percent-encoded), so the file can never collide with one.
PREFS_ROUTE = "/review-api/prefs"
PREFS_FILE = "@prefs.json"
PREFS_FORMAT = "review-prefs@1"
PREFS_MAX_BYTES = 16 * 1024
_LESSON_ID = re.compile(r"^[a-z0-9-]{1,40}$")
_OFFER_ANSWERS = (None, "taken", "dismissed")

_TRIAL_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")
REQUESTED_WITH = b"trajectory-review"

# The header a save carries: the version (or versions, separated by commas) of
# the document it was made from. NO_VERSION stands for "there was no file".
VERSION_HEADER = b"x-review-version"
NO_VERSION = "none"
_VERSION = re.compile(r"^(?:none|[0-9a-f]{64})$")

# Job and trial names become file names. A name is percent-encoded, and most
# file systems take at most 255 bytes per name; one non-Latin character is up
# to twelve bytes once encoded. A name whose encoded form is longer than this
# is stored under a hash of the name instead ("!" never appears in an encoded
# name, so the two forms cannot collide).
MAX_ENCODED_NAME = 180
MAX_NAME = 1024
_HASHED = "!"


def default_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "trajectory-review" / "notes"


class NotesError(Exception):
    def __init__(self, status: int, message: str, version: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        # Set when a stored document could not be read: the version of what is on disk, so that the
        # page can, when the reviewer asks for it, write a new document in its place.
        self.version = version


class Conflict(Exception):
    """A save was made from a version that is no longer the one on disk."""

    def __init__(self, document: Any, version: str) -> None:
        super().__init__("the document was changed since it was loaded")
        self.document = document
        self.version = version


def _safe(name: str) -> str:
    """A file-system name for a job or trial name: no separators, never "." or "..", never too long."""
    if not name or name in (".", "..") or len(name) > MAX_NAME or "\x00" in name:
        raise NotesError(400, "That job or trial name cannot be used for notes.")
    encoded = quote(name, safe="")
    if len(encoded) > MAX_ENCODED_NAME:
        return _HASHED + hashlib.sha256(name.encode("utf-8", "surrogatepass")).hexdigest()
    return encoded


def version_of(content: bytes | None) -> str:
    """The version of a stored document: a hash of its bytes, or NO_VERSION when there is no file."""
    return NO_VERSION if content is None else hashlib.sha256(content).hexdigest()


def _versions(header: bytes | None) -> list[str]:
    """The versions a save names. Refused when the header is missing or is not a list of versions."""
    named = [part.strip() for part in (header or b"").decode("latin-1").split(",") if part.strip()]
    if not named or len(named) > 4 or not all(_VERSION.match(version) for version in named):
        raise NotesError(
            428,
            "A save must say which version of the document it was made from (the X-Review-Version header). "
            "Reload the page if it was opened by an earlier run of the tool.",
        )
    return named


class NotesStore:
    def __init__(self, root: Path) -> None:
        self.root = root
        # Reading the version on disk and replacing the file is one step: two saves cannot both pass the check.
        self._lock = threading.Lock()

    def path_for(self, job: str, trial: str, trial_id: str | None) -> Path:
        if trial_id is not None and not _TRIAL_ID.match(trial_id):
            raise NotesError(400, "That trial id cannot be used for notes.")
        # The trial's own id is part of the name when known, so two different
        # trials that happen to share a job and trial name keep separate notes.
        suffix = f"@{trial_id}" if trial_id else ""
        path = self.root / _safe(job) / f"{_safe(trial)}{suffix}.json"
        root = self.root.resolve()
        if root not in path.resolve().parents:
            raise NotesError(400, "That job or trial name cannot be used for notes.")
        return path

    @staticmethod
    def _stored(path: Path) -> bytes | None:
        """The bytes of a stored document, or None when there is none. A path the file system refuses has none."""
        try:
            return path.read_bytes() if path.is_file() else None
        except OSError as problem:
            raise NotesError(500, f"The file {path} could not be read ({problem.strerror or type(problem).__name__}). It has been left as it is.") from None

    def read(self, job: str, trial: str, trial_id: str | None) -> tuple[Any, str]:
        """The saved document of a trial and its version; (None, NO_VERSION) when nothing was saved."""
        path = self.path_for(job, trial, trial_id)
        content = self._stored(path)
        if content is None:
            return None, NO_VERSION
        try:
            return json.loads(content.decode("utf-8")), version_of(content)
        except ValueError:
            raise NotesError(500, f"The notes file {path} could not be read. It has been left as it is.") from None

    def write(self, job: str, trial: str, trial_id: str | None, body: bytes, made_from: list[str]) -> str:
        """Save a trial's document if it was made from the version on disk. Returns the new version.

        The body is stored as it was sent, so the new version is the hash of
        the body: the page knows it before the answer arrives, and can name
        it in a save that follows closely (when the page is being closed).
        """
        if len(body) > MAX_BYTES:
            raise NotesError(413, "Notes for one trial are limited to 5 MB.")
        try:
            document = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise NotesError(400, "Notes must be sent as JSON.") from None
        if (
            not isinstance(document, dict)
            or not str(document.get("format", "")).startswith("review-notes@")
            or not isinstance(document.get("notes"), list)
        ):
            raise NotesError(400, 'Notes must be a "review-notes@…" document with a list of notes.')
        path = self.path_for(job, trial, trial_id)
        with self._lock:
            current = self._stored(path)
            if version_of(current) not in made_from:
                try:
                    there = None if current is None else json.loads(current.decode("utf-8"))
                except ValueError:
                    raise NotesError(500, f"The notes file {path} could not be read. It has been left as it is.") from None
                raise Conflict(there, version_of(current))
            self._replace(path, body, "notes")
        return version_of(body)

    @property
    def prefs_path(self) -> Path:
        return self.root / PREFS_FILE

    def read_prefs(self) -> tuple[Any, str]:
        """The saved preferences and their version; (None, NO_VERSION) when nothing was saved. Checked on the way out."""
        content = self._stored(self.prefs_path)
        if content is None:
            return None, NO_VERSION
        try:
            return clean_prefs(json.loads(content.decode("utf-8"))), version_of(content)
        except (ValueError, NotesError):
            raise NotesError(
                500, f"The preferences file {self.prefs_path} could not be read. It has been left as it is.", version_of(content)
            ) from None

    def write_prefs(self, body: bytes, made_from: list[str]) -> str:
        if len(body) > PREFS_MAX_BYTES:
            raise NotesError(413, "Preferences are limited to 16 KB.")
        try:
            document = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise NotesError(400, "Preferences must be sent as JSON.") from None
        content = (json.dumps(clean_prefs(document), ensure_ascii=False, indent=1) + "\n").encode("utf-8")
        with self._lock:
            current = self._stored(self.prefs_path)
            if version_of(current) not in made_from:
                try:
                    there = None if current is None else clean_prefs(json.loads(current.decode("utf-8")))
                except (ValueError, NotesError):
                    # Unreadable: nothing to hand back but its version. It is replaced only by a save that names it.
                    there = None
                raise Conflict(there, version_of(current))
            self._replace(self.prefs_path, content, "preferences")
        return version_of(content)

    def _replace(self, path: Path, content: bytes, what: str) -> None:
        temporary: str | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            # Written beside the target and moved into place, so a crash cannot leave half a file.
            handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".notes-", suffix=".tmp")
            with os.fdopen(handle, "wb") as out:
                out.write(content)
            os.chmod(temporary, 0o600)
            os.replace(temporary, path)
        except OSError as problem:
            if temporary:
                Path(temporary).unlink(missing_ok=True)
            # Say which folder and why, so the page can tell the reviewer what to fix.
            reason = problem.strerror or type(problem).__name__
            raise NotesError(507, f"The notes folder {self.root} could not be written ({reason}), so the {what} were not saved.") from None
        except BaseException:
            if temporary:
                Path(temporary).unlink(missing_ok=True)
            raise

    def index(self) -> list[dict[str, Any]]:
        """One entry per trial that has a notes file: enough for a review queue.

        A file that cannot be read, or that is not a notes document, is left
        out by itself: one bad file never hides the others.
        """
        items: list[dict[str, Any]] = []
        try:
            job_dirs = sorted(p for p in self.root.iterdir() if p.is_dir())
        except OSError:
            return items
        for job_dir in job_dirs:
            try:
                files = sorted(job_dir.glob("*.json"))
            except OSError:
                continue
            for file in files:
                try:
                    entry = self._index_entry(job_dir.name, file)
                except Exception:  # noqa: BLE001 - whatever is wrong with one file, the rest are still listed
                    continue
                if entry is not None:
                    items.append(entry)
        return items

    @staticmethod
    def _index_entry(job_folder: str, file: Path) -> dict[str, Any] | None:
        document = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(document, dict):
            return None
        name, _, trial_id = file.stem.partition("@") if not file.stem.startswith(_HASHED) else (file.stem[:65], "", file.stem[66:])
        # A long name is stored under its hash, so the name itself is taken from
        # the document, and only when it is the name that hashes to this file.
        job = _named(job_folder, document.get("job"))
        trial = _named(name, document.get("trial"))
        if job is None or trial is None:
            return None
        notes = document.get("notes")
        verdict = document.get("verdict")
        saved_id = document.get("trialId")
        return {
            "job": job,
            "trial": trial,
            "trialId": (saved_id if isinstance(saved_id, str) and saved_id else None) or trial_id or None,
            "notes": len(notes) if isinstance(notes, list) else 0,
            "verdict": verdict if isinstance(verdict, dict) else None,
            "updatedAt": file.stat().st_mtime,
        }


def _named(stored: str, claimed: Any) -> str | None:
    """The job or trial name a stored file name stands for; None when it cannot be told."""
    if not stored.startswith(_HASHED):
        return unquote(stored)
    try:
        return claimed if isinstance(claimed, str) and _safe(claimed) == stored else None
    except NotesError:
        return None


def clean_prefs(document: Any) -> dict[str, Any]:
    """The preferences document rebuilt from exactly the fields it may have; anything else is refused.

    {"format": "review-prefs@1", "guide": {"done": {"<lesson id>": true, ...}, "offer": null | "taken" | "dismissed", "at": "<lesson id>" | null}}
    """
    refused = NotesError(400, 'Preferences must be a "review-prefs@1" document: a guide with done lessons, an offer answer and a place.')
    if not isinstance(document, dict) or document.get("format") != PREFS_FORMAT or set(document) - {"format", "guide"}:
        raise refused
    guide = document.get("guide", {})
    if not isinstance(guide, dict) or set(guide) - {"done", "offer", "at"}:
        raise refused
    done = guide.get("done", {})
    if not isinstance(done, dict) or len(done) > 64:
        raise refused
    for lesson, value in done.items():
        if not isinstance(lesson, str) or not _LESSON_ID.match(lesson) or value is not True:
            raise refused
    offer = guide.get("offer")
    if offer not in _OFFER_ANSWERS:
        raise refused
    at = guide.get("at")
    if at is not None and not (isinstance(at, str) and _LESSON_ID.match(at)):
        raise refused
    return {"format": PREFS_FORMAT, "guide": {"done": {lesson: True for lesson in sorted(done)}, "offer": offer, "at": at}}


async def _read_body(receive: Any, limit: int, what: str = "Notes for one trial are limited to 5 MB.") -> bytes:
    chunks: list[bytes] = []
    size = 0
    while True:
        message = await receive()
        if message["type"] != "http.request":
            raise NotesError(400, "The request was cut short.")
        chunk = message.get("body", b"")
        size += len(chunk)
        if size > limit:
            raise NotesError(413, what)
        chunks.append(chunk)
        if not message.get("more_body"):
            return b"".join(chunks)


def is_notes_write(method: str, path: str) -> bool:
    """True for the two writes the tool accepts: one trial's notes, and the preferences."""
    return method == "PUT" and (ROUTE.match(path) is not None or path.rstrip("/") == PREFS_ROUTE)


def _from_own_page(headers: dict[bytes, bytes], allowed_hosts: set[str], what: str) -> None:
    """Refuse a write that does not come from the tool's own page, as JSON.

    A header no plain form can set, and, when the browser says where the
    request came from, this server's own address.
    """
    refusal = f"Refused: {what} can only be saved from the review tool's own page."
    if headers.get(b"x-requested-with", b"").strip().lower() != REQUESTED_WITH:
        raise NotesError(403, refusal)
    origin = headers.get(b"origin", b"").decode("latin-1").strip().lower()
    if origin and origin.removeprefix("http://") not in allowed_hosts:
        raise NotesError(403, refusal)
    if not headers.get(b"content-type", b"").lower().startswith(b"application/json"):
        raise NotesError(415, f"{what.capitalize()} must be sent as JSON.")


def _names(scope: dict) -> tuple[str, str] | None:
    """The job and trial a notes address names, each decoded exactly once.

    Read from the address as it was sent when the server gives it
    (``raw_path``), so that it does not matter how often the server decoded
    ``path`` before handing it over: decoded twice, the two different names
    "run%41" and "runA" would become one and share a notes file.
    """
    raw = scope.get("raw_path")
    if isinstance(raw, bytes):
        try:
            sent = ROUTE.match(raw.split(b"?", 1)[0].decode("ascii"))
        except UnicodeDecodeError:
            return None
        return (unquote(sent.group(1)), unquote(sent.group(2))) if sent else None
    # No raw form: the path was decoded once by the server and is taken as it is.
    route = ROUTE.match(scope["path"])
    return (route.group(1), route.group(2)) if route else None


async def handle(
    store: NotesStore | None,
    scope: dict,
    receive: Any,
    headers: dict[bytes, bytes],
    allowed_hosts: set[str],
    demo_job: str | None = None,
) -> tuple[int, bytes]:
    """Answer a /review-api/ request. Returns (status, JSON body)."""

    def reply(status: int, value: Any) -> tuple[int, bytes]:
        return status, json.dumps(value).encode("utf-8")

    path = scope["path"]
    method = scope["method"]
    try:
        if path.rstrip("/") == "/review-api/info":
            return reply(
                200,
                {"notesStore": store is not None, "notesDir": str(store.root) if store else None, "demoJob": demo_job},
            )
        if store is None:
            return reply(404, {"error": "This server keeps no notes."})
        if path.rstrip("/") == "/review-api/notes" and method in ("GET", "HEAD"):
            return reply(200, {"items": store.index()})
        if path.rstrip("/") == PREFS_ROUTE:
            if method in ("GET", "HEAD"):
                document, version = store.read_prefs()
                return reply(200, {"document": document, "version": version})
            if method == "PUT":
                _from_own_page(headers, allowed_hosts, "preferences")
                made_from = _versions(headers.get(VERSION_HEADER))
                body = await _read_body(receive, PREFS_MAX_BYTES, "Preferences are limited to 16 KB.")
                return reply(200, {"saved": True, "version": store.write_prefs(body, made_from)})
            return reply(405, {"error": "Only reading and saving preferences is possible here."})
        names = _names(scope)
        if names is None:
            return reply(404, {"error": "No such route."})
        job, trial = names
        query = dict(parse_qsl(scope.get("query_string", b"").decode("latin-1")))
        trial_id = query.get("id") or None
        if method in ("GET", "HEAD"):
            document, version = store.read(job, trial, trial_id)
            return reply(200, {"document": document, "version": version})
        if method == "PUT":
            _from_own_page(headers, allowed_hosts, "notes")
            made_from = _versions(headers.get(VERSION_HEADER))
            body = await _read_body(receive, MAX_BYTES)
            return reply(200, {"saved": True, "version": store.write(job, trial, trial_id, body, made_from)})
        return reply(405, {"error": "Only reading and saving notes is possible here."})
    except Conflict as conflict:
        return reply(
            409,
            {
                "error": "This was changed somewhere else since it was loaded (another tab or window). Nothing was written over it.",
                "document": conflict.document,
                "version": conflict.version,
            },
        )
    except NotesError as problem:
        answer: dict[str, Any] = {"error": problem.message}
        if problem.version is not None:
            answer["version"] = problem.version
        return reply(problem.status, answer)

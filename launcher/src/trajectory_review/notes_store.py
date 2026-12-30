"""Where the local tool keeps a reviewer's notes and verdicts.

The review server never writes into a trial folder. Notes are the one thing a
reviewer creates, and they have to outlast the browser tab: browsers keep their
own storage per port, so notes held only there vanish when the tool next starts
on another port. They are saved here instead, as one JSON file per trial, in
the person's own data folder (by default ~/.local/share/trajectory-review/notes).

This is the only route of the local tool that accepts a write. It is narrow on
purpose: one document per trial, a size cap, names that cannot leave the notes
folder, and a request that must come from the tool's own page.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, unquote

MAX_BYTES = 5 * 1024 * 1024
ROUTE = re.compile(r"^/review-api/notes/([^/]+)/([^/]+)/?$")
_TRIAL_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")
REQUESTED_WITH = b"trajectory-review"


def default_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "trajectory-review" / "notes"


class NotesError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _safe(name: str) -> str:
    """A file-system name for a job or trial name: no separators, never "." or ".."."""
    if not name or name in (".", "..") or len(name) > 200 or "\x00" in name:
        raise NotesError(400, "That job or trial name cannot be used for notes.")
    return quote(name, safe="")


class NotesStore:
    def __init__(self, root: Path) -> None:
        self.root = root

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

    def read(self, job: str, trial: str, trial_id: str | None) -> Any:
        path = self.path_for(job, trial, trial_id)
        if not path.is_file():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise NotesError(500, f"The notes file {path} could not be read. It has been left as it is.") from None

    def write(self, job: str, trial: str, trial_id: str | None, body: bytes) -> Path:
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
        temporary: str | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            # Written beside the target and moved into place, so a crash cannot leave half a file.
            handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".notes-", suffix=".tmp")
            with os.fdopen(handle, "w", encoding="utf-8") as out:
                json.dump(document, out, ensure_ascii=False, indent=1)
            os.chmod(temporary, 0o600)
            os.replace(temporary, path)
        except OSError as problem:
            if temporary:
                Path(temporary).unlink(missing_ok=True)
            # Say which folder and why, so the page can tell the reviewer what to fix.
            reason = problem.strerror or type(problem).__name__
            raise NotesError(507, f"The notes folder {self.root} could not be written ({reason}).") from None
        except BaseException:
            if temporary:
                Path(temporary).unlink(missing_ok=True)
            raise
        return path

    def index(self) -> list[dict[str, Any]]:
        """One entry per trial that has a notes file: enough for a review queue."""
        items: list[dict[str, Any]] = []
        if not self.root.is_dir():
            return items
        for job_dir in sorted(p for p in self.root.iterdir() if p.is_dir()):
            for file in sorted(job_dir.glob("*.json")):
                try:
                    document = json.loads(file.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if not isinstance(document, dict):
                    continue
                name, _, trial_id = file.stem.partition("@")
                verdict = document.get("verdict")
                items.append(
                    {
                        "job": unquote(job_dir.name),
                        "trial": unquote(name),
                        "trialId": document.get("trialId") or trial_id or None,
                        "notes": len(document.get("notes") or []),
                        "verdict": verdict if isinstance(verdict, dict) else None,
                        "updatedAt": file.stat().st_mtime,
                    }
                )
        return items


async def _read_body(receive: Any, limit: int) -> bytes:
    chunks: list[bytes] = []
    size = 0
    while True:
        message = await receive()
        if message["type"] != "http.request":
            raise NotesError(400, "The request was cut short.")
        chunk = message.get("body", b"")
        size += len(chunk)
        if size > limit:
            raise NotesError(413, "Notes for one trial are limited to 5 MB.")
        chunks.append(chunk)
        if not message.get("more_body"):
            return b"".join(chunks)


def is_notes_write(method: str, path: str) -> bool:
    return method == "PUT" and ROUTE.match(path) is not None


async def handle(
    store: NotesStore | None,
    scope: dict,
    receive: Any,
    headers: dict[bytes, bytes],
    allowed_hosts: set[str],
) -> tuple[int, bytes]:
    """Answer a /review-api/ request. Returns (status, JSON body)."""

    def reply(status: int, value: Any) -> tuple[int, bytes]:
        return status, json.dumps(value).encode("utf-8")

    path = scope["path"]
    method = scope["method"]
    try:
        if path.rstrip("/") == "/review-api/info":
            return reply(200, {"notesStore": store is not None, "notesDir": str(store.root) if store else None})
        if store is None:
            return reply(404, {"error": "This server keeps no notes."})
        if path.rstrip("/") == "/review-api/notes" and method in ("GET", "HEAD"):
            return reply(200, {"items": store.index()})
        route = ROUTE.match(path)
        if route is None:
            return reply(404, {"error": "No such route."})
        job, trial = unquote(route.group(1)), unquote(route.group(2))
        query = dict(parse_qsl(scope.get("query_string", b"").decode("latin-1")))
        trial_id = query.get("id") or None
        if method in ("GET", "HEAD"):
            return reply(200, {"document": store.read(job, trial, trial_id)})
        if method == "PUT":
            # A write must come from the tool's own page: a header no plain form
            # can set, and, when the browser says where the request came from,
            # this server's own address.
            if headers.get(b"x-requested-with", b"").strip().lower() != REQUESTED_WITH:
                raise NotesError(403, "Refused: notes can only be saved from the review tool's own page.")
            origin = headers.get(b"origin", b"").decode("latin-1").strip().lower()
            if origin and origin.removeprefix("http://") not in allowed_hosts:
                raise NotesError(403, "Refused: notes can only be saved from the review tool's own page.")
            if not headers.get(b"content-type", b"").lower().startswith(b"application/json"):
                raise NotesError(415, "Notes must be sent as JSON.")
            body = await _read_body(receive, MAX_BYTES)
            store.write(job, trial, trial_id, body)
            return reply(200, {"saved": True})
        return reply(405, {"error": "Only reading and saving notes is possible here."})
    except NotesError as problem:
        return reply(problem.status, {"error": problem.message})

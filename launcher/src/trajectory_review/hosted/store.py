"""Accounts, sessions and shares: one SQLite file and one folder per share.

Layout of the data directory::

    meta.sqlite3                       users, api_keys, sessions, shares
    shares/<share_id>/jobs/<job>/<trial>/...
    tmp/                               uploads being received

Secrets are never stored: an API key and a session cookie are both random
values, and only their SHA-256 is kept. They are long random strings, so a
plain hash is enough (there is nothing to guess, so nothing to slow down).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import string
import threading
import time
from dataclasses import dataclass
from pathlib import Path

KEY_PREFIX = "trv_"
_KEY_SHAPE = re.compile(r"^trv_[A-Za-z0-9_-]{43}$")
_HANDLE_SHAPE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,38}$")
SHARE_ID_SHAPE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_ID_ALPHABET = string.ascii_letters + string.digits
SHARE_ID_LENGTH = 22
SESSION_SECONDS = 30 * 24 * 3600
VISIBILITIES = ("private", "unlisted", "public")
TITLE_LIMIT = 200

_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    handle TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('private', 'unlisted', 'public')),
    job TEXT NOT NULL,
    trials TEXT NOT NULL,
    summary TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    file_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_by_user ON shares(user_id, created_at);
CREATE INDEX IF NOT EXISTS shares_public ON shares(visibility, created_at);
"""


class StoreError(Exception):
    """A problem the operator or caller can fix; the message says how."""


@dataclass(frozen=True)
class User:
    id: int
    handle: str


@dataclass(frozen=True)
class Share:
    id: str
    user_id: int
    owner: str
    title: str
    visibility: str
    job: str
    trials: list[str]
    summary: str
    size_bytes: int
    file_count: int
    created_at: int


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8", "replace")).hexdigest()


def new_share_id() -> str:
    """22 letters and digits: about 131 random bits. An unlisted link is only as secret as this."""
    return "".join(secrets.choice(_ID_ALPHABET) for _ in range(SHARE_ID_LENGTH))


def clean_title(title: str | None, fallback: str) -> str:
    """A title as one line of printable text, at most TITLE_LIMIT characters."""
    text = "".join(c if c.isprintable() else " " for c in (title or ""))
    text = " ".join(text.split())[:TITLE_LIMIT].strip()
    return text or fallback[:TITLE_LIMIT] or "Untitled"


class Store:
    def __init__(self, data_dir: Path) -> None:
        self.root = Path(data_dir).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        for name in ("shares", "tmp"):
            (self.root / name).mkdir(exist_ok=True)
        try:
            # Other accounts on the machine have no business in here.
            os.chmod(self.root, 0o700)
        except OSError:
            pass
        self._lock = threading.RLock()
        database = self.root / "meta.sqlite3"
        self._db = sqlite3.connect(database, check_same_thread=False, isolation_level=None, timeout=30)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._db.executescript(_SCHEMA)
        try:
            os.chmod(database, 0o600)
        except OSError:
            pass

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # --- folders -----------------------------------------------------------

    @property
    def shares_dir(self) -> Path:
        return self.root / "shares"

    @property
    def tmp_dir(self) -> Path:
        return self.root / "tmp"

    def share_dir(self, share_id: str) -> Path:
        if not SHARE_ID_SHAPE.match(share_id):
            raise StoreError("Not a share id.")
        return self.shares_dir / share_id

    def jobs_dir(self, share_id: str) -> Path:
        return self.share_dir(share_id) / "jobs"

    def clear_leftovers(self) -> None:
        """Remove what an interrupted upload or delete left behind. Call at start-up only."""
        for entry in self.tmp_dir.iterdir():
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
        for entry in self.shares_dir.iterdir():
            # Half-received uploads, half-removed shares, and a folder whose
            # record was never written (a crash at the last step of an upload):
            # none of them can be reached through the server.
            if entry.name.startswith(".") or self.get_share(entry.name) is None:
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    entry.unlink(missing_ok=True)

    # --- users and keys ----------------------------------------------------

    def _user(self, handle: str) -> User:
        row = self._db.execute("SELECT id, handle FROM users WHERE handle = ?", (handle,)).fetchone()
        if row is None:
            raise StoreError(f"No user called {handle!r}.")
        return User(row["id"], row["handle"])

    def _issue_key(self, user_id: int) -> str:
        key = KEY_PREFIX + secrets.token_urlsafe(32)
        self._db.execute(
            "INSERT INTO api_keys (user_id, key_hash, created_at) VALUES (?, ?, ?)",
            (user_id, _hash(key), int(time.time())),
        )
        return key

    def add_user(self, handle: str) -> tuple[User, str]:
        """Create a user and their first API key. The key is returned once and not stored."""
        if not _HANDLE_SHAPE.match(handle):
            raise StoreError(
                "A handle is 1 to 39 characters: lower-case letters, digits, '-' and '_', "
                "starting with a letter or digit."
            )
        with self._lock:
            try:
                cursor = self._db.execute(
                    "INSERT INTO users (handle, created_at) VALUES (?, ?)", (handle, int(time.time()))
                )
            except sqlite3.IntegrityError:
                raise StoreError(f"A user called {handle!r} already exists.") from None
            user = User(int(cursor.lastrowid or 0), handle)
            return user, self._issue_key(user.id)

    def add_key(self, handle: str) -> str:
        with self._lock:
            return self._issue_key(self._user(handle).id)

    def revoke_keys(self, handle: str) -> int:
        """Revoke every key of a user and sign them out everywhere. Their shares stay."""
        with self._lock:
            user = self._user(handle)
            cursor = self._db.execute(
                "UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (int(time.time()), user.id),
            )
            self._db.execute("DELETE FROM sessions WHERE user_id = ?", (user.id,))
            return cursor.rowcount

    def list_users(self) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                """
                SELECT u.handle, u.created_at,
                       (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id AND k.revoked_at IS NULL) AS active_keys,
                       (SELECT COUNT(*) FROM shares s WHERE s.user_id = u.id) AS shares,
                       (SELECT COALESCE(SUM(size_bytes), 0) FROM shares s WHERE s.user_id = u.id) AS bytes
                FROM users u ORDER BY u.created_at, u.id
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def user_for_key(self, key: str) -> User | None:
        if not _KEY_SHAPE.match(key):
            return None
        with self._lock:
            row = self._db.execute(
                """
                SELECT u.id, u.handle FROM api_keys k JOIN users u ON u.id = k.user_id
                WHERE k.key_hash = ? AND k.revoked_at IS NULL
                """,
                (_hash(key),),
            ).fetchone()
        return User(row["id"], row["handle"]) if row else None

    # --- sessions ----------------------------------------------------------

    def create_session(self, user_id: int) -> str:
        """A new session for a browser. The value goes in the cookie; only its hash is kept."""
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        with self._lock:
            self._db.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
            self._db.execute(
                "INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
                (_hash(token), user_id, now, now + SESSION_SECONDS),
            )
        return token

    def user_for_session(self, token: str) -> User | None:
        if not token or len(token) > 200:
            return None
        with self._lock:
            row = self._db.execute(
                """
                SELECT u.id, u.handle FROM sessions s JOIN users u ON u.id = s.user_id
                WHERE s.id_hash = ? AND s.expires_at > ?
                """,
                (_hash(token), int(time.time())),
            ).fetchone()
        return User(row["id"], row["handle"]) if row else None

    def delete_session(self, token: str) -> None:
        if not token:
            return
        with self._lock:
            self._db.execute("DELETE FROM sessions WHERE id_hash = ?", (_hash(token),))

    # --- shares ------------------------------------------------------------

    _SHARE_COLUMNS = (
        "s.id, s.user_id, u.handle AS owner, s.title, s.visibility, s.job, s.trials, s.summary, "
        "s.size_bytes, s.file_count, s.created_at"
    )

    @staticmethod
    def _share(row: sqlite3.Row) -> Share:
        return Share(
            id=row["id"],
            user_id=row["user_id"],
            owner=row["owner"],
            title=row["title"],
            visibility=row["visibility"],
            job=row["job"],
            trials=json.loads(row["trials"]),
            summary=row["summary"],
            size_bytes=row["size_bytes"],
            file_count=row["file_count"],
            created_at=row["created_at"],
        )

    def usage(self, user_id: int) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(SUM(size_bytes), 0) FROM shares WHERE user_id = ?", (user_id,)
            ).fetchone()
        return int(row[0])

    def count_shares(self, user_id: int) -> int:
        with self._lock:
            row = self._db.execute("SELECT COUNT(*) FROM shares WHERE user_id = ?", (user_id,)).fetchone()
        return int(row[0])

    def add_share(
        self,
        share_id: str,
        user: User,
        *,
        title: str,
        visibility: str,
        job: str,
        trials: list[str],
        summary: str,
        size_bytes: int,
        file_count: int,
    ) -> Share:
        if visibility not in VISIBILITIES:
            raise StoreError("Visibility must be private, unlisted or public.")
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO shares (id, user_id, title, visibility, job, trials, summary, size_bytes, file_count, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (share_id, user.id, title, visibility, job, json.dumps(trials), summary, size_bytes, file_count, now),
            )
        return Share(share_id, user.id, user.handle, title, visibility, job, trials, summary, size_bytes, file_count, now)

    def get_share(self, share_id: str) -> Share | None:
        if not SHARE_ID_SHAPE.match(share_id):
            return None
        with self._lock:
            row = self._db.execute(
                f"SELECT {self._SHARE_COLUMNS} FROM shares s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
                (share_id,),
            ).fetchone()
        return self._share(row) if row else None

    def list_shares(self, user_id: int | None = None) -> list[Share]:
        """A person's shares, newest first; every share when ``user_id`` is None (operator only)."""
        where, values = ("WHERE s.user_id = ?", (user_id,)) if user_id is not None else ("", ())
        with self._lock:
            rows = self._db.execute(
                f"SELECT {self._SHARE_COLUMNS} FROM shares s JOIN users u ON u.id = s.user_id {where} "
                "ORDER BY s.created_at DESC, s.rowid DESC",
                values,
            ).fetchall()
        return [self._share(row) for row in rows]

    def list_public(self, limit: int, offset: int) -> list[Share]:
        with self._lock:
            rows = self._db.execute(
                f"SELECT {self._SHARE_COLUMNS} FROM shares s JOIN users u ON u.id = s.user_id "
                "WHERE s.visibility = 'public' ORDER BY s.created_at DESC, s.rowid DESC LIMIT ? OFFSET ?",
                (limit, offset),
            ).fetchall()
        return [self._share(row) for row in rows]

    def update_share(self, share_id: str, *, title: str | None = None, visibility: str | None = None) -> None:
        if visibility is not None and visibility not in VISIBILITIES:
            raise StoreError("Visibility must be private, unlisted or public.")
        with self._lock:
            if title is not None:
                self._db.execute("UPDATE shares SET title = ? WHERE id = ?", (title, share_id))
            if visibility is not None:
                self._db.execute("UPDATE shares SET visibility = ? WHERE id = ?", (visibility, share_id))

    def delete_share(self, share_id: str) -> bool:
        """Remove a share: its record first, so it stops being served, then its files."""
        if not SHARE_ID_SHAPE.match(share_id):
            return False
        with self._lock:
            removed = self._db.execute("DELETE FROM shares WHERE id = ?", (share_id,)).rowcount > 0
        folder = self.shares_dir / share_id
        if folder.exists():
            # Renamed out of the way in one step, then removed, so a half-removed
            # folder is never sitting under a share's name.
            doomed = self.shares_dir / f".deleted-{share_id}-{secrets.token_hex(4)}"
            try:
                os.rename(folder, doomed)
            except OSError:
                doomed = folder
            shutil.rmtree(doomed, ignore_errors=True)
        return removed

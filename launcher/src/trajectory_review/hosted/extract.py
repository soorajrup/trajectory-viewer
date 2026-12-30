"""Unpack an uploaded archive, treating every byte of it as hostile.

An upload is a gzip-compressed tar of one job: ``<job>/<trial>/...``. Nothing
in the archive is trusted:

- Names: absolute paths, ``..``, backslashes, control characters and over-long
  names are refused. Files are created by this code under a new, empty folder,
  one path component at a time, so nothing in the archive can point elsewhere.
- Kinds: only regular files and folders. A symbolic link, hard link, device,
  pipe or anything else refuses the whole upload.
- Size: the limits are applied while reading. The decompressed stream is
  counted as it is produced, each file's bytes as they are written, and the
  entries as they appear, so a small archive that expands enormously is cut
  off at the limit instead of filling the disk or memory first.
- On any refusal or error everything written so far is removed.

``tarfile``'s own extraction is never used; only its reading of headers.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import shutil
import tarfile
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

MB = 1024 * 1024

# Extended headers (long names, pax records) are read into memory by tarfile,
# so their size is capped before that happens.
MAX_HEADER_BYTES = 64 * 1024
MAX_DEPTH = 40
MAX_COMPONENT_BYTES = 255
MAX_PATH_BYTES = 2048
_CHUNK = 256 * 1024
_RESULT_JSON_LIMIT = 8 * MB


@dataclass(frozen=True)
class Limits:
    max_upload_bytes: int = 200 * MB
    max_extracted_bytes: int = 1024 * MB
    max_files: int = 20_000
    quota_bytes: int = 5 * 1024 * MB
    # One file. Harbor's server reads some files whole (a trial's trajectory,
    # its result), and a parsed JSON file takes many times its size in memory,
    # so JSON files have a lower limit of their own.
    max_file_bytes: int = 64 * MB
    max_json_bytes: int = 32 * MB
    max_shares: int = 1000


class UploadRejected(Exception):
    """The upload is refused. ``status`` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


# What every file and folder is counted as on top of its content, for limits
# and quota: a million empty files are not free to keep.
ENTRY_COST = 4096


@dataclass(frozen=True)
class Extracted:
    job: str
    trials: list[str]
    size_bytes: int  # content
    file_count: int
    charged_bytes: int  # content plus ENTRY_COST per file and folder: what counts against limits


class _Bounded:
    """A read-only stream that refuses to produce more than ``budget`` bytes."""

    def __init__(self, raw: BinaryIO, budget: int, message: str) -> None:
        self._raw = raw
        self._left = budget
        self._message = message

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0 or size > _CHUNK:
            size = _CHUNK
        data = self._raw.read(size)
        self._left -= len(data)
        if self._left < 0:
            raise UploadRejected(self._message, 413)
        return data


class _CheckedTarInfo(tarfile.TarInfo):
    """Header reading that refuses oversized extended headers before loading them."""

    def _proc_member(self, archive):  # type: ignore[override]
        if self.type in (
            tarfile.GNUTYPE_LONGNAME,
            tarfile.GNUTYPE_LONGLINK,
            tarfile.XHDTYPE,
            tarfile.XGLTYPE,
            tarfile.SOLARIS_XHDTYPE,
        ) and self.size > MAX_HEADER_BYTES:
            raise UploadRejected("The archive holds an oversized header.")
        if self.type == tarfile.GNUTYPE_SPARSE:
            raise UploadRejected("The archive holds a sparse file, which is not accepted.")
        return super()._proc_member(archive)

    # Sparse files written the pax way carry a map of holes that tarfile reads
    # into memory in full, however long it is. None of the three forms is accepted.
    def _refuse_sparse(self, *args, **kwargs):
        raise UploadRejected("The archive holds a sparse file, which is not accepted.")

    _proc_gnusparse_00 = _refuse_sparse  # type: ignore[assignment]
    _proc_gnusparse_01 = _refuse_sparse  # type: ignore[assignment]
    _proc_gnusparse_10 = _refuse_sparse  # type: ignore[assignment]
    _proc_sparse = _refuse_sparse  # type: ignore[assignment]


def safe_parts(name: str) -> list[str]:
    """The path components of an archive entry, or a refusal.

    ``./a/b/`` and ``a/b`` are the same entry. Everything that could name a
    place outside the folder being filled is refused, not repaired.
    """
    if "\x00" in name or "\\" in name:
        raise UploadRejected("The archive holds a name with a backslash or a null character.")
    if name.startswith("/") or (len(name) > 1 and name[1] == ":"):
        raise UploadRejected("The archive holds an absolute path.")
    if len(name.encode("utf-8", "surrogateescape")) > MAX_PATH_BYTES:
        raise UploadRejected("The archive holds a path that is too long.")
    parts = [part for part in name.split("/") if part not in ("", ".")]
    for part in parts:
        if part == "..":
            raise UploadRejected("The archive holds a path with '..' in it.")
        if any(ord(c) < 32 or ord(c) == 127 for c in part):
            raise UploadRejected("The archive holds a name with control characters.")
        try:
            encoded = part.encode("utf-8")
        except UnicodeEncodeError:
            raise UploadRejected("The archive holds a name that is not valid UTF-8.") from None
        if len(encoded) > MAX_COMPONENT_BYTES:
            raise UploadRejected("The archive holds a name that is too long.")
    if len(parts) > MAX_DEPTH:
        raise UploadRejected("The archive holds folders nested too deeply.")
    return parts


def is_trial(folder: Path) -> bool:
    """Same rule as the local tool: result.json or config.json beside agent/ or verifier/."""
    has_record = (folder / "result.json").is_file() or (folder / "config.json").is_file()
    return has_record and ((folder / "agent").is_dir() or (folder / "verifier").is_dir())


def _make_dirs(root: Path, parts: list[str]) -> tuple[Path, int]:
    """Create ``root/parts...`` one component at a time; no component may be anything but a folder.

    Returns the folder and how many folders had to be made.
    """
    here = root
    made = 0
    for part in parts:
        here = here / part
        try:
            os.mkdir(here, 0o755)
            made += 1
        except FileExistsError:
            if here.is_symlink() or not here.is_dir():
                raise UploadRejected("The archive uses one name as both a file and a folder.") from None
    return here, made


def extract(archive: BinaryIO, destination: Path, limits: Limits, *, byte_budget: int | None = None) -> Extracted:
    """Unpack ``archive`` (gzip tar) into ``destination``, which must not exist yet.

    ``byte_budget`` (for example what is left of a person's quota) lowers the
    extracted-size limit. On any failure ``destination`` is removed and
    UploadRejected is raised.
    """
    allowed = limits.max_extracted_bytes if byte_budget is None else min(limits.max_extracted_bytes, byte_budget)
    over_size = (
        f"The upload unpacks to more than the {limits.max_extracted_bytes // MB} MB limit."
        if allowed == limits.max_extracted_bytes
        else "The upload would take you over your storage quota. Delete a share to make room."
    )
    destination.mkdir(parents=True, mode=0o755)
    try:
        return _extract(archive, destination, limits, allowed, over_size)
    except UploadRejected:
        shutil.rmtree(destination, ignore_errors=True)
        raise
    except (tarfile.TarError, gzip.BadGzipFile, zlib.error, EOFError, UnicodeError) as problem:
        shutil.rmtree(destination, ignore_errors=True)
        raise UploadRejected(f"The upload is not a readable gzip tar archive ({type(problem).__name__}).") from None
    except BaseException:
        shutil.rmtree(destination, ignore_errors=True)
        raise


def _extract(archive: BinaryIO, destination: Path, limits: Limits, allowed: int, over_size: str) -> Extracted:
    # Everything the archive expands to passes through this counter: file
    # bytes, headers and padding. Headers and padding are at most 1.5 KB per
    # entry, plus tar's end-of-archive padding.
    stream_budget = allowed + limits.max_files * 1536 + 4 * MB
    unzipped = gzip.GzipFile(fileobj=archive, mode="rb")
    bounded = _Bounded(unzipped, stream_budget, over_size)

    written = 0  # content bytes
    charged = 0  # content plus ENTRY_COST per file and folder made
    entries = 0
    files = 0
    top: str | None = None
    with tarfile.open(fileobj=bounded, mode="r|", tarinfo=_CheckedTarInfo) as tar:  # type: ignore[call-overload]
        for member in tar:
            entries += 1
            if entries > limits.max_files:
                raise UploadRejected(f"The upload holds more than {limits.max_files} files and folders.", 413)
            parts = safe_parts(member.name)
            if not parts:
                if member.isdir():
                    continue  # "./"
                raise UploadRejected("The archive holds an entry with no name.")
            if member.size < 0:
                raise UploadRejected("The archive holds an entry with a negative size.")
            if top is None:
                if parts[0].startswith("."):
                    raise UploadRejected("The job folder's name cannot start with a dot.")
                top = parts[0]
            elif parts[0] != top:
                raise UploadRejected(
                    "The archive holds more than one top-level folder. Share one job at a time: "
                    "the archive must be <job>/<trial>/..."
                )
            if member.isdir():
                charged += ENTRY_COST * _make_dirs(destination, parts)[1]
                if charged > allowed:
                    raise UploadRejected(over_size, 413)
                continue
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
                kind = (
                    "a symbolic link" if member.issym()
                    else "a hard link" if member.islnk()
                    else "a device, pipe or other special file"
                )
                raise UploadRejected(f"The archive holds {kind} ({'/'.join(parts)}). Only files and folders are accepted.")
            if len(parts) < 2:
                raise UploadRejected("The archive holds a file at the top level. It must be <job>/<trial>/...")
            one_file = limits.max_json_bytes if parts[-1].lower().endswith(".json") else limits.max_file_bytes
            too_large = UploadRejected(
                f"{'/'.join(parts)} is larger than the {one_file // MB} MB limit for one "
                f"{'JSON ' if one_file == limits.max_json_bytes else ''}file.",
                413,
            )
            if member.size > one_file:
                raise too_large
            if charged + member.size + ENTRY_COST > allowed:
                raise UploadRejected(over_size, 413)

            folder, made = _make_dirs(destination, parts[:-1])
            charged += ENTRY_COST * (made + 1)
            source = tar.extractfile(member)
            if source is None:
                raise UploadRejected("The archive holds an unreadable entry.")
            target = folder / parts[-1]
            try:
                descriptor = os.open(
                    target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o644
                )
            except FileExistsError:
                raise UploadRejected(f"The archive holds the same path twice ({'/'.join(parts)}).") from None
            with os.fdopen(descriptor, "wb") as out:
                size = 0
                while True:
                    chunk = source.read(_CHUNK)
                    if not chunk:
                        break
                    size += len(chunk)
                    written += len(chunk)
                    charged += len(chunk)
                    if size > one_file:
                        raise too_large
                    if charged > allowed:
                        raise UploadRejected(over_size, 413)
                    out.write(chunk)
            files += 1

    if top is None:
        raise UploadRejected("The upload is empty.")
    job_dir = destination / top
    trials = sorted(
        entry.name
        for entry in job_dir.iterdir()
        if entry.is_dir() and not entry.name.startswith(".") and is_trial(entry)
    )
    if not trials:
        raise UploadRejected(
            "The upload holds no trial. A trial is a folder with result.json or config.json "
            "beside agent/ or verifier/; the archive must be <job>/<trial>/..."
        )
    return Extracted(job=top, trials=trials, size_bytes=written, file_count=files, charged_bytes=charged)


def _reward(result_file: Path) -> float | None:
    """The trial's reward from its result.json, or None when there is none to read."""
    try:
        if result_file.stat().st_size > _RESULT_JSON_LIMIT:
            return None
        rewards = (json.loads(result_file.read_text(encoding="utf-8")).get("verifier_result") or {}).get("rewards")
    except Exception:
        # Unreadable, not JSON, not the expected shape, nested too deeply: no reward to show.
        return None
    if not isinstance(rewards, dict):
        return None
    value = rewards.get("reward")
    if value is None and len(rewards) == 1:
        value = next(iter(rewards.values()))
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def _number(value: float) -> str:
    return str(int(value)) if value == int(value) and abs(value) < 1e15 else f"{value:.3g}"


def summarize(job_dir: Path, trials: list[str]) -> str:
    """One line about a share for link previews, for example "2 trials · reward 0 and 1"."""
    count = len(trials)
    text = f"{count} trial{'s' if count != 1 else ''}"
    rewards = sorted({r for r in (_reward(job_dir / name / "result.json") for name in trials) if r is not None})
    if not rewards:
        return text
    if len(rewards) == 1:
        return f"{text} · reward {_number(rewards[0])}"
    if len(rewards) == 2:
        return f"{text} · reward {_number(rewards[0])} and {_number(rewards[1])}"
    return f"{text} · rewards from {_number(rewards[0])} to {_number(rewards[-1])}"

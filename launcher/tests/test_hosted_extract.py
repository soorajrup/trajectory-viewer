"""Unpacking an upload: every hostile archive is refused and leaves nothing behind."""

from __future__ import annotations

import gzip
import io
import tarfile
from pathlib import Path

import pytest

from conftest import archive, everything_under, trial_entries
from trajectory_review.hosted import extract as extract_module
from trajectory_review.hosted.extract import ENTRY_COST, MB, Limits, UploadRejected, extract, safe_parts, summarize


def unpack(tmp_path: Path, body: bytes, limits: Limits | None = None, **options):
    return extract(io.BytesIO(body), tmp_path / "out" / "jobs", limits or Limits(), **options)


def refused(tmp_path: Path, body: bytes, limits: Limits | None = None, **options) -> UploadRejected:
    with pytest.raises(UploadRejected) as info:
        unpack(tmp_path, body, limits, **options)
    # Whatever was written before the refusal is gone.
    assert not (tmp_path / "out" / "jobs").exists()
    return info.value


def member(name: str, kind: bytes, linkname: str = "") -> tuple[tarfile.TarInfo, None]:
    info = tarfile.TarInfo(name)
    info.type = kind
    info.linkname = linkname
    return info, None


def test_a_good_archive_is_unpacked_as_plain_files(tmp_path: Path):
    entries = {**trial_entries("job-a", "trial-1"), **trial_entries("job-a", "trial-2", reward=0)}
    entries["job-a/config.json"] = b'{"job_name": "job-a"}'
    done = unpack(tmp_path, archive(entries))
    assert (done.job, done.trials, done.file_count) == ("job-a", ["trial-1", "trial-2"], 7)
    assert done.size_bytes == sum(len(content) for content in entries.values())
    root = tmp_path / "out" / "jobs"
    assert (root / "job-a" / "trial-1" / "agent" / "note.txt").read_text() == "inside the trial"
    assert not any(path.is_symlink() for path in root.rglob("*"))


def test_names_written_with_a_leading_dot_slash_are_the_same_entries(tmp_path: Path):
    entries = {"./" + name: content for name, content in trial_entries().items()}
    assert unpack(tmp_path, archive(entries)).trials == ["trial-1"]


@pytest.mark.parametrize(
    "name",
    [
        "../evil.txt",
        "job-a/../../evil.txt",
        "job-a/trial-1/../../../evil.txt",
        "/etc/evil.txt",
        "job-a/trial-1/agent/..",
        "C:\\evil.txt",
        "job-a\\..\\..\\evil.txt",
        "job-a/trial-1/a\nb",
        "job-a/" + "d/" * 60 + "deep.txt",
        "job-a/trial-1/" + "n" * 300,
    ],
)
def test_a_path_that_could_leave_the_folder_refuses_the_upload(tmp_path: Path, name: str):
    body = archive(trial_entries(), members=[(tarfile.TarInfo(name), b"EVIL")])
    refused(tmp_path, body)
    assert not any("evil" in entry for entry in everything_under(tmp_path))
    assert not (tmp_path.parent / "evil.txt").exists()


@pytest.mark.parametrize("path", ["../../evil.txt", "/tmp/evil.txt", "job-a/trial-1/a\x00b", "job-a/trial-1/../../../evil.txt"])
def test_a_hostile_name_carried_in_an_extended_header_is_refused(tmp_path: Path, path: str):
    """A pax record overrides the name in the plain header, so that is where a careful attacker hides one."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz", format=tarfile.PAX_FORMAT) as tar:
        for name, content in trial_entries().items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
        info = tarfile.TarInfo("job-a/trial-1/agent/innocent.txt")
        info.pax_headers = {"path": path}
        info.size = 4
        tar.addfile(info, io.BytesIO(b"EVIL"))
    refused(tmp_path, buffer.getvalue())
    assert not any("evil" in entry for entry in everything_under(tmp_path))


def test_long_and_non_latin_names_survive(tmp_path: Path):
    long_name = "job-a/trial-1/agent/" + "/".join(["folder-with-a-long-name"] * 8) + "/实验-结果.txt"
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz", format=tarfile.PAX_FORMAT) as tar:
        for name, content in {**trial_entries(), long_name: b"kept"}.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    unpack(tmp_path, buffer.getvalue())
    assert (tmp_path / "out" / "jobs" / long_name).read_bytes() == b"kept"


@pytest.mark.parametrize("name", ["../x", "a/../b", "/abs", "a\\b", "a/\x7f", "..", "a/b/..", "a/b\x00c"])
def test_safe_parts_refuses(name: str):
    with pytest.raises(UploadRejected):
        safe_parts(name)


def test_safe_parts_accepts_ordinary_names():
    assert safe_parts("./job/trial/agent/trajectory.json") == ["job", "trial", "agent", "trajectory.json"]
    assert safe_parts("job/实验/a b#c%.txt") == ["job", "实验", "a b#c%.txt"]


@pytest.mark.parametrize(
    ("kind", "link", "words"),
    [
        (tarfile.SYMTYPE, "/etc/passwd", "symbolic link"),
        (tarfile.SYMTYPE, "../../../outside.txt", "symbolic link"),
        (tarfile.LNKTYPE, "job-a/trial-1/result.json", "hard link"),
        (tarfile.LNKTYPE, "/etc/passwd", "hard link"),
        (tarfile.CHRTYPE, "", "special file"),
        (tarfile.BLKTYPE, "", "special file"),
        (tarfile.FIFOTYPE, "", "special file"),
    ],
)
def test_links_devices_and_pipes_refuse_the_upload(tmp_path: Path, kind: bytes, link: str, words: str):
    body = archive(trial_entries(), members=[member("job-a/trial-1/agent/thing", kind, link)])
    assert words in str(refused(tmp_path, body))


def test_a_file_written_through_an_earlier_symlink_entry_is_impossible(tmp_path: Path):
    """The classic two-step: a link named 'x' pointing outside, then a file 'x/evil'."""
    outside = tmp_path / "outside"
    outside.mkdir()
    body = archive(
        trial_entries(),
        members=[
            member("job-a/trial-1/x", tarfile.SYMTYPE, str(outside)),
            (tarfile.TarInfo("job-a/trial-1/x/evil.txt"), b"EVIL"),
        ],
    )
    refused(tmp_path, body)
    assert list(outside.iterdir()) == []


def test_the_same_path_twice_refuses_the_upload(tmp_path: Path):
    body = archive(trial_entries(), members=[(tarfile.TarInfo("job-a/trial-1/agent/note.txt"), b"second")])
    assert "twice" in str(refused(tmp_path, body))


def test_one_name_as_file_and_folder_refuses_the_upload(tmp_path: Path):
    body = archive(trial_entries(), members=[(tarfile.TarInfo("job-a/trial-1/agent/note.txt/inner"), b"x")])
    refused(tmp_path, body)


def test_more_than_one_top_level_folder_is_refused(tmp_path: Path):
    body = archive({**trial_entries("job-a"), **trial_entries("job-b")})
    assert "one job at a time" in str(refused(tmp_path, body))


def test_a_file_at_the_top_level_is_refused(tmp_path: Path):
    refused(tmp_path, archive({"loose.txt": b"x"}))


def test_an_upload_with_no_trial_is_refused(tmp_path: Path):
    assert "no trial" in str(refused(tmp_path, archive({"job-a/readme/notes.txt": b"x"})))
    # result.json alone is not a trial: agent/ or verifier/ must sit beside it.
    assert "no trial" in str(refused(tmp_path, archive({"job-a/trial-1/result.json": b"{}"})))


@pytest.mark.parametrize("body", [b"", b"not an archive at all", gzip.compress(b"not a tar " * 200), b"\x1f\x8b\x08\x00trunc"])
def test_something_that_is_not_a_gzip_tar_is_refused(tmp_path: Path, body: bytes):
    refused(tmp_path, body)


def test_a_truncated_archive_is_refused(tmp_path: Path):
    whole = archive(trial_entries(extra={"agent/big.bin": bytes(range(256)) * 400}))
    refused(tmp_path, whole[: len(whole) // 2])


# --- limits, applied while unpacking -------------------------------------------


class Counting:
    """Counts what the unpacker reads from the decompressed stream."""

    def __init__(self, monkeypatch) -> None:
        self.read = 0
        original = extract_module._Bounded.read
        counter = self

        def counted(self, size: int = -1) -> bytes:
            data = original(self, size)
            counter.read += len(data)
            return data

        monkeypatch.setattr(extract_module._Bounded, "read", counted)


def test_a_tar_bomb_is_cut_off_at_the_limit_not_after(tmp_path: Path, monkeypatch):
    # 64 MB of zeros packs into about 64 KB.
    body = archive(trial_entries(extra={"agent/zeros.bin": b"\x00" * (64 * MB)}))
    assert len(body) < MB
    counting = Counting(monkeypatch)
    problem = refused(tmp_path, body, Limits(max_extracted_bytes=2 * MB))
    assert problem.status == 413 and "2 MB" in str(problem)
    # The refusal came when the file's header was seen; its 64 MB were never read.
    assert counting.read < 4 * MB


def test_many_small_files_stop_at_the_size_limit(tmp_path: Path, monkeypatch):
    entries = trial_entries()
    for index in range(400):
        entries[f"job-a/trial-1/agent/part-{index:04d}.bin"] = b"\x01" * 8192
    counting = Counting(monkeypatch)
    problem = refused(tmp_path, archive(entries), Limits(max_extracted_bytes=MB, max_files=20_000))
    assert problem.status == 413
    assert counting.read < 2 * MB  # stopped near 1 MB of the 3.2 MB


def test_the_stream_is_bounded_even_when_headers_understate_sizes(tmp_path: Path):
    """A gzip stream that keeps producing data past the limit is cut off by the stream counter."""
    limits = Limits(max_extracted_bytes=64 * 1024, max_files=10)
    budget = limits.max_extracted_bytes + limits.max_files * 1536 + 4 * MB
    # Thousands of valid, empty entries: no file bytes at all, only headers.
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for index in range(12_000):
            info = tarfile.TarInfo(f"job-a/trial-1/d{index}")
            info.type = tarfile.DIRTYPE
            tar.addfile(info)
    assert len(gzip.decompress(buffer.getvalue())) > budget
    problem = refused(tmp_path, buffer.getvalue(), limits)
    assert problem.status == 413


def test_too_many_entries_is_refused_while_reading(tmp_path: Path, monkeypatch):
    entries = trial_entries()
    for index in range(500):
        entries[f"job-a/trial-1/agent/f{index:04d}"] = b"x"
    counting = Counting(monkeypatch)
    problem = refused(tmp_path, archive(entries), Limits(max_files=50))
    assert problem.status == 413 and "more than 50" in str(problem)
    assert counting.read < 200 * 1024  # 50 entries, not 500


def test_an_oversized_extended_header_is_refused_before_it_is_loaded(tmp_path: Path, monkeypatch):
    """tarfile reads pax and long-name headers into memory; a 32 MB one must not get that far."""
    for kind in (tarfile.XHDTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.XGLTYPE):
        raw = io.BytesIO()
        header = tarfile.TarInfo("././@PaxHeader")
        header.type = kind
        header.size = 32 * MB
        raw.write(header.tobuf(format=tarfile.GNU_FORMAT))
        raw.write(b"\x00" * (32 * MB))
        raw.write(b"\x00" * 1024)
        counting = Counting(monkeypatch)
        problem = refused(tmp_path, gzip.compress(raw.getvalue(), compresslevel=1))
        assert "oversized header" in str(problem)
        assert counting.read < MB


def _pax_record(key: str, value: str) -> bytes:
    body = f" {key}={value}\n".encode()
    length = len(body) + 1
    while len(str(length)) + len(body) != length:
        length = len(str(length)) + len(body)
    return str(length).encode() + body


@pytest.mark.parametrize(
    "records",
    [
        {"GNU.sparse.major": "1", "GNU.sparse.minor": "0", "GNU.sparse.name": "job-a/trial-1/x", "GNU.sparse.realsize": "1"},
        {"GNU.sparse.map": "0,1," * 10, "GNU.sparse.size": "1"},
        {"GNU.sparse.size": "1", "GNU.sparse.numblocks": "1", "GNU.sparse.offset": "0", "GNU.sparse.numbytes": "1"},
    ],
)
def test_a_sparse_file_map_is_refused_before_it_is_read(tmp_path: Path, monkeypatch, records: dict):
    """The pax sparse formats carry a list of numbers that tarfile reads whole: megabytes in, gigabytes of lists."""
    header_records = b"".join(_pax_record(key, value) for key, value in records.items())
    extended = tarfile.TarInfo("PaxHeader/x")
    extended.type = tarfile.XHDTYPE
    extended.size = len(header_records)
    member = tarfile.TarInfo("job-a/trial-1/x")
    member.size = 1
    raw = io.BytesIO()
    raw.write(extended.tobuf(tarfile.USTAR_FORMAT))
    raw.write(header_records + b"\x00" * (-len(header_records) % 512))
    raw.write(member.tobuf(tarfile.USTAR_FORMAT))
    raw.write(b"99999999999\n" + b"0\n" * (24 * MB))  # the "map": 24 MB of numbers
    counting = Counting(monkeypatch)
    problem = refused(tmp_path, gzip.compress(raw.getvalue(), compresslevel=1), Limits(max_extracted_bytes=64 * MB))
    assert "sparse" in str(problem)
    assert counting.read < MB


def test_one_file_over_the_per_file_limit_is_refused(tmp_path: Path, monkeypatch):
    limits = Limits(max_file_bytes=3 * MB, max_json_bytes=MB)
    body = archive(trial_entries(extra={"agent/recording.bin": b"\x00" * (8 * MB)}))
    counting = Counting(monkeypatch)
    problem = refused(tmp_path, body, limits)
    assert problem.status == 413 and "3 MB limit for one file" in str(problem)
    assert counting.read < MB  # refused from the header

    # JSON is parsed whole by the server that shows it, so it has a lower limit of its own.
    body = archive(trial_entries(extra={"agent/trajectory.JSON": b" " * (2 * MB)}))
    problem = refused(tmp_path, body, limits)
    assert problem.status == 413 and "1 MB limit for one JSON file" in str(problem)
    unpack(tmp_path, archive(trial_entries(extra={"agent/recording.bin": b"\x00" * (2 * MB)})), limits)


def test_empty_files_and_folders_are_not_free(tmp_path: Path):
    entries = trial_entries()
    entries.update({f"job-a/trial-1/agent/d{i}/empty": b"" for i in range(50)})
    done = unpack(tmp_path, archive(entries))
    content = sum(len(value) for value in entries.values())
    made = 3 + 50 + 3 + 50  # three ordinary files, fifty empty ones; job, trial, agent and fifty more folders
    assert (done.size_bytes, done.charged_bytes) == (content, content + ENTRY_COST * made)
    # Against a limit it is the charged size that counts: a thousand empty files do not fit in 1 MB.
    many = trial_entries()
    many.update({f"job-a/trial-1/agent/e{i}": b"" for i in range(1000)})
    assert refused(tmp_path / "second", archive(many), Limits(max_extracted_bytes=MB)).status == 413


def test_a_quota_budget_lowers_the_limit_and_says_so(tmp_path: Path):
    body = archive(trial_entries(extra={"agent/big.bin": b"\x02" * 50_000}))
    problem = refused(tmp_path, body, byte_budget=40_000)
    assert problem.status == 413 and "quota" in str(problem)
    assert unpack(tmp_path, body, byte_budget=90_000).size_bytes > 50_000


def test_an_error_midway_removes_what_was_written(tmp_path: Path):
    entries = trial_entries()
    body = archive(entries, members=[member("job-a/trial-1/zz-link", tarfile.SYMTYPE, "/etc/passwd")])
    # The good files come first in the archive and were written before the link was met.
    refused(tmp_path, body)
    assert everything_under(tmp_path / "out") == set()


# --- the one-line description --------------------------------------------------


def test_summary_counts_trials_and_names_rewards(tmp_path: Path):
    entries = {
        **trial_entries("job-a", "t1", reward=0.0),
        **trial_entries("job-a", "t2", reward=1.0),
    }
    done = unpack(tmp_path, archive(entries))
    assert summarize(tmp_path / "out" / "jobs" / "job-a", done.trials) == "2 trials · reward 0 and 1"


def test_summary_of_one_trial_and_of_none_with_a_reward(tmp_path: Path):
    done = unpack(tmp_path, archive(trial_entries(reward=0.5)))
    assert summarize(tmp_path / "out" / "jobs" / "job-a", done.trials) == "1 trial · reward 0.5"
    other = tmp_path / "other"
    done = unpack(other, archive(trial_entries(reward=None)))
    assert summarize(other / "out" / "jobs" / "job-a", done.trials) == "1 trial"


def test_summary_survives_a_hostile_result_file(tmp_path: Path):
    entries = {
        **trial_entries("job-a", "t1", reward=1),
        "job-a/t2/result.json": b'{"verifier_result": {"rewards": {"reward": "<script>alert(1)</script>"}}}',
        "job-a/t2/agent/x": b"",
        "job-a/t3/result.json": b"[1, 2, 3]",
        "job-a/t3/agent/x": b"",
        "job-a/t4/result.json": b"\xff\xfe not json",
        "job-a/t4/agent/x": b"",
        "job-a/t5/result.json": b'{"verifier_result": {"rewards": {"reward": Infinity}}}',
        "job-a/t5/agent/x": b"",
        "job-a/t6/result.json": b'{"verifier_result": {"rewards": {"reward": ' + b"9" * 400 + b"}}}",
        "job-a/t6/agent/x": b"",
        "job-a/t7/result.json": b"[" * 100_000,
        "job-a/t7/agent/x": b"",
        "job-a/t8/result.json": b'{"verifier_result": {"rewards": {"reward": NaN}}}',
        "job-a/t8/agent/x": b"",
    }
    done = unpack(tmp_path, archive(entries))
    text = summarize(tmp_path / "out" / "jobs" / "job-a", done.trials)
    assert text == "8 trials · reward 1"

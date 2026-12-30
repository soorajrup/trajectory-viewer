"""Every start-up problem names what was wrong and what to do."""

from __future__ import annotations

import socket
from pathlib import Path

import pytest

from trajectory_review import cli
from trajectory_review.cli import (
    StartError,
    announce_when_ready,
    check_harbor,
    pick_port,
    resolve_jobs_dir,
    wait_until_listening,
)


def _trial(folder: Path) -> Path:
    (folder / "agent").mkdir(parents=True)
    (folder / "result.json").write_text("{}")
    return folder


def _job(folder: Path) -> Path:
    """A job as `harbor hub trial download` leaves it: trials only, no job-level files."""
    _trial(folder / "trial-1")
    return folder


def test_missing_folder(tmp_path: Path):
    with pytest.raises(StartError, match="Folder not found"):
        resolve_jobs_dir(tmp_path / "nope")


def test_a_file_is_not_a_folder(tmp_path: Path):
    file = tmp_path / "x.json"
    file.write_text("{}")
    with pytest.raises(StartError, match="Not a folder"):
        resolve_jobs_dir(file)


def test_folder_without_jobs_says_what_was_expected(tmp_path: Path):
    (tmp_path / "random").mkdir()
    with pytest.raises(StartError, match="No Harbor trials found") as info:
        resolve_jobs_dir(tmp_path)
    assert "result.json" in str(info.value)


def test_task_definitions_folder_is_named_as_such(tmp_path: Path):
    task = tmp_path / "my-task"
    task.mkdir()
    (task / "task.toml").write_text("")
    with pytest.raises(StartError, match="task definitions"):
        resolve_jobs_dir(tmp_path)


def test_folder_of_jobs(tmp_path: Path):
    _job(tmp_path / "jobs" / "job-a")
    jobs_dir, page = resolve_jobs_dir(tmp_path / "jobs")
    assert jobs_dir == (tmp_path / "jobs").resolve() and page == "/"


def _everything_under(folder: Path) -> set[str]:
    return {str(path.relative_to(folder)) for path in folder.rglob("*")}


def test_single_job_folder_is_served_alone_never_through_its_parent(tmp_path: Path):
    job = _job(tmp_path / "home" / "job-a")
    (tmp_path / "home" / "private").mkdir()
    (tmp_path / "home" / "private" / "secret.txt").write_text("secret")
    jobs_dir, page = resolve_jobs_dir(job)
    assert page == "/jobs/job-a"
    assert jobs_dir != (tmp_path / "home").resolve()
    assert [d.name for d in jobs_dir.iterdir()] == ["job-a"]
    assert "job-a/trial-1/result.json" in _everything_under(jobs_dir)
    assert not any("secret" in name or "private" in name for name in _everything_under(jobs_dir))


def test_single_trial_folder_is_served_alone(tmp_path: Path):
    downloads = tmp_path / "home" / "Downloads"
    trial = _trial(downloads / "trial-x")
    _trial(downloads / "other-trial")
    (tmp_path / "home" / ".ssh").mkdir()
    (tmp_path / "home" / ".ssh" / "id").write_text("key")
    jobs_dir, page = resolve_jobs_dir(trial)
    assert page == "/jobs/Downloads/trials/trial-x"
    assert _everything_under(jobs_dir) == {
        "Downloads",
        "Downloads/trial-x",
        "Downloads/trial-x/agent",
        "Downloads/trial-x/result.json",
    }


def test_staged_folder_leaves_out_symbolic_links(tmp_path: Path):
    outside = tmp_path / "outside.txt"
    outside.write_text("OUTSIDE")
    outside_dir = tmp_path / "outside-dir"
    outside_dir.mkdir()
    (outside_dir / "x.txt").write_text("OUTSIDE")
    trial = _trial(tmp_path / "job" / "trial-1")
    (trial / "agent" / "link.txt").symlink_to(outside)
    (trial / "linked-dir").symlink_to(outside_dir, target_is_directory=True)
    jobs_dir, _ = resolve_jobs_dir(trial)
    assert not any("link" in name for name in _everything_under(jobs_dir))
    assert not any(path.is_symlink() for path in jobs_dir.rglob("*"))


def test_staged_files_have_the_same_content(tmp_path: Path):
    trial = _trial(tmp_path / "job" / "trial-1")
    (trial / "agent" / "trajectory.json").write_text("[1, 2, 3]")
    jobs_dir, _ = resolve_jobs_dir(trial)
    assert (jobs_dir / "job" / "trial-1" / "agent" / "trajectory.json").read_text() == "[1, 2, 3]"


def test_busy_port_moves_to_the_next(tmp_path: Path):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as taken:
        taken.bind(("127.0.0.1", 0))
        busy = taken.getsockname()[1]
        assert pick_port(f"{busy}-{busy + 5}") != busy
        with pytest.raises(StartError, match="No free port"):
            pick_port(str(busy))


def test_bad_port_text():
    with pytest.raises(StartError, match="--port"):
        pick_port("abc")


def test_wrong_harbor_version_names_the_one_needed(monkeypatch):
    monkeypatch.setattr(cli.metadata, "version", lambda name: "0.28.0")
    with pytest.raises(StartError, match=r"needs harbor 0\.32\.x") as info:
        check_harbor()
    assert "0.28.0" in str(info.value) and "uvx" in str(info.value)


def test_missing_harbor_names_the_fix(monkeypatch):
    def missing(name):
        raise cli.metadata.PackageNotFoundError(name)

    monkeypatch.setattr(cli.metadata, "version", missing)
    with pytest.raises(StartError, match="not installed"):
        check_harbor()


def test_main_reports_problems_and_exits_2(tmp_path: Path, capsys):
    assert cli.main([str(tmp_path / "nope"), "--no-open"]) == 2
    assert "Folder not found" in capsys.readouterr().err


def test_link_is_announced_only_once_the_port_answers(capsys):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        # Bound but not listening yet: nothing answers, so nothing is announced.
        assert wait_until_listening(port, timeout=0.3) is False
        listener.listen()
        announce_when_ready(port, "http://127.0.0.1/x?t=abc", open_browser=False)
    assert "Open: http://127.0.0.1/x?t=abc" in capsys.readouterr().out


def test_a_named_job_keeps_its_own_top_level_files(tmp_path: Path):
    job = _job(tmp_path / "home" / "job-a")
    (job / "config.json").write_text('{"job_name": "job-a"}')
    (job / "result.json").write_text("{}")
    (job / "unrelated.txt").write_text("not a job file")
    jobs_dir, _ = resolve_jobs_dir(job)
    names = _everything_under(jobs_dir)
    assert "job-a/config.json" in names and "job-a/result.json" in names
    assert "job-a/unrelated.txt" not in names
    assert (jobs_dir / "job-a" / "config.json").read_text() == '{"job_name": "job-a"}'


def test_the_copy_limit_covers_the_whole_job_not_each_trial(tmp_path: Path, monkeypatch):
    job = tmp_path / "job"
    for name in ("trial-1", "trial-2", "trial-3"):
        trial = _trial(job / name)
        (trial / "agent" / "big.bin").write_bytes(b"x" * 400)

    def no_links(source, destination):
        raise OSError("cross-device link")

    monkeypatch.setattr(cli.os, "link", no_links)
    monkeypatch.setattr(cli, "COPY_LIMIT_BYTES", 1000)
    # Each trial is under the limit; together they are over it.
    with pytest.raises(StartError, match="private copy"):
        resolve_jobs_dir(job)


def test_an_unreadable_sub_folder_is_skipped(tmp_path: Path):
    jobs = tmp_path / "jobs"
    _job(jobs / "job-a")
    locked = jobs / "locked"
    locked.mkdir()
    locked.chmod(0)
    try:
        jobs_dir, page = resolve_jobs_dir(jobs)
        assert jobs_dir == jobs.resolve() and page == "/"
    finally:
        locked.chmod(0o700)

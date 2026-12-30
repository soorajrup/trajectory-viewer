"""`trajectory-review fetch`: reading a Harbor Hub address, and driving Harbor's download."""

from __future__ import annotations

import stat
from pathlib import Path

import pytest

from trajectory_review import hub
from trajectory_review.hub import FetchError, HubTarget, parse_target

JOB = "c8fcaaeb-c49a-413a-9f8d-20bc09c53339"
TRIAL = "56f0bef9-ea25-4d9a-8f4d-a423607eb7cd"
BASE = "https://hub.harborframework.com/orgs/terminal-bench"


def test_a_trial_page_address_is_a_trial():
    for address in (
        f"{BASE}/jobs/{JOB}/trials/{TRIAL}",
        f"{BASE}/jobs/{JOB}/trials/{TRIAL}/verifier",
        f"{BASE}/jobs/{JOB}/trials/{TRIAL}?tab=logs#step-4",
        f"  {BASE}/jobs/{JOB}/trials/{TRIAL.upper()}  ",
    ):
        assert parse_target(address) == HubTarget("trial", TRIAL), address


def test_a_job_page_address_is_a_job():
    assert parse_target(f"{BASE}/jobs/{JOB}") == HubTarget("job", JOB)
    assert parse_target(f"{BASE}/jobs/{JOB}/trials?show=errors") == HubTarget("job", JOB)


def test_job_flag_takes_the_job_out_of_a_trial_address():
    assert parse_target(f"{BASE}/jobs/{JOB}/trials/{TRIAL}", as_job=True) == HubTarget("job", JOB)


def test_a_bare_id_is_a_trial_unless_told_it_is_a_job():
    assert parse_target(TRIAL) == HubTarget("trial", TRIAL)
    assert parse_target(JOB, as_job=True) == HubTarget("job", JOB)


def test_other_addresses_say_what_to_copy():
    for address in (
        "https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench-2-1",
        "https://example.com/",
        "not an address",
        f"{BASE}/jobs/not-a-uuid/trials/also-not",
        "",
    ):
        with pytest.raises(FetchError, match="copy the address"):
            parse_target(address)


def test_the_download_is_harbors_own_command(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(hub, "harbor_command", lambda: ["harbor"])
    assert hub.download_command(HubTarget("trial", TRIAL), tmp_path) == [
        "harbor", "hub", "trial", "download", TRIAL, "--output-dir", str(tmp_path),
    ]
    assert hub.download_command(HubTarget("job", JOB), tmp_path)[:4] == ["harbor", "hub", "job", "download"]
    assert hub.default_output(HubTarget("trial", TRIAL)) == Path("trials")
    assert hub.default_output(HubTarget("job", JOB)) == Path("jobs")


def _fake_harbor(tmp_path: Path, script: str) -> Path:
    fake = tmp_path / "fake-harbor"
    fake.write_text("#!/bin/sh\n" + script)
    fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
    return fake


def test_fetch_returns_the_folder_the_download_made(monkeypatch, tmp_path: Path):
    # Stands in for Harbor: makes a trial folder in the directory after --output-dir.
    fake = _fake_harbor(tmp_path, 'mkdir -p "$6/write-compressor__abc/agent"\necho "Downloaded"\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    out = tmp_path / "trials"
    (out / "already-here").mkdir(parents=True)
    folder = hub.fetch(HubTarget("trial", TRIAL), out)
    assert folder == out / "write-compressor__abc"


def test_fetch_explains_a_refused_download(monkeypatch, tmp_path: Path):
    fake = _fake_harbor(tmp_path, 'echo "401 Unauthorized: not authenticated" >&2\nexit 1\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    with pytest.raises(FetchError, match="fetch --login"):
        hub.fetch(HubTarget("trial", TRIAL), tmp_path / "trials")


def test_fetch_explains_an_existing_copy(monkeypatch, tmp_path: Path):
    fake = _fake_harbor(tmp_path, 'echo "trial_dir already exists" >&2\nexit 1\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    with pytest.raises(FetchError, match="--overwrite"):
        hub.fetch(HubTarget("trial", TRIAL), tmp_path / "trials")


def test_fetch_reports_any_other_failure_with_harbors_words(monkeypatch, tmp_path: Path):
    fake = _fake_harbor(tmp_path, 'echo "trial not found on the platform" >&2\nexit 1\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    with pytest.raises(FetchError, match="trial not found on the platform"):
        hub.fetch(HubTarget("trial", TRIAL), tmp_path / "trials")


def test_fetch_command_reports_a_bad_address_and_exits_2(capsys):
    from trajectory_review import cli

    assert cli.main(["fetch", "https://example.com/"]) == 2
    assert "copy the address" in capsys.readouterr().err

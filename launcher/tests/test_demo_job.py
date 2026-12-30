"""The demo job that `trajectory-review --demo` opens: made-up trials carried in the package."""

from __future__ import annotations

import importlib.util
import json
import shutil
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from trajectory_review import analysis, cli
from trajectory_review.safety import cookie_name

ROOT = Path(__file__).resolve().parents[2]
GENERATOR = ROOT / "scripts" / "make_demo_job.py"
DEMO = cli.DEMO_DIR
PORT = 8090
TOKEN = "test-token-value"
BASE = f"http://127.0.0.1:{PORT}"
# What the tool's own page sends with a save. "none" is the version of a document that was never saved.
OWN = {"x-requested-with": "trajectory-review", "content-type": "application/json", "origin": BASE, "x-review-version": "none"}


def _generator():
    spec = importlib.util.spec_from_file_location("make_demo_job", GENERATOR)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _files(folder: Path) -> dict[str, bytes]:
    return {str(path.relative_to(folder)): path.read_bytes() for path in sorted(folder.rglob("*")) if path.is_file()}


def _trials() -> list[Path]:
    return sorted(d for d in DEMO.iterdir() if d.is_dir())


def test_the_committed_demo_is_what_the_generator_writes(tmp_path: Path):
    generator = _generator()
    generator.write(tmp_path / "demo")
    written = _files(tmp_path / "demo")
    assert written, "the generator wrote nothing"
    assert _files(DEMO) == written, "launcher/src/trajectory_review/demo_job is stale: run python3 scripts/make_demo_job.py"
    # Written twice, it is the same: no clock and no random numbers in it.
    generator.write(tmp_path / "again")
    assert _files(tmp_path / "again") == written
    assert generator.JOB == cli.DEMO_JOB


def test_the_generator_only_replaces_an_earlier_copy_of_the_demo(tmp_path: Path):
    mine = tmp_path / "mine"
    mine.mkdir()
    (mine / "keep.txt").write_text("not a demo")
    with pytest.raises(SystemExit, match="not empty"):
        _generator().write(mine)
    assert (mine / "keep.txt").read_text() == "not a demo"


def test_the_generator_uses_the_standard_library_only():
    import ast
    import sys

    names = set()
    for node in ast.walk(ast.parse(GENERATOR.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom):
            names.add((node.module or "").split(".")[0])
    assert names <= set(sys.stdlib_module_names), names - set(sys.stdlib_module_names)


def test_the_demo_is_small_and_says_it_is_made_up():
    size = sum(len(content) for content in _files(DEMO).values())
    assert size < 300 * 1024, f"the demo job is {size} bytes"
    assert "made up" in (DEMO / "README.txt").read_text()
    assert "demo" in cli.DEMO_JOB and "made-up" in cli.DEMO_JOB


def test_harbors_own_models_accept_every_trial_and_the_job():
    from harbor.models.job.config import JobConfig
    from harbor.models.job.result import JobResult, JobStats
    from harbor.models.trajectories.trajectory import Trajectory
    from harbor.models.trial.config import TrialConfig
    from harbor.models.trial.result import TrialResult

    results = []
    for trial in _trials():
        result = TrialResult.model_validate_json((trial / "result.json").read_text())
        assert result.trial_name == trial.name
        TrialConfig.model_validate_json((trial / "config.json").read_text())
        trajectory = trial / "agent" / "trajectory.json"
        if trajectory.exists():
            Trajectory.model_validate_json(trajectory.read_text())
        results.append(result)
    assert len(results) == 9

    JobConfig.model_validate_json((DEMO / "config.json").read_text())
    job = JobResult.model_validate_json((DEMO / "result.json").read_text())
    # The job's totals are the ones Harbor itself counts from these trials.
    counted = JobStats.from_trial_results(results, n_total_trials=len(results))
    assert json.loads(job.stats.model_dump_json()) == json.loads(counted.model_dump_json())


def test_the_demo_holds_what_each_lesson_needs():
    results = {trial.name: json.loads((trial / "result.json").read_text()) for trial in _trials()}

    def reward(name: str):
        verifier = results[name]["verifier_result"]
        return None if verifier is None else verifier["rewards"]["reward"]

    tasks: dict[str, list[str]] = {}
    for name, result in results.items():
        tasks.setdefault(result["task_name"], []).append(name)
    assert len(tasks) == 2
    # One task with one failing trial and at least three passing ones.
    csv = tasks["demo/fix-csv-totals"]
    assert sum(1 for name in csv if reward(name) == 0) == 1
    assert sum(1 for name in csv if reward(name) == 1) >= 3
    # At least two agents.
    assert len({result["agent_info"]["name"] for result in results.values()}) >= 2
    # A trial that ended in a timeout error with no reward.
    assert any(r["exception_info"] and r["exception_info"]["exception_type"] == "AgentTimeoutError" and r["verifier_result"] is None for r in results.values())
    # A trial with no trajectory file, and one in ATIF v2.0.
    assert sum(1 for trial in _trials() if not (trial / "agent" / "trajectory.json").exists()) == 1
    v2 = [trial for trial in _trials() if (trial / "agent" / "trajectory.atif.jsonl").exists()]
    assert len(v2) == 1
    first = json.loads(v2[0].joinpath("agent", "trajectory.atif.jsonl").read_text().splitlines()[0])
    assert first["meta"]["schema_version"] == "ATIF-v2.0"
    # Verifier results with named failed tests.
    failing = next(name for name in csv if reward(name) == 0)
    ctrf = json.loads((DEMO / failing / "verifier" / "ctrf.json").read_text())
    assert [test["name"] for test in ctrf["results"]["tests"] if test["status"] == "failed"]


@pytest.mark.skipif(shutil.which("node") is None or not analysis.BUNDLE.is_file(), reason="needs Node.js and the built commands")
def test_the_review_reads_the_demo_as_the_lessons_say(capfd):
    def run(*arguments: str) -> dict:
        analysis.main([*arguments, "--json"])
        return json.loads(capfd.readouterr().out)

    failures = {Path(item["path"]).name: item for item in run("failures", str(DEMO))["results"]}
    failing = failures["fix-csv-totals__Fq3LmWd"]
    assert failing["failureCount"] == {"exact": 3, "atLeast": 3}
    # The grep that finds nothing is marked, and not counted.
    assert [mark["kind"] for mark in failing["marks"]].count("benign-nonzero") == 1
    assert failures["rotate-logs__Rn6BfQa"]["availability"] == "unavailable"
    assert failures["rotate-logs__Vg1MhTe"]["availability"] == "partial"
    assert failures["fix-csv-totals__Kd9TnBv"]["format"].startswith("ATIF-v2.0")
    assert "rotate-logs__Jx5DcHu" not in failures  # no trajectory: listed under errors, never as zero

    flags = {Path(item["path"]).name: item for item in run("flags", str(DEMO))["results"]}
    kinds = {flag["kind"] for flag in flags["fix-csv-totals__Wm2XsYe"]["flags"]}
    assert {"wrote-tests", "repeated-command"} <= kinds
    assert all(not item["flags"] for name, item in flags.items() if name != "fix-csv-totals__Wm2XsYe")

    files = run("files", str(DEMO / "fix-csv-totals__Fq3LmWd"))["results"][0]
    assert {file["status"] for file in files["files"]} == {"added", "modified", "deleted"}

    diff = run("diff", str(DEMO / "fix-csv-totals__Fq3LmWd"), str(DEMO / "fix-csv-totals__Hc7RpZa"))["results"][0]
    assert diff["matched"] == 3 and diff["divergence"]["a"]["step"] == 5


def test_demo_serves_a_staged_copy_and_never_writes_into_the_package(tmp_path: Path):
    before = _files(DEMO)
    staged, first_page = cli.resolve_demo()
    assert first_page == f"/jobs/{cli.DEMO_JOB}"
    assert staged.resolve() != DEMO.resolve() and DEMO.resolve() not in staged.resolve().parents
    assert _files(staged / cli.DEMO_JOB) == {name: content for name, content in before.items() if name != "README.txt"}

    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<html></html>")
    notes = tmp_path / "notes"
    app = cli.build_app(staged, port=PORT, token=TOKEN, static_dir=static, notes_dir=notes, demo_job=cli.DEMO_JOB)
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    client.cookies.set(cookie_name(PORT), TOKEN)

    # The page is told it is the demo, and the job is served with all nine trials.
    assert client.get("/review-api/info").json()["demoJob"] == cli.DEMO_JOB
    job = client.get(f"/api/jobs/{cli.DEMO_JOB}").json()
    assert job["n_total_trials"] == 9
    trials = client.get(f"/api/jobs/{cli.DEMO_JOB}/trials", params={"page_size": 100}).json()
    assert trials["total"] == 9

    # Notes on a demo trial go to the notes folder, like notes on any job.
    trial = "fix-csv-totals__Fq3LmWd"
    doc = {"format": "review-notes@1", "job": cli.DEMO_JOB, "trial": trial, "notes": [{"id": "n1", "stepId": 5, "text": "the grep finds nothing"}]}
    assert client.put(f"/review-api/notes/{cli.DEMO_JOB}/{trial}", content=json.dumps(doc), headers=OWN).json()["saved"] is True
    assert (notes / cli.DEMO_JOB / f"{trial}.json").is_file()
    assert _files(DEMO) == before


def test_demo_and_a_folder_cannot_both_be_named(tmp_path: Path, capsys):
    assert cli.main(["--demo", str(tmp_path), "--no-open"]) == 2
    assert "--demo opens the demo job" in capsys.readouterr().err


def test_a_build_without_the_demo_says_how_to_get_it(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli, "DEMO_DIR", tmp_path / "missing")
    with pytest.raises(cli.StartError, match="make_demo_job.py"):
        cli.resolve_demo()


def test_the_trials_the_guide_names_are_in_the_demo():
    # The in-app guide names demo trials in its lessons. A renamed trial would leave a lesson pointing nowhere.
    import re

    lessons = (ROOT / "viewer" / "app" / "review" / "guide-lessons.tsx").read_text(encoding="utf-8")
    named = set(re.findall(r'"((?:fix-csv-totals|rotate-logs)__[A-Za-z0-9]{7})"', lessons))
    assert len(named) >= 6
    assert named <= {trial.name for trial in _trials()}
    assert f'export const DEMO_JOB = "{cli.DEMO_JOB}"' in lessons

"""The scriptable commands: handing over to Node.js, and saying so plainly when that is not possible."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

from trajectory_review import __version__, analysis, cli

REPO = Path(__file__).resolve().parents[2]
FIXTURES = REPO / "packages" / "analysis" / "fixtures"

# The stand-ins for Node.js below are shell scripts.
pytestmark = pytest.mark.skipif(os.name == "nt", reason="the stand-in for node is a shell script")


def fake_node(folder: Path, script: str, version: str = "v20.11.0") -> Path:
    """A `node` that answers --version and otherwise runs ``script``. Returns its folder, for PATH."""
    folder.mkdir(parents=True, exist_ok=True)
    node = folder / "node"
    node.write_text(f'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "{version}"; exit 0; fi\n{script}\n')
    node.chmod(node.stat().st_mode | stat.S_IXUSR)
    return folder


@pytest.fixture
def bundle(tmp_path: Path, monkeypatch) -> Path:
    """A bundle that is there, so a test reaches the hand-over whether or not the real one is built."""
    path = tmp_path / "build" / "analysis_cli.mjs"
    path.parent.mkdir()
    path.write_text("// stand-in\n")
    monkeypatch.setattr(analysis, "BUNDLE", path)
    return path


def test_each_command_word_goes_to_the_analysis_commands(monkeypatch):
    seen: list[list[str]] = []
    monkeypatch.setattr(analysis, "main", lambda argv: seen.append(argv) or 0)
    for word in ("failures", "flags", "files", "triage", "diff", "search"):
        assert cli.main([word, "jobs", "--json"]) == 0
    assert [argv[0] for argv in seen] == ["failures", "flags", "files", "triage", "diff", "search"]
    # The command's own name is handed over too, with everything after it untouched.
    assert seen[0] == ["failures", "jobs", "--json"]
    assert cli.ANALYSIS_COMMANDS == analysis.COMMANDS


def test_the_exit_status_of_the_dispatch_is_the_commands(monkeypatch):
    monkeypatch.setattr(analysis, "main", lambda argv: 1)
    assert cli.main(["triage", "jobs"]) == 1


def test_a_folder_with_a_command_name_is_still_a_folder(monkeypatch, tmp_path: Path, capsys):
    monkeypatch.setattr(analysis, "main", lambda argv: pytest.fail("a path was taken for a command"))
    monkeypatch.setattr(cli, "check_harbor", lambda: "0.32.0")
    monkeypatch.chdir(tmp_path)
    # ./search does not exist: the launcher's own message, not a command's.
    assert cli.main(["./search"]) == 2
    assert "Folder not found" in capsys.readouterr().err


def test_the_main_help_names_the_commands_in_one_line(capsys):
    with pytest.raises(SystemExit) as stop:
        cli.main(["--help"])
    assert stop.value.code == 0
    text = " ".join(capsys.readouterr().out.split())
    assert "`trajectory-review failures|flags|files|triage|diff|search <folder> [--json]`" in text
    assert "needs Node.js 18 or newer" in text


def test_without_node_it_says_what_is_needed_and_what_is_not(monkeypatch, tmp_path: Path, bundle: Path, capsys):
    empty = tmp_path / "empty-path"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))
    assert cli.main(["failures", "jobs"]) == 3
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "Node.js was not found" in captured.err
    assert "need Node.js 18 or newer" in captured.err
    assert "The review app itself does not" in captured.err


def test_an_old_node_is_named_with_its_version(monkeypatch, tmp_path: Path, bundle: Path, capfd):
    ran = tmp_path / "ran"
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", f'echo run > "{ran}"', version="v16.20.2")))
    assert cli.main(["flags", "jobs"]) == 3
    captured = capfd.readouterr()
    assert captured.out == ""
    assert "Found Node.js 16" in captured.err
    assert "need Node.js 18 or newer" in captured.err
    assert "The review app itself does not" in captured.err
    # The bundle was not started with it.
    assert not ran.exists()


@pytest.mark.parametrize("version, accepted", [("v18.0.0", True), ("v17.9.1", False), ("v26.0.0", True), ("not a version", False)])
def test_node_18_is_the_oldest_accepted(monkeypatch, tmp_path: Path, bundle: Path, capfd, version: str, accepted: bool):
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", "exit 0", version=version)))
    assert analysis.main(["failures", "jobs"]) == (0 if accepted else 3)
    assert ("Node.js 18 or newer" in capfd.readouterr().err) is (not accepted)


def test_a_missing_bundle_names_the_build_script(monkeypatch, tmp_path: Path, capsys):
    monkeypatch.setattr(analysis, "BUNDLE", tmp_path / "nowhere" / "analysis_cli.mjs")
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", "exit 0")))
    assert analysis.main(["failures", "jobs"]) == 3
    err = capsys.readouterr().err
    assert "missing from this build" in err
    assert "scripts/build-preview.sh" in err


def test_arguments_output_and_version_pass_straight_through(monkeypatch, tmp_path: Path, bundle: Path, capfd):
    script = 'for a in "$@"; do echo "arg: $a"; done\necho "version: $TRAJECTORY_REVIEW_VERSION"\necho "a problem" >&2'
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", script)))
    assert cli.main(["search", "--json", "--query", "two words", "a folder/with spaces", "--", "-odd"]) == 0
    captured = capfd.readouterr()
    assert captured.out.splitlines() == [
        f"arg: {bundle}",
        "arg: search",
        "arg: --json",
        "arg: --query",
        "arg: two words",
        "arg: a folder/with spaces",
        "arg: --",
        "arg: -odd",
        f"version: {__version__}",
    ]
    assert captured.err == "a problem\n"


@pytest.mark.parametrize("status", [0, 1, 2, 7])
def test_the_exit_status_passes_through(monkeypatch, tmp_path: Path, bundle: Path, status: int):
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", f"exit {status}")))
    assert cli.main(["triage", "jobs"]) == status


def test_a_command_stopped_by_a_signal_ends_as_a_shell_would_report_it(monkeypatch, tmp_path: Path, bundle: Path):
    monkeypatch.setenv("PATH", str(fake_node(tmp_path / "bin", "kill -TERM $$")))
    assert analysis.main(["failures", "jobs"]) == 128 + 15


def test_standard_input_reaches_the_command(tmp_path: Path, bundle: Path):
    path = fake_node(tmp_path / "bin", 'read line\necho "read: $line"')
    code = (
        "import sys; from pathlib import Path; from trajectory_review import analysis, cli; "
        f"analysis.BUNDLE = Path({str(bundle)!r}); sys.exit(cli.main(['failures', 'jobs']))"
    )
    ran = subprocess.run(
        [sys.executable, "-c", code],
        input="from the pipe\n",
        capture_output=True,
        text=True,
        env={**os.environ, "PATH": str(path)},
    )
    assert (ran.returncode, ran.stdout, ran.stderr) == (0, "read: from the pipe\n", "")


def test_the_wheel_is_told_to_carry_the_bundle():
    project = tomllib.loads((REPO / "launcher" / "pyproject.toml").read_text())
    assert "src/trajectory_review/analysis_cli.mjs" in project["tool"]["hatch"]["build"]["targets"]["wheel"]["artifacts"]
    assert analysis.BUNDLE == Path(analysis.__file__).parent / "analysis_cli.mjs"
    # Built, not kept in git.
    assert "launcher/src/trajectory_review/analysis_cli.mjs" in (REPO / ".gitignore").read_text().splitlines()


def _why_no_real_run() -> str | None:
    node = shutil.which("node")
    if node is None:
        return "node is not on PATH"
    major = analysis.node_major(node)
    if major is None or major < analysis.MIN_NODE:
        return f"node at {node} is older than {analysis.MIN_NODE}"
    if not analysis.BUNDLE.is_file():
        return "the bundle is not built (run scripts/build-cli.sh)"
    if not FIXTURES.is_dir():
        return "the analysis library's fixtures are not here"
    return None


def make_trial(folder: Path, fixture: str, result: dict) -> Path:
    (folder / "agent").mkdir(parents=True)
    name = "trajectory.atif.jsonl" if fixture.endswith(".jsonl") else "trajectory.json"
    shutil.copy(FIXTURES / fixture, folder / "agent" / name)
    (folder / "result.json").write_text(json.dumps(result))
    return folder


def test_a_real_run_of_the_bundle(tmp_path: Path, capfd):
    why = _why_no_real_run()
    if why:
        pytest.skip(why)
    job = tmp_path / "jobs" / "job-a"
    result = {"task_name": "task-1", "agent_info": {"name": "codex"}, "finished_at": "2026-01-01T00:00:00Z"}
    make_trial(job / "fails", "v1/codex-fail.trajectory.json", {**result, "verifier_result": {"rewards": {"reward": 0}}})
    make_trial(job / "partial", "v2/canonical.atif.jsonl", {**result, "verifier_result": {"rewards": {"reward": 0}}})

    assert cli.main(["failures", "--json", str(job)]) == 0
    captured = capfd.readouterr()
    assert captured.err == ""
    document = json.loads(captured.out)
    assert list(document) == ["schema", "generatedBy", "results", "errors"]
    assert document["schema"] == "trajectory-review/failures@1"
    assert document["generatedBy"] == f"trajectory-review {__version__}"
    assert document["errors"] == []
    fails, partial = document["results"]
    assert (fails["trial"], fails["availability"], fails["failureCount"]) == ("fails", "available", {"exact": 2, "atLeast": 2})
    assert fails["strip"]["headline"] == "Failed"
    # Never a bare number when the status of some commands is not recorded.
    assert (partial["availability"], partial["failureCount"]) == ("partial", {"exact": None, "atLeast": 2})

    # Something that could not be read: status 1, and it is named.
    assert cli.main(["failures", "--json", str(job), str(tmp_path / "missing")]) == 1
    document = json.loads(capfd.readouterr().out)
    assert len(document["results"]) == 2
    assert document["errors"] == [{"path": str(tmp_path / "missing"), "message": f"Folder not found: {tmp_path / 'missing'}"}]

    # A usage error: status 2, nothing on standard output.
    assert cli.main(["search", str(job)]) == 2
    captured = capfd.readouterr()
    assert captured.out == ""
    assert "search needs --query TEXT" in captured.err

    # Text for a person, with no colour when the output is not a terminal.
    assert cli.main(["triage", str(job)]) == 0
    text = capfd.readouterr().out
    assert "2 trials: 0 passed, 2 unsuccessful, 0 no verdict, 0 could not be read" in text
    assert "\x1b" not in text

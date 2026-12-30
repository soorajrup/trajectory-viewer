"""`trajectory-review guide`, the getting-started message, and the one source of chapter one."""

from __future__ import annotations

import json
import socket
import stat
from pathlib import Path

import pytest

from trajectory_review import analysis, cli, guide, hub
from trajectory_review.hub import FetchError, HubTarget

ROOT = Path(__file__).resolve().parents[2]
DOCS = ROOT / "docs" / "guide.md"
TRIAL = "56f0bef9-ea25-4d9a-8f4d-a423607eb7cd"


def test_guide_prints_chapter_one_and_every_command_with_an_example(capsys):
    assert cli.main(["guide"]) == 0
    out = capsys.readouterr().out
    chapter = guide.load()
    for section in chapter["sections"]:
        assert section["title"] in out
    # The commands the chapter teaches, as they are typed.
    for command in (
        "trajectory-review fetch <address>",
        "harbor auth login",
        "harbor hub trial download <trial-id> -o <dir>",
        "harbor hub job download <job-id> -o <dir>",
        "trajectory-review <folder>",
    ):
        assert f"$ {command}" in out, command
    # The file → what the app shows table, and what a missing file looks like.
    for text in ("agent/trajectory.json", "agent/trajectory.atif.jsonl", "verifier/ctrf.json", "verifier/test-stdout.txt", "result.json", "artifacts/", "no trajectory", "n/a"):
        assert text in out, text
    for group in chapter["commands"]:
        for item in group["items"]:
            assert item["command"] in out and f"example: {item['example']}" in out
    assert "`" not in out  # code marks are for the app and the docs, not for a terminal


def test_guide_commands_only(capsys):
    assert cli.main(["guide", "--commands"]) == 0
    out = capsys.readouterr().out
    assert out.startswith("COMMANDS") and "What lands on disk" not in out


def test_every_command_of_the_tool_is_in_the_list():
    listed = " ".join(item["command"] for group in guide.load()["commands"] for item in group["items"])
    for name in (*cli.ANALYSIS_COMMANDS, *cli.SHARING_COMMANDS, "fetch", "guide", "--demo"):
        assert f"trajectory-review {name}" in listed, name


def test_the_docs_hold_chapter_one_exactly_as_the_guide_renders_it():
    document = DOCS.read_text(encoding="utf-8")
    assert f"{guide.DOCS_START}\n\n{guide.chapter_markdown()}\n{guide.DOCS_END}" in document, (
        "docs/guide.md is behind chapter_one.json: run python3 scripts/make_guide_docs.py"
    )
    assert f"{guide.COMMANDS_START}\n\n{guide.commands_markdown()}\n{guide.COMMANDS_END}" in document


def test_the_web_app_reads_the_same_file():
    # The app imports chapter_one.json itself; there is no second copy to fall behind.
    source = (ROOT / "viewer" / "app" / "review" / "chapter-one.tsx").read_text(encoding="utf-8")
    assert "launcher/src/trajectory_review/chapter_one.json" in source
    copies = [path for path in ROOT.glob("viewer/app/**/chapter_one*.json")]
    assert copies == []


def _fake_harbor(tmp_path: Path, script: str) -> Path:
    fake = tmp_path / "fake-harbor"
    fake.write_text("#!/bin/sh\n" + script)
    fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
    return fake


def _message(problem: str, tmp_path: Path, monkeypatch) -> str:
    """The message the tool really prints for one of the problems chapter one lists."""
    if problem == "not-signed-in":
        monkeypatch.setattr(hub, "harbor_command", lambda: [str(_fake_harbor(tmp_path, 'echo "401 Unauthorized" >&2\nexit 1\n'))])
        with pytest.raises(FetchError) as info:
            hub.fetch(HubTarget("trial", TRIAL), tmp_path / "trials")
        return str(info.value)
    if problem == "address":
        with pytest.raises(FetchError) as info:
            hub.parse_target("https://hub.harborframework.com/orgs/x/datasets/y")
        return str(info.value)
    if problem == "exists":
        monkeypatch.setattr(hub, "harbor_command", lambda: [str(_fake_harbor(tmp_path, 'echo "trial_dir already exists" >&2\nexit 1\n'))])
        with pytest.raises(FetchError) as info:
            hub.fetch(HubTarget("trial", TRIAL), tmp_path / "trials")
        return str(info.value)
    if problem == "not-a-job":
        (tmp_path / "empty").mkdir()
        with pytest.raises(cli.StartError) as info:
            cli.resolve_jobs_dir(tmp_path / "empty")
        return str(info.value)
    if problem == "port":
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as taken:
            taken.bind(("127.0.0.1", 0))
            with pytest.raises(cli.StartError) as info:
                cli.pick_port(str(taken.getsockname()[1]))
        return str(info.value)
    if problem == "node":
        return analysis.NEEDS_NODE
    raise AssertionError(f"chapter one lists a problem this test does not know: {problem}")


def test_each_problem_in_chapter_one_is_a_message_the_tool_prints(tmp_path: Path, monkeypatch):
    problems = [problem for section in guide.load()["sections"] for block in section["blocks"] for problem in block.get("problems", [])]
    assert len(problems) >= 6
    for problem in problems:
        folder = tmp_path / problem["id"]
        folder.mkdir()
        assert problem["says"] in _message(problem["id"], folder, monkeypatch), problem["id"]


def test_the_task_definitions_message_is_the_one_the_chapter_quotes(tmp_path: Path):
    (tmp_path / "a-task").mkdir()
    (tmp_path / "a-task" / "task.toml").write_text("")
    with pytest.raises(cli.StartError, match="holds task definitions"):
        cli.resolve_jobs_dir(tmp_path)
    assert "holds task definitions" in json.dumps(guide.load())


# --- the bare command ---------------------------------------------------------------


def test_with_nothing_to_open_the_bare_command_says_how_to_start(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    assert cli.main([]) == 2
    said = capsys.readouterr().err
    assert "usage:" not in said
    for line in ("trajectory-review --demo", "trajectory-review fetch <address>", "trajectory-review <folder>", "trajectory-review guide"):
        assert line in said, line


def test_the_bare_command_opens_jobs_or_the_current_folder(tmp_path: Path, monkeypatch):
    def trial(folder: Path) -> None:
        (folder / "agent").mkdir(parents=True)
        (folder / "result.json").write_text("{}")

    # ./jobs wins when it is there.
    home = tmp_path / "home"
    trial(home / "jobs" / "job-a" / "trial-1")
    monkeypatch.chdir(home)
    assert cli.default_folder() == Path("jobs")
    # Inside a job folder, or a trial folder, the current folder is opened.
    monkeypatch.chdir(home / "jobs" / "job-a")
    assert cli.default_folder() == Path(".")
    monkeypatch.chdir(home / "jobs" / "job-a" / "trial-1")
    assert cli.default_folder() == Path(".")
    # Anywhere else there is nothing to open.
    (tmp_path / "elsewhere").mkdir()
    monkeypatch.chdir(tmp_path / "elsewhere")
    assert cli.default_folder() is None


# --- what the tool says next ----------------------------------------------------------


def test_the_app_says_how_to_get_help_and_offers_the_demo_once(capsys):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        cli.announce_when_ready(port, "http://127.0.0.1/x", open_browser=False, new_here=True)
        first = capsys.readouterr().out
        cli.announce_when_ready(port, "http://127.0.0.1/x", open_browser=False, new_here=False)
        later = capsys.readouterr().out
    assert "Press ? in the app for help" in first and "New here? Run with --demo" in first
    assert "Press ? in the app for help" in later and "--demo" not in later


def test_fetch_says_what_to_do_next(monkeypatch, tmp_path: Path, capsys):
    fake = _fake_harbor(tmp_path, 'mkdir -p "$6/some-task__abc/agent"\necho "Downloaded"\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    out = tmp_path / "trials"
    assert cli.main(["fetch", TRIAL, "--no-review", "-o", str(out)]) == 0
    said = capsys.readouterr().out
    saved = (out / "some-task__abc").resolve()
    assert f"Saved to {saved}" in said
    assert f"Next: `trajectory-review {saved}` opens it for review. Press ? in the app for help." in said


@pytest.mark.parametrize("name", ["search", "share", "logout", "guide", "fetch", "failures"])
def test_a_download_named_like_a_command_is_opened_not_run(monkeypatch, tmp_path: Path, capsys, name: str):
    # `fetch -o .` makes the folder in the current folder. Handed on by its bare name, a folder called
    # "search" would run the search command (and "logout" would sign out) instead of opening the review.
    fake = _fake_harbor(tmp_path, f'mkdir -p "$6/{name}/agent"\necho "{{}}" > "$6/{name}/result.json"\n')
    monkeypatch.setattr(hub, "harbor_command", lambda: [str(fake)])
    work = tmp_path / "work"
    work.mkdir()
    monkeypatch.chdir(work)
    opened: list[list[str]] = []
    monkeypatch.setattr(cli, "main", lambda arguments: opened.append(list(arguments)) or 0)

    assert hub.main([TRIAL, "-o", ".", "--no-open"]) == 0
    saved = (work / name).resolve()
    # The review is opened on the whole path, which is never taken for a command.
    assert opened == [[str(saved), "--port", "8090-8099", "--no-open"]]
    assert cli.command_of(opened[0]) is None
    said = capsys.readouterr().out
    assert f"Open it again later with: trajectory-review {saved}" in said
    assert f"trajectory-review {name}\n" not in said


def test_a_folder_named_like_a_command_is_opened_with_a_path(tmp_path: Path, monkeypatch, capsys):
    for name in cli.COMMANDS:
        assert cli.command_of([name, "x"]) == name
        # Only the bare word is the command.
        for spelled in (f"./{name}", f"{name}/", str(tmp_path / name)):
            assert cli.command_of([spelled]) is None, spelled
    assert cli.command_of([]) is None and cli.command_of(["--demo"]) is None and cli.command_of(["jobs"]) is None

    # And it really opens: a job folder called "search", given as ./search.
    trial = tmp_path / "search" / "trial-1"
    (trial / "agent").mkdir(parents=True)
    (trial / "result.json").write_text("{}")
    monkeypatch.chdir(tmp_path)
    served: list[int] = []
    import uvicorn

    monkeypatch.setattr(uvicorn, "run", lambda app, **options: served.append(options["port"]))
    monkeypatch.setattr(cli, "STATIC_DIR", _static(tmp_path))
    assert cli.main(["./search", "--no-open", "--no-notes-store", "--port", "0"]) == 0
    assert served and f"Reviewing {(tmp_path / 'search').resolve()}" in capsys.readouterr().out


def _static(tmp_path: Path) -> Path:
    static = tmp_path / "static-for-test"
    static.mkdir()
    (static / "index.html").write_text("<html></html>")
    return static


# --- --help stays accurate ----------------------------------------------------------------


def _help(arguments: list[str], capsys) -> str:
    with pytest.raises(SystemExit) as stopped:
        cli.main(arguments)
    assert stopped.value.code == 0
    return capsys.readouterr().out


def test_help_names_the_demo_the_guide_and_every_other_command(capsys):
    said = _help(["--help"], capsys)
    for text in (
        "--demo",
        "`trajectory-review guide`",
        "`trajectory-review fetch <address of a trial or job page on Harbor Hub>`",
        "`trajectory-review failures|flags|files|triage|diff|search <folder> [--json]`",
        "`trajectory-review login --server URL`, `share <folder>`, `shares`, `logout`",
        "--notes-dir",
        "--no-notes-store",
        "--port",
        "--no-open",
        "press ? for help",
        # A folder called like a command can still be opened.
        "opened when given as ./name or as a full path",
        "`trajectory-review ./search`",
    ):
        assert text in said, text
    # No promise the tool does not keep: fetch and share do contact the network.
    assert "Nothing is uploaded" not in said
    assert "does not contact the network" in said and "contacts Harbor Hub" in said and "uploads, only when run" in said


def test_guide_and_fetch_have_their_own_help(capsys):
    assert "getting-started guide" in _help(["guide", "--help"], capsys)
    said = _help(["fetch", "--help"], capsys)
    assert "harbor hub trial download" in said and "contacts Harbor Hub" in said and "trajectory-review guide" in said


def test_sharing_help_lists_its_commands(capsys):
    said = _help(["share", "--help"], capsys)
    assert "--visibility" in said and "private" in said

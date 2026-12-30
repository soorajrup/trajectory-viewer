"""Sharing from the terminal: the saved sign-in, the scan-then-confirm gate, and the whole path against a real server."""

from __future__ import annotations

import builtins
import io
import json
import os
import re
import socket
import stat
import tarfile
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from conftest import make_static
from trajectory_review import cli, client
from trajectory_review.client import Api, ClientError, add_notes, normalize_server, pack, stage
from trajectory_review.hosted import admin
from trajectory_review.hosted.app import create_server

# Assembled at run time so this file holds nothing that looks like a real key.
FAKE_SECRET = "ghp_" + "a1B2c3D4e5F6g7H8i9J0" + "k1L2m3N4o5P6q7R8"


def make_trial(folder: Path, reward: float = 1.0) -> Path:
    (folder / "agent").mkdir(parents=True)
    (folder / "verifier").mkdir()
    (folder / "result.json").write_text(json.dumps({"verifier_result": {"rewards": {"reward": reward}}}))
    (folder / "config.json").write_text("{}")
    (folder / "agent" / "note.txt").write_text("inside the trial")
    return folder


@pytest.fixture(autouse=True)
def own_config(tmp_path: Path, monkeypatch):
    """Every test gets its own config folder and no sign-in from the environment."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    monkeypatch.delenv(client.ENV_SERVER, raising=False)
    monkeypatch.delenv(client.ENV_KEY, raising=False)
    for name in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")


class FakeTerminal:
    def __init__(self, tty: bool) -> None:
        self._tty = tty

    def isatty(self) -> bool:
        return self._tty


@pytest.fixture
def terminal(monkeypatch):
    """Pretend to be (or not be) at a terminal, and record what the prompt asked and got."""
    asked: list[str] = []

    def use(tty: bool, answer: str = "") -> list[str]:
        monkeypatch.setattr("sys.stdin", FakeTerminal(tty))

        def fake_input(prompt: str = "") -> str:
            asked.append(prompt)
            if not tty:
                raise AssertionError("asked for input with no terminal")
            return answer

        monkeypatch.setattr(builtins, "input", fake_input)
        return asked

    return use


@pytest.fixture
def fake_server(monkeypatch):
    """Stand-in for the server: records every call the share command makes."""
    calls: list[tuple[str, str, dict]] = []

    def call(self, method, path, *, query=None, data=None, length=None, content_type=None, timeout=60.0):
        body = data.read() if hasattr(data, "read") else data
        calls.append((method, path, {"query": query, "body": body}))
        if (method, path) == ("GET", "/api/me"):
            return {"handle": "ada", "limits": {"max_upload_bytes": 10**9, "max_extracted_bytes": 10**9, "max_files": 20000}}
        if (method, path) == ("POST", "/api/shares"):
            return {
                "id": "A" * 22,
                "url": "https://share.example.com/s/" + "A" * 22 + "/",
                "title": (query or {}).get("title", "trial-1"),
                "visibility": (query or {}).get("visibility", "private"),
            }
        raise AssertionError(f"unexpected call {method} {path}")

    monkeypatch.setattr(Api, "call", call)
    client.save_config("https://share.example.com", "trv_" + "k" * 43)
    return calls


def uploads(calls) -> list[tuple[str, str, dict]]:
    return [entry for entry in calls if entry[0] == "POST"]


# --- the saved sign-in ---------------------------------------------------------


def test_the_config_file_is_readable_by_its_owner_only(tmp_path: Path):
    path = client.save_config("https://share.example.com", "trv_secret")
    assert path == tmp_path / "xdg" / "trajectory-review" / "config.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert json.loads(path.read_text()) == {"server": "https://share.example.com", "key": "trv_secret", "allow_http": False}
    # Written again over a file someone loosened: tight again, and no stray temporary file.
    os.chmod(path, 0o644)
    client.save_config("https://share.example.com", "trv_other")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert [entry.name for entry in path.parent.iterdir()] == ["config.json"]


def test_without_xdg_the_config_lives_under_dot_config(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("XDG_CONFIG_HOME")
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    assert client.config_path() == tmp_path / "home" / ".config" / "trajectory-review" / "config.json"
    # A relative XDG_CONFIG_HOME is invalid by its own rules and is ignored.
    monkeypatch.setenv("XDG_CONFIG_HOME", "relative/place")
    assert client.config_path() == tmp_path / "home" / ".config" / "trajectory-review" / "config.json"


def test_environment_variables_override_the_file(monkeypatch):
    client.save_config("https://file.example.com", "trv_from_file")
    assert client.load_config()["server"] == "https://file.example.com"
    monkeypatch.setenv(client.ENV_SERVER, "https://env.example.com")
    monkeypatch.setenv(client.ENV_KEY, "trv_from_env")
    config = client.load_config()
    assert (config["server"], config["key"]) == ("https://env.example.com", "trv_from_env")


def test_the_saved_key_is_not_sent_to_a_server_named_only_by_the_environment(monkeypatch, capsys):
    client.save_config("https://file.example.com", "trv_from_file")
    monkeypatch.setenv(client.ENV_SERVER, "https://elsewhere.example.com")
    sent: list[str] = []
    monkeypatch.setattr(Api, "call", lambda self, *a, **k: sent.append(self.server) or {"shares": []})
    assert cli.main(["shares"]) == 2
    assert "different server" in capsys.readouterr().err and sent == []
    # The same server written with a trailing slash is the same server.
    monkeypatch.setenv(client.ENV_SERVER, "https://file.example.com/")
    assert cli.main(["shares"]) == 0 and sent == ["https://file.example.com"]


def test_text_from_the_server_cannot_drive_the_terminal(monkeypatch, capsys):
    client.save_config("https://share.example.com", "trv_k")
    hostile = {
        "id": "A" * 22 + "\x1b[2J",
        "url": "https://share.example.com/s/x/\x1b]0;owned\x07",
        "title": "t\x1b[31m",
        "visibility": "public\x1b[0m",
        "size_bytes": 1,
    }
    monkeypatch.setattr(Api, "call", lambda self, *a, **k: {"shares": [hostile]})
    assert cli.main(["shares"]) == 0
    out = capsys.readouterr().out
    assert "\x1b" not in out and "\x07" not in out and "A" * 22 in out


def test_logout_removes_the_file(capsys):
    path = client.save_config("https://share.example.com", "trv_secret")
    assert cli.main(["logout"]) == 0 and not path.exists()
    assert cli.main(["logout"]) == 0
    assert "Not signed in" in capsys.readouterr().out
    assert cli.main(["shares"]) == 2
    assert "Not signed in" in capsys.readouterr().err


def test_login_reads_the_key_with_getpass_and_never_as_an_argument(monkeypatch, capsys):
    with pytest.raises(SystemExit):
        cli.main(["login", "--server", "https://share.example.com", "--key", "trv_x"])
    with pytest.raises(SystemExit):
        cli.main(["login", "--server", "https://share.example.com", "trv_x"])
    capsys.readouterr()

    prompts: list[str] = []
    monkeypatch.setattr(client.getpass, "getpass", lambda prompt="": prompts.append(prompt) or "  trv_typed_key  ")
    seen: list[tuple[str, str]] = []

    def call(self, method, path, **_):
        seen.append((self.server, self._key))
        return {"handle": "ada"}

    monkeypatch.setattr(Api, "call", call)
    assert cli.main(["login", "--server", "https://share.example.com/"]) == 0
    assert len(prompts) == 1 and seen == [("https://share.example.com", "trv_typed_key")]
    out = capsys.readouterr().out
    assert "Signed in to https://share.example.com as ada" in out and "trv_typed_key" not in out
    assert client.read_config_file()["key"] == "trv_typed_key"


def test_login_saves_nothing_when_the_server_refuses_the_key(monkeypatch, capsys):
    monkeypatch.setattr(client.getpass, "getpass", lambda prompt="": "trv_wrong")

    def call(self, method, path, **_):
        raise ClientError("The server did not accept your API key.")

    monkeypatch.setattr(Api, "call", call)
    assert cli.main(["login", "--server", "https://share.example.com"]) == 2
    assert not client.config_path().exists()
    assert "did not accept" in capsys.readouterr().err


def test_server_addresses_are_checked():
    assert normalize_server("https://share.example.com/") == "https://share.example.com"
    assert normalize_server("http://127.0.0.1:8080") == "http://127.0.0.1:8080"
    assert normalize_server("http://localhost:8080/") == "http://localhost:8080"
    assert normalize_server("http://10.0.0.5:8080", allow_http=True) == "http://10.0.0.5:8080"
    for bad in (
        "http://share.example.com",  # the key would travel unencrypted
        "http://127.0.0.1.evil.example",
        "share.example.com",
        "ftp://share.example.com",
        "https://user:pass@share.example.com",
        "https://share.example.com/some/path",
        "https://share.example.com?x=1",
        "",
    ):
        with pytest.raises(ClientError):
            normalize_server(bad)


def test_a_redirect_is_not_followed_so_the_key_goes_nowhere_else():
    received: list[str] = []

    class Elsewhere(BaseHTTPRequestHandler):
        def do_GET(self):
            received.append(self.headers.get("Authorization", ""))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *args):
            pass

    elsewhere = HTTPServer(("127.0.0.1", 0), Elsewhere)

    class Redirecting(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(307)
            self.send_header("Location", f"http://127.0.0.1:{elsewhere.server_port}/api/me")
            self.end_headers()

        def log_message(self, *args):
            pass

    redirecting = HTTPServer(("127.0.0.1", 0), Redirecting)
    for server in (elsewhere, redirecting):
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with pytest.raises(ClientError, match="redirect"):
            Api(f"http://127.0.0.1:{redirecting.server_port}", "trv_secret").call("GET", "/api/me")
        assert received == []
    finally:
        for server in (elsewhere, redirecting):
            server.shutdown()
            server.server_close()


# --- what gets packed ----------------------------------------------------------


def test_a_trial_or_a_job_is_staged_and_a_folder_of_jobs_is_refused(tmp_path: Path):
    make_trial(tmp_path / "jobs" / "job-a" / "trial-1")
    make_trial(tmp_path / "jobs" / "job-a" / "trial-2")
    make_trial(tmp_path / "jobs" / "job-b" / "trial-3")
    (tmp_path / "jobs" / "private.txt").write_text("not part of any job")

    staged, job, trials = stage(tmp_path / "jobs" / "job-a" / "trial-1")
    assert (job, trials) == ("job-a", ["trial-1"])
    assert sorted(p.name for p in (staged / "job-a").iterdir()) == ["trial-1"]

    staged, job, trials = stage(tmp_path / "jobs" / "job-a")
    assert (job, trials) == ("job-a", ["trial-1", "trial-2"])

    with pytest.raises(ClientError, match="one job at a time"):
        stage(tmp_path / "jobs")
    with pytest.raises(ClientError, match="Folder not found"):
        stage(tmp_path / "nope")


def test_the_archive_holds_regular_files_only_and_nothing_about_this_machine(tmp_path: Path):
    trial = make_trial(tmp_path / "home" / "job-a" / "trial-1")
    outside = tmp_path / "outside.txt"
    outside.write_text("OUTSIDE")
    (trial / "agent" / "link.txt").symlink_to(outside)
    (trial / "linked-dir").symlink_to(tmp_path, target_is_directory=True)
    staged, _, _ = stage(trial)
    # Even a link that turns up in the staged folder afterwards is left out.
    (staged / "job-a" / "trial-1" / "late-link.txt").symlink_to(outside)
    os.mkfifo(staged / "job-a" / "trial-1" / "pipe")

    buffer = io.BytesIO()
    files, size = pack(staged, buffer)
    buffer.seek(0)
    with tarfile.open(fileobj=buffer, mode="r:gz") as tar:
        members = tar.getmembers()
        note = tar.extractfile("job-a/trial-1/agent/note.txt")
        assert note is not None and note.read() == b"inside the trial"
    names = sorted(m.name for m in members)
    assert names == [
        "job-a",
        "job-a/trial-1",
        "job-a/trial-1/agent",
        "job-a/trial-1/agent/note.txt",
        "job-a/trial-1/config.json",
        "job-a/trial-1/result.json",
        "job-a/trial-1/verifier",
    ]
    assert all(m.isreg() or m.isdir() for m in members)
    assert all((m.uid, m.gid, m.uname, m.gname) == (0, 0, "", "") for m in members)
    assert files == 3 and size == sum(m.size for m in members)
    raw = buffer.getvalue()
    assert str(tmp_path).encode() not in __import__("gzip").decompress(raw)


def test_notes_go_into_the_single_trial_without_touching_the_persons_own_file(tmp_path: Path):
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    (trial / "review-notes.json").write_text('{"note": "ORIGINAL"}')
    notes = tmp_path / "my-notes.json"
    notes.write_text('{"note": "NEW"}')

    staged, job, trials = stage(trial)
    add_notes(staged, job, trials, notes)
    assert json.loads((staged / "job-a" / "trial-1" / "review-notes.json").read_text()) == {"note": "NEW"}
    # The staged folder is made of links to the person's files; theirs is unchanged.
    assert json.loads((trial / "review-notes.json").read_text()) == {"note": "ORIGINAL"}


def test_notes_are_refused_for_several_trials_or_a_file_that_is_not_json(tmp_path: Path):
    make_trial(tmp_path / "job-a" / "trial-1")
    make_trial(tmp_path / "job-a" / "trial-2")
    notes = tmp_path / "notes.json"
    notes.write_text("{}")
    staged, job, trials = stage(tmp_path / "job-a")
    with pytest.raises(ClientError, match="one trial"):
        add_notes(staged, job, trials, notes)

    staged, job, trials = stage(tmp_path / "job-a" / "trial-1")
    notes.write_text("not json")
    with pytest.raises(ClientError, match="not a JSON file"):
        add_notes(staged, job, trials, notes)
    with pytest.raises(ClientError, match="not found"):
        add_notes(staged, job, trials, tmp_path / "missing.json")


# --- scan, then confirm, then upload -------------------------------------------


def test_with_findings_and_no_terminal_nothing_is_uploaded(tmp_path: Path, fake_server, terminal, capsys):
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    (trial / "agent" / "env.txt").write_text("PATH=/usr/bin\nGH_TOKEN=" + FAKE_SECRET + "\n")
    terminal(tty=False)
    for arguments in (["share", str(trial)], ["share", str(trial), "--yes"]):
        assert cli.main(arguments) == 2
        captured = capsys.readouterr()
        assert "nothing was uploaded" in captured.err
        # What was found is shown: file, line, kind, and only the first four characters.
        assert "agent/env.txt:2" in captured.out and "GitHub token" in captured.out and "ghp_…" in captured.out
        assert FAKE_SECRET not in captured.out + captured.err
    assert uploads(fake_server) == []


def test_with_findings_the_person_must_type_share_even_with_yes(tmp_path: Path, fake_server, terminal, capsys):
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    (trial / "agent" / "env.txt").write_text("GH_TOKEN=" + FAKE_SECRET + "\n")

    for answer in ("", "y", "yes", "Share it", "SHARE"):
        asked = terminal(tty=True, answer=answer)
        asked.clear()
        assert cli.main(["share", str(trial), "--yes"]) == 1, answer
        assert len(asked) == 1 and '"share"' in asked[0]
        assert "Nothing was uploaded" in capsys.readouterr().out
    assert uploads(fake_server) == []

    asked = terminal(tty=True, answer="share")
    assert cli.main(["share", str(trial), "--yes"]) == 0
    assert len(uploads(fake_server)) == 1


def test_a_clean_scan_still_asks_unless_yes_is_given(tmp_path: Path, fake_server, terminal, capsys):
    trial = make_trial(tmp_path / "job-a" / "trial-1")

    asked = terminal(tty=True, answer="no")
    assert cli.main(["share", str(trial)]) == 1 and len(asked) == 1
    assert uploads(fake_server) == []

    # No terminal and no --yes: refused, with the way out named.
    terminal(tty=False)
    assert cli.main(["share", str(trial)]) == 2
    assert "--yes" in capsys.readouterr().err
    assert uploads(fake_server) == []

    # Clean and --yes: no prompt at all.
    asked = terminal(tty=False)
    asked.clear()
    assert cli.main(["share", str(trial), "--yes", "--title", "My run", "--visibility", "unlisted"]) == 0
    assert asked == []
    (method, path, sent), = uploads(fake_server)
    assert sent["query"] == {"visibility": "unlisted", "title": "My run"}
    out = capsys.readouterr().out
    assert "Shared: https://share.example.com/s/" in out
    assert "anyone who has the link can open it" in out
    assert "can miss secrets" in out


def test_the_scan_runs_before_anything_but_the_sign_in_check_is_sent(tmp_path: Path, fake_server, terminal):
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    (trial / "agent" / "env.txt").write_text("GH_TOKEN=" + FAKE_SECRET + "\n")
    terminal(tty=True, answer="no")
    cli.main(["share", str(trial)])
    assert [(method, path) for method, path, _ in fake_server] == [("GET", "/api/me")]
    assert all(sent["body"] is None for _, _, sent in fake_server)


def test_what_is_scanned_is_the_archive_that_is_sent(tmp_path: Path, fake_server, terminal, monkeypatch, capsys):
    """A file that changes while the question waits (a job still writing its log) cannot add unscanned content."""
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    log = trial / "agent" / "note.txt"
    asked = terminal(tty=True, answer="share")

    def late_write(prompt: str = "") -> str:
        asked.append(prompt)
        with open(log, "a") as out:  # the staged copy is a link to this very file
            out.write("\nGH_TOKEN=" + FAKE_SECRET + "\n")
        return "share"

    monkeypatch.setattr(builtins, "input", late_write)
    assert cli.main(["share", str(trial)]) == 0
    (_, _, sent), = uploads(fake_server)
    with tarfile.open(fileobj=io.BytesIO(sent["body"]), mode="r:gz") as tar:
        content = tar.extractfile("job-a/trial-1/agent/note.txt").read()  # type: ignore[union-attr]
    assert content == b"inside the trial" and FAKE_SECRET.encode() not in sent["body"]
    assert "Nothing that looks like a secret" in capsys.readouterr().out


def test_what_is_uploaded_is_the_named_trial_and_nothing_beside_it(tmp_path: Path, fake_server, terminal):
    trial = make_trial(tmp_path / "home" / "Downloads" / "trial-x")
    make_trial(tmp_path / "home" / "Downloads" / "other-trial")
    (tmp_path / "home" / ".ssh").mkdir()
    (tmp_path / "home" / ".ssh" / "id").write_text("PRIVATE")
    (trial / "agent" / "escape").symlink_to(tmp_path / "home" / ".ssh" / "id")
    terminal(tty=False)
    assert cli.main(["share", str(trial), "--yes"]) == 0
    (_, _, sent), = uploads(fake_server)
    with tarfile.open(fileobj=io.BytesIO(sent["body"]), mode="r:gz") as tar:
        names = tar.getnames()
        content = b"".join(tar.extractfile(m).read() for m in tar.getmembers() if m.isreg())  # type: ignore[union-attr]
    assert all(name == "Downloads" or name.startswith("Downloads/trial-x") for name in names)
    assert "Downloads/trial-x/agent/note.txt" in names
    assert b"PRIVATE" not in content and not any("escape" in name or "other" in name for name in names)


def test_share_reports_problems_plainly(tmp_path: Path, fake_server, terminal, capsys):
    terminal(tty=False)
    make_trial(tmp_path / "jobs" / "job-a" / "t1")
    make_trial(tmp_path / "jobs" / "job-b" / "t2")
    assert cli.main(["share", str(tmp_path / "jobs"), "--yes"]) == 2
    assert "one job at a time" in capsys.readouterr().err
    assert cli.main(["share", str(tmp_path / "missing"), "--yes"]) == 2
    assert "Folder not found" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        cli.main(["share", str(tmp_path / "jobs" / "job-a"), "--visibility", "everyone"])
    assert uploads(fake_server) == []


def test_the_review_command_still_takes_a_folder(tmp_path: Path, capsys):
    # Unchanged: anything that is not a sharing command is a folder to review.
    assert cli.main([str(tmp_path / "nope"), "--no-open"]) == 2
    assert "Folder not found" in capsys.readouterr().err
    assert cli.main(["./share", "--no-open"]) == 2
    assert "Folder not found" in capsys.readouterr().err


# --- end to end, against the real server ---------------------------------------


@pytest.fixture
def live(tmp_path: Path):
    """The real share server, served by uvicorn on a free local port."""
    import uvicorn

    data = tmp_path / "data"
    app = create_server(data, static_dir=make_static(tmp_path / "static"))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    assert cli.wait_until_listening(port, timeout=20)
    try:
        yield f"http://127.0.0.1:{port}", data
    finally:
        server.should_exit = True
        thread.join(timeout=20)


def fetch(url: str, key: str | None = None) -> tuple[int, str, dict]:
    request = urllib.request.Request(url)
    if key:
        request.add_header("Authorization", f"Bearer {key}")
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, response.read().decode(), {k.lower(): v for k, v in response.headers.items()}
    except urllib.error.HTTPError as problem:
        return problem.code, problem.read().decode(), {k.lower(): v for k, v in problem.headers.items()}


def test_share_a_trial_end_to_end(live, tmp_path: Path, monkeypatch, terminal, capsys):
    url, data = live
    # The operator creates the user; the key is printed once.
    assert admin.main(["user", "add", "ada", "--data", str(data)]) == 0
    key = re.search(r"trv_[A-Za-z0-9_-]{43}", capsys.readouterr().out).group(0)  # type: ignore[union-attr]

    # The person signs in from their terminal.
    monkeypatch.setattr(client.getpass, "getpass", lambda prompt="": key)
    assert cli.main(["login", "--server", url]) == 0
    config = client.config_path()
    assert stat.S_IMODE(config.stat().st_mode) == 0o600
    assert "Signed in" in capsys.readouterr().out

    # And shares one trial, with notes.
    trial = make_trial(tmp_path / "jobs" / "job-a" / "trial-1")
    notes = tmp_path / "notes.json"
    notes.write_text('{"verdict": "agent gave up early"}')
    terminal(tty=False)
    assert cli.main(["share", str(trial), "--yes", "--visibility", "unlisted", "--title", "End to end", "--notes", str(notes)]) == 0
    out = capsys.readouterr().out
    link = re.search(r"Shared: (\S+)", out).group(1)  # type: ignore[union-attr]
    share_id = link.rstrip("/").rsplit("/", 1)[1]
    assert link == f"{url}/s/{share_id}/" and len(share_id) >= 22
    assert "Uploaded" in out and "anyone who has the link" in out

    # Anyone holding the link reads the trial through it.
    status, text, headers = fetch(f"{link}api/jobs/job-a/trials/trial-1/files/agent/note.txt")
    assert (status, text) == (200, "inside the trial")
    assert headers["x-robots-tag"] == "noindex, nofollow" and headers["x-content-type-options"] == "nosniff"
    status, text, _ = fetch(f"{link}api/jobs/job-a/trials/trial-1/files/review-notes.json")
    assert status == 200 and json.loads(text) == {"verdict": "agent gave up early"}
    status, text, _ = fetch(f"{link}api/jobs")
    assert status == 200 and [job["name"] for job in json.loads(text)["items"]] == ["job-a"]
    status, page, headers = fetch(link)
    assert status == 200 and f'"basename":"/s/{share_id}/"' in page
    assert f'window.__REVIEW_API_BASE__="/s/{share_id}"' in page and 'og:title" content="End to end"' in page
    assert "sha256-" in headers["content-security-policy"]
    assert fetch(f"{url}/assets/app.js")[0] == 200
    stored = data / "shares" / share_id / "jobs" / "job-a" / "trial-1"
    assert (stored / "agent" / "note.txt").read_text() == "inside the trial"

    # Listed for its owner; made private, it is gone for everyone else.
    assert cli.main(["shares"]) == 0
    assert share_id in capsys.readouterr().out
    assert cli.main(["shares", "set", share_id, "--visibility", "private"]) == 0
    assert "only you can open it" in capsys.readouterr().out
    assert fetch(f"{link}api/jobs")[0] == 404
    assert fetch(link)[0] == 404
    assert fetch(f"{link}api/jobs", key)[0] == 200

    # Deleted: the link is dead and the files are gone.
    assert cli.main(["shares", "delete", share_id]) == 0
    assert fetch(f"{link}api/jobs", key)[0] == 404
    assert not (data / "shares" / share_id).exists()
    assert cli.main(["shares", "delete", share_id]) == 2
    capsys.readouterr()

    # Signed out, the commands say so.
    assert cli.main(["logout"]) == 0 and not config.exists()
    assert cli.main(["shares"]) == 2


def test_a_job_with_a_secret_in_it_is_not_uploaded_without_confirmation(live, tmp_path: Path, monkeypatch, terminal, capsys):
    url, data = live
    admin.main(["user", "add", "ada", "--data", str(data)])
    key = re.search(r"trv_[A-Za-z0-9_-]{43}", capsys.readouterr().out).group(0)  # type: ignore[union-attr]
    monkeypatch.setenv(client.ENV_SERVER, url)
    monkeypatch.setenv(client.ENV_KEY, key)
    job = tmp_path / "jobs" / "job-a"
    make_trial(job / "trial-1")
    make_trial(job / "trial-2", reward=0)
    (job / "trial-2" / "agent" / "trajectory.json").write_text(json.dumps({"command": "export API_TOKEN=" + FAKE_SECRET}))

    terminal(tty=False)
    assert cli.main(["share", str(job), "--yes"]) == 2
    assert "trial-2/agent/trajectory.json:1" in capsys.readouterr().out
    assert list((data / "shares").iterdir()) == []

    # At a terminal, typing the word sends it: both trials, as one share.
    terminal(tty=True, answer="share")
    assert cli.main(["share", str(job)]) == 0
    link = re.search(r"Shared: (\S+)", capsys.readouterr().out).group(1)  # type: ignore[union-attr]
    assert fetch(link, key)[0] == 200 and fetch(link)[0] == 404  # private by default
    status, text, _ = fetch(f"{link}api/jobs/job-a/trials/trial-2/files/agent/note.txt", key)
    assert (status, text) == (200, "inside the trial")


def test_the_server_refuses_a_wrong_key_and_the_command_says_so(live, tmp_path: Path, monkeypatch, terminal, capsys):
    url, data = live
    admin.main(["user", "add", "ada", "--data", str(data)])
    capsys.readouterr()
    monkeypatch.setenv(client.ENV_SERVER, url)
    monkeypatch.setenv(client.ENV_KEY, "trv_" + "w" * 43)
    trial = make_trial(tmp_path / "job-a" / "trial-1")
    terminal(tty=False)
    assert cli.main(["share", str(trial), "--yes"]) == 2
    assert "did not accept your API key" in capsys.readouterr().err
    assert list((data / "shares").iterdir()) == []
    # Straight at the upload route with a large body and a bad key: a refusal, not a hang or a crash.
    with pytest.raises(ClientError):
        Api(url, "trv_" + "w" * 43).call("POST", "/api/shares", data=os.urandom(3_000_000), content_type="application/gzip")
    assert list((data / "shares").iterdir()) == [] and list((data / "tmp").iterdir()) == []


def test_the_admin_command_manages_users_keys_and_shares(tmp_path: Path, capsys):
    data = tmp_path / "data"
    assert admin.main(["user", "list", "--data", str(data)]) == 2  # not a data directory yet
    assert "not a share server's data directory" in capsys.readouterr().err
    assert admin.main(["user", "add", "ada", "--data", str(data)]) == 0
    first = re.search(r"trv_[A-Za-z0-9_-]{43}", capsys.readouterr().out).group(0)  # type: ignore[union-attr]
    assert admin.main(["user", "add", "ada", "--data", str(data)]) == 2
    assert admin.main(["user", "add", "Not Valid", "--data", str(data)]) == 2
    capsys.readouterr()

    from trajectory_review.hosted.store import Store

    store = Store(data)
    user = store.user_for_key(first)
    assert user is not None and user.handle == "ada"
    share_id = "S" * 22
    (data / "shares" / share_id / "jobs" / "job" / "trial").mkdir(parents=True)
    store.add_share(share_id, user, title="A title", visibility="public", job="job", trials=["trial"], summary="1 trial", size_bytes=10, file_count=1)

    assert admin.main(["user", "list", "--data", str(data)]) == 0
    listed = capsys.readouterr().out
    assert "ada" in listed and "keys 1" in listed and "shares 1" in listed and first not in listed
    assert admin.main(["share", "list", "--data", str(data)]) == 0
    assert share_id in capsys.readouterr().out

    assert admin.main(["key", "revoke", "ada", "--data", str(data)]) == 0
    assert store.user_for_key(first) is None
    assert admin.main(["key", "add", "ada", "--data", str(data)]) == 0
    second = re.search(r"trv_[A-Za-z0-9_-]{43}", capsys.readouterr().out).group(0)  # type: ignore[union-attr]
    assert second != first and store.user_for_key(second) is not None
    assert admin.main(["key", "revoke", "nobody", "--data", str(data)]) == 2

    assert admin.main(["share", "delete", share_id, "--data", str(data)]) == 0
    assert store.get_share(share_id) is None and not (data / "shares" / share_id).exists()
    assert admin.main(["share", "delete", share_id, "--data", str(data)]) == 2
    assert admin.main(["share", "delete", "../../etc", "--data", str(data)]) == 2
    capsys.readouterr()
    assert admin.main(["user", "list"]) == 2  # no --data
    assert "--data" in capsys.readouterr().err

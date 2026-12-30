"""The one write route of the local tool: a reviewer's own notes."""

from __future__ import annotations

import json
import stat
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from trajectory_review.cli import build_app
from trajectory_review.safety import cookie_name

PORT = 8090
TOKEN = "test-token-value"
BASE = f"http://127.0.0.1:{PORT}"
OWN = {"x-requested-with": "trajectory-review", "content-type": "application/json", "origin": BASE}
DOC = {"format": "review-notes@1", "job": "job-a", "trial": "trial-1", "notes": [{"id": "n1", "stepId": 2, "text": "here"}]}


def _jobs(root: Path) -> Path:
    trial = root / "jobs" / "job-a" / "trial-1"
    (trial / "agent").mkdir(parents=True)
    (trial / "result.json").write_text("{}")
    (trial / "agent" / "note.txt").write_text("inside the trial")
    static = root / "static"
    static.mkdir()
    (static / "index.html").write_text("<html></html>")
    return root / "jobs"


@pytest.fixture
def env(tmp_path: Path):
    jobs = _jobs(tmp_path)
    notes = tmp_path / "notes"
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=tmp_path / "static", notes_dir=notes)
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    client.cookies.set(cookie_name(PORT), TOKEN)
    return client, jobs, notes


def test_notes_are_saved_outside_the_trial_folder_and_read_back(env):
    client, jobs, notes = env
    before = sorted(str(p.relative_to(jobs)) for p in jobs.rglob("*"))
    assert client.get("/review-api/notes/job-a/trial-1").json() == {"document": None}
    assert client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN).json() == {"saved": True}
    assert client.get("/review-api/notes/job-a/trial-1").json() == {"document": DOC}
    saved = notes / "job-a" / "trial-1.json"
    assert json.loads(saved.read_text()) == DOC
    assert stat.S_IMODE(saved.stat().st_mode) == 0o600
    # Nothing was written into the jobs folder.
    assert sorted(str(p.relative_to(jobs)) for p in jobs.rglob("*")) == before


def test_trials_with_the_same_names_but_different_ids_keep_separate_notes(env):
    client, _, notes = env
    first = {**DOC, "trialId": "aaaaaaaa-0000-4000-8000-000000000001"}
    second = {**DOC, "trialId": "bbbbbbbb-0000-4000-8000-000000000002", "notes": []}
    client.put(f"/review-api/notes/job-a/trial-1?id={first['trialId']}", content=json.dumps(first), headers=OWN)
    client.put(f"/review-api/notes/job-a/trial-1?id={second['trialId']}", content=json.dumps(second), headers=OWN)
    assert client.get(f"/review-api/notes/job-a/trial-1?id={first['trialId']}").json()["document"] == first
    assert client.get(f"/review-api/notes/job-a/trial-1?id={second['trialId']}").json()["document"] == second
    assert len(list((notes / "job-a").glob("*.json"))) == 2


def test_index_lists_trials_with_notes_and_their_verdict(env):
    client, _, _ = env
    judged = {**DOC, "verdict": {"value": "agent error"}}
    client.put("/review-api/notes/job-a/trial-1", content=json.dumps(judged), headers=OWN)
    items = client.get("/review-api/notes").json()["items"]
    assert [(i["job"], i["trial"], i["notes"], i["verdict"]) for i in items] == [("job-a", "trial-1", 1, {"value": "agent error"})]


def test_a_save_must_come_from_the_tools_own_page(env):
    client, _, notes = env
    body = json.dumps(DOC)
    # No custom header (what a plain cross-site form could send).
    assert client.put("/review-api/notes/job-a/trial-1", content=body, headers={"content-type": "application/json"}).status_code == 403
    # Another site's origin.
    other = {**OWN, "origin": "http://evil.example"}
    assert client.put("/review-api/notes/job-a/trial-1", content=body, headers=other).status_code == 403
    # Not JSON.
    form = {**OWN, "content-type": "text/plain"}
    assert client.put("/review-api/notes/job-a/trial-1", content=body, headers=form).status_code == 415
    assert not notes.exists()


def test_a_save_needs_the_launch_token(tmp_path: Path):
    jobs = _jobs(tmp_path)
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=tmp_path / "static", notes_dir=tmp_path / "notes")
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    assert client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN).status_code == 403
    assert client.get("/review-api/notes").status_code == 403


def test_names_cannot_leave_the_notes_folder(env):
    client, _, notes = env
    body = json.dumps(DOC)
    for url in (
        "/review-api/notes/../trial-1",
        "/review-api/notes/job-a/..",
        "/review-api/notes/%2E%2E/%2E%2E",
        "/review-api/notes/..%2F..%2Fescape/x",
        "/review-api/notes/job-a/trial-1?id=../../x",
    ):
        response = client.put(url, content=body, headers=OWN)
        assert response.status_code in (400, 404, 405), url
    outside = [p for p in notes.parent.rglob("*.json") if notes not in p.parents and p.name != "result.json"]
    assert outside == []
    # A name with a slash in it cannot be a folder name, so it is refused, not split into folders.
    assert client.put("/review-api/notes/a%2Fb/c%2Fd", content=body, headers=OWN).status_code in (404, 405)
    assert not notes.exists()


def test_bad_or_oversized_documents_are_refused(env):
    client, _, notes = env
    for body in ("not json", "[]", json.dumps({"format": "other", "notes": []}), json.dumps({"format": "review-notes@1"})):
        assert client.put("/review-api/notes/job-a/trial-1", content=body, headers=OWN).status_code == 400, body
    big = json.dumps({**DOC, "notes": [{"text": "x" * (5 * 1024 * 1024)}]})
    assert client.put("/review-api/notes/job-a/trial-1", content=big, headers=OWN).status_code == 413
    assert not notes.exists()


def test_every_other_write_is_still_refused(env):
    client, _, _ = env
    assert client.post("/review-api/notes/job-a/trial-1", content="{}", headers=OWN).status_code == 405
    assert client.delete("/review-api/notes/job-a/trial-1", headers=OWN).status_code == 405
    assert client.put("/api/jobs/job-a", content="{}", headers=OWN).status_code == 405
    assert client.put("/review-api/notes", content="{}", headers=OWN).status_code == 405
    assert client.put("/api/jobs/job-a/trials/trial-1/files/agent/note.txt", content="x", headers=OWN).status_code == 405


def test_without_a_notes_folder_nothing_can_be_saved(tmp_path: Path):
    jobs = _jobs(tmp_path)
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=tmp_path / "static")
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    client.cookies.set(cookie_name(PORT), TOKEN)
    assert client.get("/review-api/info").json() == {"notesStore": False, "notesDir": None}
    assert client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN).status_code == 405
    assert client.get("/review-api/notes").status_code == 404


def test_info_names_the_notes_folder(env):
    client, _, notes = env
    assert client.get("/review-api/info").json() == {"notesStore": True, "notesDir": str(notes)}


def test_a_notes_folder_that_cannot_be_written_says_which_and_why(tmp_path: Path):
    jobs = _jobs(tmp_path)
    blocked = tmp_path / "blocked"
    blocked.write_text("a file where the notes folder should be")
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=tmp_path / "static", notes_dir=blocked / "notes")
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    client.cookies.set(cookie_name(PORT), TOKEN)
    response = client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN)
    assert response.status_code == 507
    message = response.json()["error"]
    assert str(blocked / "notes") in message and "could not be written" in message


def test_notes_files_are_named_by_the_whole_trial_id(env):
    client, _, notes = env
    trial_id = "aaaaaaaa-0000-4000-8000-000000000001"
    client.put(f"/review-api/notes/job-a/trial-1?id={trial_id}", content=json.dumps(DOC), headers=OWN)
    assert (notes / "job-a" / f"trial-1@{trial_id}.json").is_file()

"""The one write route of the local tool: a reviewer's own notes."""

from __future__ import annotations

import hashlib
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
# What the tool's own page sends with a save. "none" is the version of a document that was never saved.
OWN = {"x-requested-with": "trajectory-review", "content-type": "application/json", "origin": BASE, "x-review-version": "none"}
DOC = {"format": "review-notes@1", "job": "job-a", "trial": "trial-1", "notes": [{"id": "n1", "stepId": 2, "text": "here"}]}
PREFS = {"format": "review-prefs@1", "guide": {"done": {"get-trials": True, "search": True}, "offer": "taken", "at": "files"}}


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
    assert client.get("/review-api/notes/job-a/trial-1").json() == {"document": None, "version": "none"}
    body = json.dumps(DOC)
    # The version of a saved document is the hash of the bytes that were sent, which are stored as they are.
    version = hashlib.sha256(body.encode()).hexdigest()
    assert client.put("/review-api/notes/job-a/trial-1", content=body, headers=OWN).json() == {"saved": True, "version": version}
    assert client.get("/review-api/notes/job-a/trial-1").json() == {"document": DOC, "version": version}
    assert (notes / "job-a" / "trial-1.json").read_text() == body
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
    assert client.get("/review-api/info").json() == {"notesStore": False, "notesDir": None, "demoJob": None}
    # The same goes for preferences: there is nowhere to keep them.
    assert client.get("/review-api/prefs").status_code == 404
    assert client.put("/review-api/prefs", content=json.dumps(PREFS), headers=OWN).status_code == 405
    assert client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN).status_code == 405
    assert client.get("/review-api/notes").status_code == 404


def test_info_names_the_notes_folder(env):
    client, _, notes = env
    assert client.get("/review-api/info").json() == {"notesStore": True, "notesDir": str(notes), "demoJob": None}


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


# --- preferences: the guide's progress, kept beside the notes ---------------------


def test_preferences_are_saved_in_the_notes_folder_and_read_back(env):
    client, jobs, notes = env
    before = sorted(str(p.relative_to(jobs)) for p in jobs.rglob("*"))
    assert client.get("/review-api/prefs").json() == {"document": None, "version": "none"}
    saved_as = client.put("/review-api/prefs", content=json.dumps(PREFS), headers=OWN).json()
    assert saved_as["saved"] is True
    assert client.get("/review-api/prefs").json() == {"document": PREFS, "version": saved_as["version"]}
    saved = notes / "@prefs.json"
    assert json.loads(saved.read_text()) == PREFS
    assert stat.S_IMODE(saved.stat().st_mode) == 0o600
    assert sorted(str(p.relative_to(jobs)) for p in jobs.rglob("*")) == before
    # The preferences file is not a trial's notes: the index of notes does not list it.
    assert client.get("/review-api/notes").json() == {"items": []}


def test_preferences_must_come_from_the_tools_own_page(env):
    client, _, notes = env
    body = json.dumps(PREFS)
    assert client.put("/review-api/prefs", content=body, headers={"content-type": "application/json"}).status_code == 403
    assert client.put("/review-api/prefs", content=body, headers={**OWN, "origin": "http://evil.example"}).status_code == 403
    assert client.put("/review-api/prefs", content=body, headers={**OWN, "content-type": "text/plain"}).status_code == 415
    assert client.post("/review-api/prefs", content=body, headers=OWN).status_code == 405
    assert client.delete("/review-api/prefs", headers=OWN).status_code == 405
    assert not notes.exists()


def test_preferences_need_the_launch_token(tmp_path: Path):
    jobs = _jobs(tmp_path)
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=tmp_path / "static", notes_dir=tmp_path / "notes")
    stranger = TestClient(app, base_url=BASE, follow_redirects=False)
    assert stranger.get("/review-api/prefs").status_code == 403
    assert stranger.put("/review-api/prefs", content=json.dumps(PREFS), headers=OWN).status_code == 403
    assert not (tmp_path / "notes").exists()


@pytest.mark.parametrize(
    "document",
    [
        "not json",
        [],
        {"format": "review-notes@1", "guide": {}},
        {**PREFS, "extra": 1},
        {"format": "review-prefs@1", "guide": {"done": [], "offer": None}},
        {"format": "review-prefs@1", "guide": {"done": {"get-trials": "yes"}}},
        {"format": "review-prefs@1", "guide": {"done": {"../../etc": True}}},
        {"format": "review-prefs@1", "guide": {"done": {"A lesson": True}}},
        {"format": "review-prefs@1", "guide": {"done": {}, "offer": "maybe"}},
        {"format": "review-prefs@1", "guide": {"done": {}, "at": "<script>"}},
        {"format": "review-prefs@1", "guide": {"done": {}, "html": "<b>x</b>"}},
        {"format": "review-prefs@1", "guide": {"done": {f"lesson-{n}": True for n in range(65)}}},
    ],
)
def test_preferences_of_another_shape_are_refused(env, document):
    client, _, notes = env
    body = document if isinstance(document, str) else json.dumps(document)
    assert client.put("/review-api/prefs", content=body, headers=OWN).status_code == 400
    assert not notes.exists()


def test_oversized_preferences_are_refused(env):
    client, _, notes = env
    big = json.dumps({"format": "review-prefs@1", "guide": {"done": {}, "at": "x" * (17 * 1024)}})
    assert client.put("/review-api/prefs", content=big, headers=OWN).status_code == 413
    assert not notes.exists()


def test_a_preferences_file_that_cannot_be_read_is_reported_and_left_alone(env):
    client, _, notes = env
    notes.mkdir()
    (notes / "@prefs.json").write_text("{ not json")
    response = client.get("/review-api/prefs")
    assert response.status_code == 500 and "could not be read" in response.json()["error"]
    assert (notes / "@prefs.json").read_text() == "{ not json"
    # An ordinary save does not replace it: it does not know what is there.
    assert client.put("/review-api/prefs", content=json.dumps(PREFS), headers=OWN).status_code == 409
    assert (notes / "@prefs.json").read_text() == "{ not json"
    # "Start again" in the guide does, by naming the version of the unreadable file it was told about.
    version = response.json()["version"]
    assert version == hashlib.sha256(b"{ not json").hexdigest()
    assert _save(client, "/review-api/prefs", PREFS, version).status_code == 200
    assert client.get("/review-api/prefs").json()["document"] == PREFS


def test_a_notes_file_that_cannot_be_read_is_not_written_over(env):
    client, _, notes = env
    (notes / "job-a").mkdir(parents=True)
    (notes / "job-a" / "trial-1.json").write_text("{ not json")
    # The page is told the file cannot be read, and is not told its version.
    unreadable = client.get("/review-api/notes/job-a/trial-1")
    assert unreadable.status_code == 500 and "version" not in unreadable.json()
    # So no save the page can make names it, and the file stays as it is.
    refused = _save(client, "/review-api/notes/job-a/trial-1", DOC, "none")
    assert refused.status_code == 500 and "left as it is" in refused.json()["error"]
    assert (notes / "job-a" / "trial-1.json").read_text() == "{ not json"


def test_a_job_can_be_called_like_the_preferences_file(env):
    # Job names are percent-encoded on disk and "@" becomes "%40", so a job of this name gets its own folder.
    client, _, notes = env
    client.put("/review-api/prefs", content=json.dumps(PREFS), headers=OWN)
    doc = {**DOC, "job": "@prefs.json"}
    assert client.put("/review-api/notes/%40prefs.json/trial-1", content=json.dumps(doc), headers=OWN).json()["saved"] is True
    assert (notes / "%40prefs.json" / "trial-1.json").is_file()
    assert client.get("/review-api/prefs").json()["document"] == PREFS


# --- versions: one trial open in two tabs ----------------------------------------------


def _save(client, path: str, document: dict, made_from: str):
    return client.put(path, content=json.dumps(document), headers={**OWN, "x-review-version": made_from})


def test_a_save_made_from_an_older_version_is_refused_with_what_is_there_now(env):
    client, _, notes = env
    path = "/review-api/notes/job-a/trial-1"
    # Two tabs load the trial before anything was saved.
    first_tab = second_tab = client.get(path).json()["version"]
    assert first_tab == "none"

    # The first tab sets a verdict.
    with_verdict = {**DOC, "notes": [], "verdict": {"value": "legitimate pass", "at": "2026-01-01T00:00:00Z"}}
    saved = _save(client, path, with_verdict, first_tab)
    assert saved.status_code == 200
    first_tab = saved.json()["version"]

    # The second tab adds a note, from the version it loaded. It is refused, and told what is there now.
    with_note = {**DOC, "notes": [{"id": "n2", "stepId": 3, "text": "from the second tab"}]}
    refused = _save(client, path, with_note, second_tab)
    assert refused.status_code == 409
    answer = refused.json()
    assert answer["document"] == with_verdict and answer["version"] == first_tab
    assert "Nothing was written over it" in answer["error"]
    # The verdict is still on disk: nothing was written.
    assert json.loads((notes / "job-a" / "trial-1.json").read_text()) == with_verdict

    # The second tab merges and saves from the version it was told: both the verdict and the note are there.
    merged = {**with_verdict, "notes": with_note["notes"]}
    again = _save(client, path, merged, answer["version"])
    assert again.status_code == 200
    stored = client.get(path).json()
    assert stored["document"]["verdict"]["value"] == "legitimate pass"
    assert [note["text"] for note in stored["document"]["notes"]] == ["from the second tab"]
    assert stored["version"] == again.json()["version"]

    # The first tab's next save is made from a version that has gone, and is refused in its turn.
    assert _save(client, path, with_verdict, first_tab).status_code == 409


def test_a_save_must_say_which_version_it_was_made_from(env):
    client, _, notes = env
    headers = {key: value for key, value in OWN.items() if key != "x-review-version"}
    for path, document in (("/review-api/notes/job-a/trial-1", DOC), ("/review-api/prefs", PREFS)):
        response = client.put(path, content=json.dumps(document), headers=headers)
        assert response.status_code == 428 and "X-Review-Version" in response.json()["error"]
        assert client.put(path, content=json.dumps(document), headers={**headers, "x-review-version": "latest"}).status_code == 428
    assert not notes.exists()


def test_a_save_may_name_the_version_of_a_save_still_on_its_way(env):
    # A page that is being closed sends its last change while an earlier save may not have landed yet.
    # It names both versions the file can be at; whichever it is, the save goes through.
    client, _, _ = env
    path = "/review-api/notes/job-a/trial-1"
    earlier = json.dumps(DOC)
    on_its_way = hashlib.sha256(earlier.encode()).hexdigest()
    last = {**DOC, "notes": [*DOC["notes"], {"id": "n2", "stepId": 4, "text": "typed just before closing"}]}
    # The earlier save landed first.
    assert client.put(path, content=earlier, headers=OWN).status_code == 200
    assert _save(client, path, last, f"none, {on_its_way}").status_code == 200
    assert len(client.get(path).json()["document"]["notes"]) == 2


def test_preferences_saved_from_an_older_version_are_refused_with_what_is_there_now(env):
    client, _, _ = env
    loaded = client.get("/review-api/prefs").json()["version"]
    one_tab = {"format": "review-prefs@1", "guide": {"done": {"search": True}, "offer": "taken", "at": None}}
    other_tab = {"format": "review-prefs@1", "guide": {"done": {"files": True}, "offer": None, "at": None}}
    assert _save(client, "/review-api/prefs", one_tab, loaded).status_code == 200
    refused = _save(client, "/review-api/prefs", other_tab, loaded)
    assert refused.status_code == 409
    assert refused.json()["document"] == one_tab
    both = {"format": "review-prefs@1", "guide": {"done": {"files": True, "search": True}, "offer": "taken", "at": None}}
    assert _save(client, "/review-api/prefs", both, refused.json()["version"]).status_code == 200
    assert client.get("/review-api/prefs").json()["document"] == both


# --- names ----------------------------------------------------------------------------------


def test_long_names_in_any_script_get_a_file_of_their_own(env):
    client, _, notes = env
    # 32 CJK characters are 288 bytes once percent-encoded: more than a file name may be.
    job = "评测任务" * 8
    trial = "试验" * 40
    other = "试验" * 39 + "甲乙"
    trial_id = "aaaaaaaa-0000-4000-8000-000000000001"
    from urllib.parse import quote

    path = f"/review-api/notes/{quote(job, safe='')}/{quote(trial, safe='')}?id={trial_id}"
    assert client.get(path).json() == {"document": None, "version": "none"}
    doc = {**DOC, "job": job, "trial": trial, "trialId": trial_id}
    assert client.put(path, content=json.dumps(doc), headers=OWN).status_code == 200
    assert client.get(path).json()["document"] == doc
    # Another long name does not land in the same file.
    other_path = f"/review-api/notes/{quote(job, safe='')}/{quote(other, safe='')}"
    assert client.get(other_path).json()["document"] is None
    assert client.put(other_path, content=json.dumps({**DOC, "job": job, "trial": other}), headers=OWN).status_code == 200
    # Every file name on disk fits, and nothing left the notes folder.
    names = [part for file in notes.rglob("*") for part in file.relative_to(notes).parts]
    assert names and all(len(name.encode()) <= 255 for name in names)
    # The index gives the names back as they were.
    listed = {(item["job"], item["trial"], item["trialId"]) for item in client.get("/review-api/notes").json()["items"]}
    assert listed == {(job, trial, trial_id), (job, other, None)}


def test_a_name_the_file_system_refuses_is_an_answer_not_a_crash(env, monkeypatch):
    client, _, _ = env
    from trajectory_review import notes_store

    def refuse(self):
        raise OSError(63, "File name too long")

    monkeypatch.setattr(notes_store.Path, "is_file", refuse)
    response = client.get("/review-api/notes/job-a/trial-1")
    assert response.status_code == 500 and "File name too long" in response.json()["error"]


def test_a_percent_sign_in_a_name_is_part_of_the_name(env):
    # "run%41" and "runA" are two jobs. The address carries each name encoded once, and it is decoded once.
    client, _, notes = env
    literal = {**DOC, "job": "run%41", "notes": [{"id": "n1", "stepId": 1, "text": "the job with a percent sign"}]}
    plain = {**DOC, "job": "runA", "notes": [{"id": "n1", "stepId": 1, "text": "the job called runA"}]}
    assert client.put("/review-api/notes/run%2541/trial-1", content=json.dumps(literal), headers=OWN).status_code == 200
    assert client.put("/review-api/notes/runA/trial-1", content=json.dumps(plain), headers=OWN).status_code == 200
    assert client.get("/review-api/notes/run%2541/trial-1").json()["document"] == literal
    assert client.get("/review-api/notes/runA/trial-1").json()["document"] == plain
    assert sorted(p.name for p in notes.iterdir()) == ["run%2541", "runA"]
    # However the server hands the address over, each name is decoded exactly once.
    from trajectory_review import notes_store

    as_sent = b"/review-api/notes/run%2541/trial%20one"
    assert notes_store._names({"path": "/review-api/notes/run%41/trial one", "raw_path": as_sent}) == ("run%41", "trial one")
    assert notes_store._names({"path": "/review-api/notes/runA/trial one", "raw_path": as_sent}) == ("run%41", "trial one")
    assert notes_store._names({"path": "/review-api/notes/run%41/trial one"}) == ("run%41", "trial one")
    assert {item["job"] for item in client.get("/review-api/notes").json()["items"]} == {"run%41", "runA"}


def test_one_bad_notes_file_does_not_hide_the_others_from_the_index(env):
    client, _, notes = env
    assert client.put("/review-api/notes/job-a/trial-1", content=json.dumps(DOC), headers=OWN).status_code == 200
    folder = notes / "job-a"
    (folder / "count-not-list.json").write_text(json.dumps({"format": "review-notes@1", "notes": 5, "verdict": "pass"}))
    (folder / "a-list.json").write_text("[1, 2, 3]")
    (folder / "broken.json").write_text("{ not json")
    (folder / "null-notes.json").write_text(json.dumps({"format": "review-notes@1", "notes": None, "trialId": 7}))
    response = client.get("/review-api/notes")
    assert response.status_code == 200
    items = {item["trial"]: item for item in response.json()["items"]}
    assert items["trial-1"]["notes"] == 1
    # A count that is not a list of notes is not a count of notes; a verdict that is not a verdict is none.
    assert items["count-not-list"]["notes"] == 0 and items["count-not-list"]["verdict"] is None
    assert items["null-notes"]["notes"] == 0 and items["null-notes"]["trialId"] is None
    assert "broken" not in items and "a-list" not in items

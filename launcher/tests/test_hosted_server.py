"""The share server, treated as hostile ground: who gets in, what an upload may do, who may read what."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import re
import tarfile
from html.parser import HTMLParser
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from conftest import BASE, INDEX_HTML, Site, archive, everything_under, trial_entries
from trajectory_review import safety
from trajectory_review.hosted.app import CSRF_HEADER, CSRF_VALUE, SESSION_COOKIE, Attempts, ShareApps, render_index
from trajectory_review.hosted.extract import ENTRY_COST, MB, Limits
from trajectory_review.hosted.store import SHARE_ID_SHAPE, Share, Store, StoreError

EVIL_TITLE = "<img src=x onerror=alert(1)>\"'</title><script>alert(2)</script>"
OWN_PAGE = {"Origin": BASE, CSRF_HEADER: CSRF_VALUE}


class Page(HTMLParser):
    """What a browser would find in a page: its scripts, inline handlers and inline styles."""

    def __init__(self, text: str) -> None:
        super().__init__(convert_charrefs=True)
        self.inline_scripts: list[str] = []
        self.script_sources: list[str] = []
        self.handlers: list[str] = []
        self.styles = 0
        self.meta: dict[str, str] = {}
        self._in_script = False
        self._buffer: list[str] = []
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        names = dict(attrs)
        self.handlers += [name for name in names if name.startswith("on")]
        if "style" in names or tag == "style":
            self.styles += 1
        if tag == "meta" and "property" in names:
            self.meta[names["property"]] = names.get("content") or ""
        if tag == "script":
            if "src" in names:
                self.script_sources.append(names["src"] or "")
            else:
                self._in_script = True
                self._buffer = []

    def handle_data(self, data):
        if self._in_script:
            self._buffer.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self._in_script:
            self._in_script = False
            self.inline_scripts.append("".join(self._buffer))


def sha(text: str) -> str:
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode()).digest()).decode() + "'"


def raw_request(app, path: str, *, method: str = "GET", headers: dict[str, str] | None = None, raw_path: bytes | None = None):
    """One request handed straight to the application, with the path exactly as given (no client tidying it)."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": raw_path if raw_path is not None else path.encode("utf-8"),
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"share.test")] + [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
        "client": ("203.0.113.9", 4000),
        "server": ("share.test", 80),
    }
    out: dict = {"status": None, "headers": {}, "body": b""}

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = {k.decode().lower(): v.decode() for k, v in message["headers"]}
        elif message["type"] == "http.response.body":
            out["body"] += message.get("body", b"")

    asyncio.run(app(scope, receive, send))
    return out["status"], out["headers"], out["body"]


# --- accounts ------------------------------------------------------------------


def test_keys_and_sessions_are_stored_only_as_hashes(site: Site):
    key = site.user("ada")
    assert re.fullmatch(r"trv_[A-Za-z0-9_-]{43}", key)
    browser = site.browser(key)
    session = browser.cookies.get(SESSION_COOKIE)
    assert session and len(session) >= 43
    site.store.close()
    stored = b"".join(path.read_bytes() for path in site.data.glob("meta.sqlite3*"))
    assert key.encode() not in stored and key[4:].encode() not in stored
    assert session.encode() not in stored
    assert hashlib.sha256(key.encode()).hexdigest().encode() in stored


def test_the_data_directory_is_private_to_the_account_running_the_server(site: Site):
    assert (site.data.stat().st_mode & 0o777) == 0o700
    assert ((site.data / "meta.sqlite3").stat().st_mode & 0o777) == 0o600


def test_handles_are_restricted(site: Site):
    for handle in ("", "Ada", "a b", "<b>", "../x", "a" * 40, "-ada"):
        with pytest.raises(StoreError):
            site.store.add_user(handle)
    site.store.add_user("ada")
    with pytest.raises(StoreError, match="already exists"):
        site.store.add_user("ada")


def test_upload_needs_a_valid_key(site: Site):
    key = site.user("ada")
    body = archive(trial_entries())
    assert site.client().post("/api/shares", content=body).status_code == 401
    for wrong in ("trv_" + "A" * 43, key[:-1] + ("A" if key[-1] != "A" else "B"), "nonsense", key.upper()):
        response = site.client(wrong).post("/api/shares", content=body)
        assert response.status_code == 401, wrong
        assert "id" not in response.json()
    assert site.leftovers() == set()
    assert site.store.list_shares() == []


def test_a_revoked_key_stops_working_everywhere_at_once(site: Site):
    key = site.user("ada")
    share = site.upload(key)
    browser = site.browser(key)
    assert browser.get(f"/s/{share['id']}/").status_code == 200

    assert site.store.revoke_keys("ada") == 1
    assert site.client(key).post("/api/shares", content=archive(trial_entries())).status_code == 401
    assert site.client(key).get("/api/shares").status_code == 401
    assert site.client(key).get(f"/s/{share['id']}/").status_code == 404
    # The browser session made with that key is gone too.
    assert browser.get(f"/s/{share['id']}/").status_code == 404
    assert browser.get("/api/shares").status_code == 401
    assert site.client().post("/signin", data={"key": key}, headers={"Origin": BASE}).status_code == 401
    # A new key brings the account, and its shares, back.
    again = site.store.add_key("ada")
    assert [s["id"] for s in site.client(again).get("/api/shares").json()["shares"]] == [share["id"]]


def test_failed_key_attempts_are_limited_per_address(tmp_path: Path):
    now = [0.0]
    site = Site(tmp_path, attempts=Attempts(limit=3, window=60, clock=lambda: now[0]))
    key = site.user("ada")
    wrong = "trv_" + "B" * 43
    for _ in range(3):
        assert site.client(wrong).get("/api/me").status_code == 401
    # Further guesses from this address are turned away without being looked at, on every way in.
    blocked = site.client(wrong).get("/api/me")
    assert blocked.status_code == 429 and blocked.headers["retry-after"]
    assert site.client().post("/signin", data={"key": wrong}, headers={"Origin": BASE}).status_code == 429
    assert site.client(wrong).post("/api/shares", content=archive(trial_entries())).status_code == 429
    # A valid key is never locked out by someone else's guessing (they may share a proxy's address).
    assert site.client(key).get("/api/me").status_code == 200
    assert site.client().post("/signin", data={"key": key}, headers={"Origin": BASE}).status_code == 303
    now[0] = 61.0
    assert site.client(wrong).get("/api/me").status_code == 401


def test_failed_sign_ins_count_too(tmp_path: Path):
    site = Site(tmp_path, attempts=Attempts(limit=2, window=60))
    key = site.user("ada")
    for _ in range(2):
        assert site.client().post("/signin", data={"key": "trv_wrong"}, headers={"Origin": BASE}).status_code == 401
    limited = site.client().post("/signin", data={"key": "trv_wrong"}, headers={"Origin": BASE})
    assert limited.status_code == 429 and "Too many" in limited.text and "set-cookie" not in limited.headers
    assert site.client("trv_" + "B" * 43).get("/api/me").status_code == 429
    assert site.client().post("/signin", data={"key": key}, headers={"Origin": BASE}).status_code == 303


def test_a_wrong_key_on_a_share_link_tells_nothing_about_the_share(tmp_path: Path):
    """Were failures counted only when the share exists, the limit itself would say which ids are real."""
    site = Site(tmp_path, attempts=Attempts(limit=3, window=60))
    private = site.upload(site.user("ada"))["id"]
    wrong = "trv_" + "B" * 43
    for share_id in (private, "Q" * 22):
        for _ in range(6):
            assert site.client(wrong).get(f"/s/{share_id}/").status_code == 404
    # Six wrong keys on either address counted for nothing: the limit of three is untouched.
    assert site.client(wrong).get("/api/me").status_code == 401


def test_sign_in_sets_a_careful_cookie(site: Site):
    key = site.user("ada")
    response = site.client().post("/signin", data={"key": key}, headers={"Origin": BASE})
    assert response.status_code == 303 and response.headers["location"] == "/"
    cookie = response.headers["set-cookie"]
    assert cookie.startswith(f"{SESSION_COOKIE}=")
    assert "HttpOnly" in cookie and "SameSite=Lax" in cookie and "Path=/" in cookie
    assert "Max-Age=2592000" in cookie  # 30 days
    assert "Secure" not in cookie  # plain http in this test
    assert key not in cookie


def test_the_cookie_is_marked_secure_over_https(tmp_path: Path):
    site = Site(tmp_path, public_url="https://share.example.com")
    key = site.user("ada")
    response = site.client().post("/signin", data={"key": key}, headers={"Origin": "https://share.example.com"})
    cookie = response.headers["set-cookie"]
    assert response.status_code == 303 and "; Secure" in cookie and "Path=/" in cookie and "Domain" not in cookie
    # Over HTTPS the cookie is a __Host- cookie, which only this exact host can set.
    assert cookie.startswith(f"__Host-{SESSION_COOKIE}=")
    token = cookie.split(";")[0].split("=", 1)[1]
    browser = TestClient(site.app, base_url="https://share.example.com", follow_redirects=False)
    browser.cookies.set(f"__Host-{SESSION_COOKIE}", token)
    assert browser.get("/api/shares").status_code == 200
    # The same value under the plain name (which a sibling subdomain could plant) opens nothing.
    planted = TestClient(site.app, base_url="https://share.example.com", follow_redirects=False)
    planted.cookies.set(SESSION_COOKIE, token)
    assert planted.get("/api/shares").status_code == 401


def test_the_cookie_is_marked_secure_when_the_request_arrived_over_https(site: Site):
    """No --public-url: the scheme is what the server saw (from a proxy it trusts, as uvicorn reports it)."""
    key = site.user("ada")
    over_https = TestClient(site.app, base_url="https://share.test", follow_redirects=False)
    response = over_https.post("/signin", data={"key": key}, headers={"Origin": "https://share.test"})
    assert "; Secure" in response.headers["set-cookie"]
    assert response.headers["strict-transport-security"] == "max-age=31536000"
    # A header anyone can send does not decide it.
    response = site.client().post("/signin", data={"key": key}, headers={"Origin": BASE, "X-Forwarded-Proto": "https"})
    assert response.status_code == 303 and "Secure" not in response.headers["set-cookie"]
    assert "strict-transport-security" not in response.headers


def test_a_wrong_key_at_sign_in_gets_no_cookie(site: Site):
    site.user("ada")
    response = site.client().post("/signin", data={"key": "trv_" + "C" * 43}, headers={"Origin": BASE})
    assert response.status_code == 401 and "set-cookie" not in response.headers
    assert "not accepted" in response.text


def test_sign_in_from_another_site_is_refused(site: Site):
    """Otherwise a page elsewhere could sign a visitor in to an account its author controls."""
    key = site.user("mallory")
    for headers in (
        {"Origin": "https://evil.example"},
        {"Origin": "null"},
        {"Sec-Fetch-Site": "cross-site"},
        {"Sec-Fetch-Site": "same-site"},
    ):
        response = site.client().post("/signin", data={"key": key}, headers=headers)
        assert response.status_code == 403, headers
        assert "set-cookie" not in response.headers


def test_a_session_value_planted_beforehand_is_never_adopted(site: Site):
    key = site.user("ada")
    client = site.client()
    planted = "attacker-chosen-session-value-0123456789abcdef"
    client.cookies.set(SESSION_COOKIE, planted)
    response = client.post("/signin", data={"key": key}, headers={"Origin": BASE})
    assert response.status_code == 303
    issued = response.headers["set-cookie"].split(";")[0].split("=", 1)[1]
    assert issued != planted and len(issued) >= 43
    # The planted value opens nothing, before or after.
    attacker = site.client()
    attacker.cookies.set(SESSION_COOKIE, planted)
    assert attacker.get("/api/shares").status_code == 401


def test_signing_in_again_replaces_the_session(site: Site):
    key = site.user("ada")
    browser = site.browser(key)
    first = browser.cookies.get(SESSION_COOKIE)
    assert browser.post("/signin", data={"key": key}, headers={"Origin": BASE}).status_code == 303
    second = browser.cookies.get(SESSION_COOKIE)
    assert first != second
    old = site.client()
    old.cookies.set(SESSION_COOKIE, first)
    assert old.get("/api/shares").status_code == 401


def test_sign_out_ends_the_session_on_the_server(site: Site):
    key = site.user("ada")
    browser = site.browser(key)
    session = browser.cookies.get(SESSION_COOKIE)
    assert browser.get("/api/shares").status_code == 200

    response = browser.post("/signout", headers={"Origin": BASE})
    assert response.status_code == 303
    assert "Max-Age=0" in response.headers["set-cookie"]
    # A copy of the old cookie, replayed, is worthless.
    replay = site.client()
    replay.cookies.set(SESSION_COOKIE, session)
    assert replay.get("/api/shares").status_code == 401
    assert "Your shares" not in replay.get("/").text


def test_sign_out_is_a_post_and_only_from_this_site(site: Site):
    key = site.user("ada")
    browser = site.browser(key)
    assert browser.get("/signout").status_code == 405
    assert browser.post("/signout", headers={"Origin": "https://evil.example"}).status_code == 403
    assert browser.get("/api/shares").status_code == 200  # still signed in


def test_an_expired_session_is_refused(site: Site, monkeypatch):
    key = site.user("ada")
    browser = site.browser(key)
    assert browser.get("/api/shares").status_code == 200
    import time as real_time

    from trajectory_review.hosted import store as store_module

    later = real_time.time() + 31 * 24 * 3600
    monkeypatch.setattr(store_module.time, "time", lambda: later)
    assert browser.get("/api/shares").status_code == 401


# --- uploading -----------------------------------------------------------------


def test_upload_answers_with_the_link_and_writes_the_share(site: Site):
    key = site.user("ada")
    entries = {**trial_entries("job-a", "trial-1", reward=0), **trial_entries("job-a", "trial-2", reward=1)}
    response = site.client(key).post("/api/shares", content=archive(entries))
    assert response.status_code == 201
    share = response.json()
    assert set(share) >= {"id", "url", "visibility", "title", "job", "trials"}
    assert len(share["id"]) >= 22 and re.fullmatch(r"[A-Za-z0-9_-]+", share["id"])
    assert share["url"] == f"{BASE}/s/{share['id']}/"
    assert (share["visibility"], share["title"], share["job"]) == ("private", "job-a", "job-a")
    assert share["trials"] == ["trial-1", "trial-2"]
    stored = site.data / "shares" / share["id"] / "jobs" / "job-a" / "trial-1" / "agent" / "note.txt"
    assert stored.read_text() == "inside the trial"
    assert everything_under(site.data / "tmp") == set()


def test_title_and_visibility_come_from_the_query_or_from_headers(site: Site):
    key = site.user("ada")
    by_query = site.upload(key, title="  First\tlook \x07 ", visibility="unlisted")
    assert (by_query["title"], by_query["visibility"]) == ("First look", "unlisted")
    response = site.client(key).post(
        "/api/shares",
        content=archive(trial_entries()),
        headers={"X-Share-Title": "Caf%C3%A9%20run", "X-Share-Visibility": "public"},
    )
    assert (response.json()["title"], response.json()["visibility"]) == ("Café run", "public")
    # One trial and no title: the trial's name.
    assert site.upload(key)["title"] == "trial-1"
    assert len(site.upload(key, title="x" * 500)["title"]) == 200


def test_an_unknown_visibility_is_refused(site: Site):
    key = site.user("ada")
    response = site.client(key).post("/api/shares", params={"visibility": "everyone"}, content=archive(trial_entries()))
    assert response.status_code == 400
    assert site.leftovers() == set()


def test_share_ids_are_long_and_do_not_repeat(site: Site):
    key = site.user("ada")
    ids = {site.upload(key)["id"] for _ in range(5)}
    assert len(ids) == 5 and all(SHARE_ID_SHAPE.match(i) and len(i) >= 22 for i in ids)


def hostile_archives() -> dict[str, bytes]:
    def special(name: str, kind: bytes, link: str = "") -> tuple[tarfile.TarInfo, None]:
        info = tarfile.TarInfo(name)
        info.type = kind
        info.linkname = link
        return info, None

    good = trial_entries()
    return {
        "path traversal": archive(good, members=[(tarfile.TarInfo("job-a/../../../evil.txt"), b"EVIL")]),
        "absolute path": archive(good, members=[(tarfile.TarInfo("/tmp/evil-absolute.txt"), b"EVIL")]),
        "symbolic link": archive(good, members=[special("job-a/trial-1/link", tarfile.SYMTYPE, "/etc/passwd")]),
        "hard link": archive(good, members=[special("job-a/trial-1/link", tarfile.LNKTYPE, "job-a/trial-1/result.json")]),
        "device": archive(good, members=[special("job-a/trial-1/dev", tarfile.CHRTYPE)]),
        "pipe": archive(good, members=[special("job-a/trial-1/pipe", tarfile.FIFOTYPE)]),
        "no trial": archive({"job-a/notes/readme.txt": b"x"}),
        "two jobs": archive({**trial_entries("job-a"), **trial_entries("job-b")}),
        "not an archive": b"hello, this is not a gzip tar",
        "truncated": archive(trial_entries(extra={"agent/big.bin": bytes(range(256)) * 200}))[:400],
    }


@pytest.mark.parametrize("case", sorted(hostile_archives()))
def test_a_hostile_or_broken_upload_is_refused_and_leaves_nothing(site: Site, case: str):
    key = site.user("ada")
    response = site.client(key).post("/api/shares", content=hostile_archives()[case])
    assert response.status_code == 400, response.text
    assert response.json()["error"]
    assert site.leftovers() == set()
    assert site.store.list_shares() == []
    assert not any("evil" in name for name in everything_under(site.data.parent))
    assert not Path("/tmp/evil-absolute.txt").exists()


def test_an_empty_body_is_refused(site: Site):
    key = site.user("ada")
    assert site.client(key).post("/api/shares", content=b"").status_code == 400
    assert site.leftovers() == set()


def test_an_upload_over_the_compressed_limit_is_refused(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(max_upload_bytes=2000))
    key = site.user("ada")
    body = archive(trial_entries(extra={"agent/noise.bin": os.urandom(8000)}))
    assert len(body) > 2000

    # Declared honestly: refused from the Content-Length alone.
    response = site.client(key).post("/api/shares", content=body)
    assert response.status_code == 413 and "limit" in response.json()["error"]

    # Sent in pieces with no length declared: counted as it arrives.
    def pieces():
        for start in range(0, len(body), 500):
            yield body[start : start + 500]

    response = site.client(key).post("/api/shares", content=pieces())
    assert response.status_code == 413
    assert site.leftovers() == set() and site.store.list_shares() == []


def test_a_tar_bomb_is_refused_by_the_server(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(max_extracted_bytes=MB))
    key = site.user("ada")
    body = archive(trial_entries(extra={"agent/zeros.bin": b"\x00" * (32 * MB)}))
    assert len(body) < MB
    response = site.client(key).post("/api/shares", content=body)
    assert response.status_code == 413
    assert site.leftovers() == set()


def test_too_many_files_is_refused_by_the_server(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(max_files=20))
    key = site.user("ada")
    entries = trial_entries()
    entries.update({f"job-a/trial-1/agent/f{i}": b"x" for i in range(40)})
    response = site.client(key).post("/api/shares", content=archive(entries))
    assert response.status_code == 413 and "more than 20" in response.json()["error"]
    assert site.leftovers() == set()


def test_the_quota_is_per_user_and_freed_by_deleting(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(quota_bytes=100_000))
    ada, bob = site.user("ada"), site.user("bob")
    big = archive(trial_entries(extra={"agent/data.bin": b"\x05" * 60_000}))

    first = site.upload(ada, big)
    refused = site.client(ada).post("/api/shares", content=big)
    assert refused.status_code == 413 and "quota" in refused.json()["error"]
    assert len(site.store.list_shares()) == 1
    assert everything_under(site.data / "tmp") == set()
    assert not any(name.startswith(".incoming") for name in everything_under(site.data / "shares"))

    # Someone else's quota is untouched.
    site.upload(bob, big)
    # Deleting makes room.
    assert site.client(ada).delete(f"/api/shares/{first['id']}").status_code == 200
    site.upload(ada, big)

    me = site.client(ada).get("/api/me").json()
    assert me["handle"] == "ada" and me["quota_bytes"] == 100_000 and 60_000 < me["used_bytes"] < 100_000


def test_a_used_up_quota_is_refused_before_anything_is_read(tmp_path: Path):
    # Three files and three folders (job, trial, agent), each counted at ENTRY_COST on top of the content.
    exactly = sum(len(content) for content in trial_entries().values()) + 6 * ENTRY_COST
    site = Site(tmp_path, limits=Limits(quota_bytes=exactly))
    key = site.user("ada")
    assert site.upload(key)["size_bytes"] == exactly  # the quota is now used to the byte
    response = site.client(key).post("/api/shares", content=archive(trial_entries()))
    assert response.status_code == 413 and "quota" in response.json()["error"]


def test_empty_files_count_against_the_quota(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(quota_bytes=2 * MB))
    key = site.user("ada")
    entries = trial_entries()
    entries.update({f"job-a/trial-1/agent/empty-{i}": b"" for i in range(300)})
    body = archive(entries)
    assert len(body) < 20_000
    first = site.upload(key, body)
    assert first["size_bytes"] > 300 * ENTRY_COST
    refused = site.client(key).post("/api/shares", content=body)
    assert refused.status_code == 413 and "quota" in refused.json()["error"]


def test_the_number_of_shares_per_user_is_capped(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(max_shares=2))
    key = site.user("ada")
    site.upload(key)
    site.upload(key)
    refused = site.client(key).post("/api/shares", content=archive(trial_entries()))
    assert refused.status_code == 413 and "2 shares" in refused.json()["error"]
    assert site.leftovers() - {name for s in site.store.list_shares() for name in everything_under(site.data / "shares") if name.startswith(s.id)} == set()


def test_a_file_over_the_per_file_limit_is_refused_by_the_server(tmp_path: Path):
    site = Site(tmp_path, limits=Limits(max_json_bytes=MB))
    key = site.user("ada")
    body = archive(trial_entries(extra={"agent/trajectory.json": b" " * (3 * MB)}))
    response = site.client(key).post("/api/shares", content=body)
    assert response.status_code == 413 and "JSON file" in response.json()["error"]
    assert site.leftovers() == set()


def test_a_hostile_result_file_does_not_break_the_upload(site: Site):
    key = site.user("ada")
    for content in (b'{"verifier_result": {"rewards": {"reward": Infinity}}}', b"[" * 200_000, b'{"verifier_result": {"rewards": {"reward": ' + b"9" * 400 + b"}}}"):
        share = site.upload(key, archive({"job-a/t/result.json": content, "job-a/t/agent/x": b""}), visibility="unlisted")
        assert share["summary"] == "1 trial"
        assert site.client().get(f"/s/{share['id']}/").status_code == 200


def test_start_up_clears_what_an_interrupted_run_left(tmp_path: Path):
    from trajectory_review.hosted.app import create_server

    site = Site(tmp_path)
    kept = site.upload(site.user("ada"))["id"]
    shares = site.data / "shares"
    (shares / ".incoming-0123456789abcdef" / "jobs").mkdir(parents=True)
    (shares / ".deleted-x-0000").mkdir()
    (shares / ("O" * 22) / "jobs" / "job").mkdir(parents=True)  # unpacked, but its record was never written
    (site.data / "tmp" / "upload-00.tar.gz").write_bytes(b"half an upload")
    site.store.close()

    create_server(site.data, static_dir=site.static)
    assert sorted(entry.name for entry in shares.iterdir()) == [kept]
    assert list((site.data / "tmp").iterdir()) == []
    assert (shares / kept / "jobs" / "job-a" / "trial-1" / "result.json").is_file()


# --- managing ------------------------------------------------------------------


def test_listing_shows_only_the_callers_own_shares(site: Site):
    ada, bob = site.user("ada"), site.user("bob")
    mine = site.upload(ada, title="mine")
    site.upload(bob, title="theirs")
    listed = site.client(ada).get("/api/shares").json()["shares"]
    assert [s["id"] for s in listed] == [mine["id"]]
    assert site.client().get("/api/shares").status_code == 401


def test_the_owner_changes_title_and_visibility(site: Site):
    key = site.user("ada")
    share = site.upload(key)
    response = site.client(key).patch(f"/api/shares/{share['id']}", json={"title": "Renamed", "visibility": "public"})
    assert response.status_code == 200
    assert (response.json()["title"], response.json()["visibility"]) == ("Renamed", "public")
    assert site.client(key).patch(f"/api/shares/{share['id']}", json={"visibility": "friends"}).status_code == 400
    assert site.client(key).patch(f"/api/shares/{share['id']}", json={}).status_code == 400
    assert site.client(key).patch(f"/api/shares/{share['id']}", content=b"not json").status_code == 400
    assert site.client(key).patch(f"/api/shares/{share['id']}", json={"title": 5}).status_code == 400


def test_another_user_cannot_read_change_or_delete_a_private_share(site: Site):
    ada, mallory = site.user("ada"), site.user("mallory")
    share = site.upload(ada, title="secret work")
    path = f"/api/shares/{share['id']}"
    nothing = site.client(mallory).get("/api/shares/" + "Z" * 22)

    for client in (site.client(mallory), site.browser(mallory)):
        headers = OWN_PAGE if SESSION_COOKIE in client.cookies else {}
        for response in (
            client.get(path),
            client.patch(path, json={"visibility": "public"}, headers=headers),
            client.patch(path, json={"title": "pwned"}, headers=headers),
            client.delete(path, headers=headers),
        ):
            # Not "forbidden": the same answer as for an id that was never issued.
            assert response.status_code == 404
            assert response.json() == nothing.json()

    kept = site.store.get_share(share["id"])
    assert kept is not None and (kept.title, kept.visibility) == ("secret work", "private")
    assert (site.data / "shares" / share["id"] / "jobs" / "job-a" / "trial-1" / "result.json").is_file()


def test_cookie_requests_that_change_things_need_proof_they_came_from_this_site(site: Site):
    key = site.user("ada")
    share = site.upload(key)
    browser = site.browser(key)
    path = f"/api/shares/{share['id']}"

    forged = [
        {},  # what a cross-site form or image tag can send
        {CSRF_HEADER: CSRF_VALUE},  # header but no origin
        {"Origin": BASE},  # origin but no header
        {"Origin": "https://evil.example", CSRF_HEADER: CSRF_VALUE},
        {"Origin": "null", CSRF_HEADER: CSRF_VALUE},
        {"Origin": BASE, CSRF_HEADER: "something-else"},
        {"Sec-Fetch-Site": "cross-site", CSRF_HEADER: CSRF_VALUE},
    ]
    for headers in forged:
        assert browser.patch(path, json={"visibility": "public"}, headers=headers).status_code == 403, headers
        assert browser.delete(path, headers=headers).status_code == 403, headers
        assert browser.post("/api/shares", content=archive(trial_entries()), headers=headers).status_code == 403, headers
    kept = site.store.get_share(share["id"])
    assert kept is not None and kept.visibility == "private"
    assert len(site.store.list_shares()) == 1

    # Reading needs no such proof, and the real page's requests go through.
    assert browser.get("/api/shares").status_code == 200
    assert browser.patch(path, json={"visibility": "unlisted"}, headers=OWN_PAGE).status_code == 200
    assert browser.delete(path, headers=OWN_PAGE).status_code == 200


def test_the_public_address_is_the_origin_that_counts_behind_a_proxy(tmp_path: Path):
    site = Site(tmp_path, public_url="https://share.example.com")
    key = site.user("ada")
    share = site.upload(key)
    assert share["url"] == f"https://share.example.com/s/{share['id']}/"
    browser = TestClient(site.app, base_url="https://share.example.com", follow_redirects=False)
    assert browser.post("/signin", data={"key": key}, headers={"Origin": "https://share.example.com"}).status_code == 303
    path = f"/api/shares/{share['id']}"
    good = {"Origin": "https://share.example.com", CSRF_HEADER: CSRF_VALUE}
    assert browser.patch(path, json={"title": "ok"}, headers=good).status_code == 200
    for origin in (
        "https://share.example.com.evil.example",
        "http://share.example.com",  # the same host over plain http: someone on the network path, not this site
        "https://share.example.com:8443",
    ):
        bad = {"Origin": origin, CSRF_HEADER: CSRF_VALUE}
        assert browser.patch(path, json={"title": "no"}, headers=bad).status_code == 403, origin
        fresh = TestClient(site.app, base_url="https://share.example.com", follow_redirects=False)
        assert fresh.post("/signin", data={"key": key}, headers={"Origin": origin}).status_code == 403, origin
    assert site.store.get_share(share["id"]).title == "ok"


def test_deleting_stops_the_share_and_removes_its_files_at_once(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="public")
    link = f"/s/{share['id']}"
    anyone = site.client()
    assert anyone.get(f"{link}/api/jobs").status_code == 200  # its Harbor server is now cached
    assert share["id"] in site.app.apps

    assert site.client(key).delete(f"/api/shares/{share['id']}").status_code == 200
    assert share["id"] not in site.app.apps and site.closed == [share["id"]]
    assert not (site.data / "shares" / share["id"]).exists()
    assert site.leftovers() == set()
    for path in (link, f"{link}/", f"{link}/api/jobs", f"{link}/api/jobs/job-a/trials/trial-1/files/agent/note.txt"):
        for client in (anyone, site.client(key)):
            assert client.get(path).status_code == 404, path
    assert site.client(key).delete(f"/api/shares/{share['id']}").status_code == 404
    assert share["id"] not in site.client().get("/explore").text


def test_a_share_deleted_by_the_operator_is_dropped_on_the_next_request(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="unlisted")
    assert site.client().get(f"/s/{share['id']}/api/jobs").status_code == 200
    # What `trajectory-review-server share delete` does, from another process.
    assert Store(site.data).delete_share(share["id"]) is True
    assert site.client().get(f"/s/{share['id']}/api/jobs").status_code == 404
    assert share["id"] not in site.app.apps and site.closed == [share["id"]]


def test_only_a_few_harbor_servers_are_kept_and_the_rest_are_closed(tmp_path: Path):
    site = Site(tmp_path, cache_size=2)
    key = site.user("ada")
    ids = [site.upload(key, visibility="unlisted")["id"] for _ in range(3)]
    for share_id in ids:
        assert site.client().get(f"/s/{share_id}/api/jobs").status_code == 200
    assert len(site.app.apps) == 2 and site.closed == [ids[0]]
    # Asking again for the first brings it back and pushes out the least recently used.
    assert site.client().get(f"/s/{ids[0]}/api/jobs").status_code == 200
    assert site.closed == [ids[0], ids[1]] and site.created == [*ids, ids[0]]


def test_a_cached_server_in_use_is_closed_only_when_its_request_ends():
    closed: list[str] = []

    def factory(jobs_dir: Path):
        async def close() -> None:
            closed.append(jobs_dir.name)

        return object(), close

    async def scenario() -> None:
        apps = ShareApps(size=1, factory=factory)
        first = await apps.acquire("a", Path("a"))  # a request on share a is running
        second = await apps.acquire("b", Path("b"))  # pushes a out of the cache
        assert closed == [] and "a" not in apps
        await apps.release(first)
        assert closed == ["a"]
        await apps.drop("b")  # deleted while a request is running
        assert closed == ["a"] and "b" not in apps
        await apps.release(second)
        assert closed == ["a", "b"]
        await apps.acquire("c", Path("c"))
        await apps.close_all()
        assert len(apps) == 0

    asyncio.run(scenario())


# --- who can open a share ------------------------------------------------------


def share_paths(share_id: str) -> list[str]:
    link = f"/s/{share_id}"
    return [
        link,
        f"{link}/",
        f"{link}/jobs/job-a",
        f"{link}/api/jobs",
        f"{link}/api/config",
        f"{link}/api/auth/status",
        f"{link}/api/jobs/job-a",
        f"{link}/api/jobs/job-a/trials/trial-1",
        f"{link}/api/jobs/job-a/trials/trial-1/files/agent/note.txt",
        f"{link}/api/jobs/job-a/trials/trial-1/raw/agent/note.txt",
        f"{link}/api/jobs/job-a/trials/trial-1/files/result.json",
        f"{link}/api/jobs/job-a/trials/trial-1/stream",
        f"{link}/api/run",
    ]


def test_a_private_share_is_not_found_for_everyone_but_its_owner(site: Site):
    ada, mallory = site.user("ada"), site.user("mallory")
    share = site.upload(ada)
    missing = "Q" * 22
    strangers = {
        "no cookie": site.client(),
        "another user's cookie": site.browser(mallory),
        "another user's key": site.client(mallory),
        "a made-up cookie": site.client(),
    }
    strangers["a made-up cookie"].cookies.set(SESSION_COOKIE, "x" * 43)

    for who, client in strangers.items():
        for path, absent in zip(share_paths(share["id"]), share_paths(missing), strict=True):
            response = client.get(path)
            assert response.status_code == 404, (who, path)
            assert "inside the trial" not in response.text and "job-a" not in response.text
            # Indistinguishable from an id that was never issued.
            nothing = client.get(absent)
            assert (response.status_code, response.content) == (nothing.status_code, nothing.content)
            assert dict(response.headers) == dict(nothing.headers), (who, path)
            assert "location" not in response.headers
        for method in ("post", "put", "delete", "patch"):
            assert getattr(client, method)(f"/s/{share['id']}/").status_code == getattr(client, method)(f"/s/{missing}/").status_code == 405

    # Nothing was even built for the strangers' requests.
    assert site.created == []
    owner = site.browser(ada)
    assert owner.get(f"/s/{share['id']}").status_code == 307
    assert owner.get(f"/s/{share['id']}/").status_code == 200
    assert "inside the trial" in owner.get(f"/s/{share['id']}/api/jobs/job-a/trials/trial-1/files/agent/note.txt").text
    assert "inside the trial" in owner.get(f"/s/{share['id']}/api/jobs/job-a/trials/trial-1/raw/agent/note.txt").text
    # The owner's API key works too, for use from a terminal.
    assert site.client(ada).get(f"/s/{share['id']}/api/jobs").status_code == 200


def test_private_and_unlisted_answers_are_not_indexed_or_cached(site: Site):
    key = site.user("ada")
    private = site.upload(key)["id"]
    unlisted = site.upload(key, visibility="unlisted")["id"]
    owner = site.browser(key)
    for share_id, client in ((private, owner), (unlisted, site.client())):
        for path in share_paths(share_id):
            response = client.get(path)
            assert response.headers["x-robots-tag"] == "noindex, nofollow", path
            assert response.headers["cache-control"] == "private, no-store", path
    # A refusal says the same.
    refusal = site.client().get(f"/s/{private}/")
    assert refusal.headers["x-robots-tag"] == "noindex, nofollow"
    assert refusal.headers["cache-control"] == "private, no-store"


def test_an_unlisted_share_opens_for_anyone_with_the_link_and_is_not_listed(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="unlisted", title="Unlisted thing")
    anyone = site.client()
    assert anyone.get(f"/s/{share['id']}/").status_code == 200
    assert "inside the trial" in anyone.get(f"/s/{share['id']}/api/jobs/job-a/trials/trial-1/files/agent/note.txt").text
    explore = anyone.get("/explore").text
    assert share["id"] not in explore and "Unlisted thing" not in explore


def test_a_public_share_is_listed_and_indexable(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="public", title="Public thing")
    anyone = site.client()
    page = anyone.get(f"/s/{share['id']}/")
    assert page.status_code == 200 and "x-robots-tag" not in page.headers
    assert page.headers["cache-control"] == "no-cache"
    explore = anyone.get("/explore").text
    assert f'href="/s/{share["id"]}/"' in explore and "Public thing" in explore


def test_changing_visibility_takes_effect_at_once(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="public")
    anyone = site.client()
    assert anyone.get(f"/s/{share['id']}/api/jobs").status_code == 200
    site.client(key).patch(f"/api/shares/{share['id']}", json={"visibility": "private"})
    assert anyone.get(f"/s/{share['id']}/api/jobs").status_code == 404
    assert anyone.get(f"/s/{share['id']}/").status_code == 404
    assert share["id"] not in anyone.get("/explore").text


@pytest.mark.parametrize(
    "share_id",
    [
        "",
        "short",
        "..",
        "../../etc/passwd",
        "%2e%2e",
        "a" * 200,
        "<script>alert(1)</script>",
        "abc def ghi jkl mno pqr",
        "实验实验实验实验实验实验实验实验实验实验实验实",
        "AAAAAAAAAAAAAAAAAAAAA\x00",
        "AAAAAAAAAAAAAAAAAAAAAA;x",
        ".deleted-AAAAAAAAAAAAAAAAAAAAAA",
        ".incoming-0000000000000000",
    ],
)
def test_a_strange_share_id_is_simply_not_found(site: Site, share_id: str):
    key = site.user("ada")
    real = site.upload(key, visibility="public")["id"]
    (site.data / "shares" / ".incoming-0000000000000000" / "jobs").mkdir(parents=True)
    for tail in ("", "/", "/api/jobs", f"/../{real}/api/jobs"):
        status, headers, body = raw_request(site.app, f"/s/{share_id}{tail}")
        if tail.startswith("/../") and status != 404:
            continue  # the path named the real share after all
        assert status == 404, (share_id, tail)
        assert b"<script>" not in body and share_id.encode("utf-8", "replace") not in body or share_id == ""
        assert headers["content-type"].startswith("text/plain")
    assert site.created == []


# --- reading through a share's prefix ------------------------------------------


@pytest.fixture
def two_shares(site: Site):
    """Two users' shares on one server, and a file beside the data that must never be served."""
    ada, bob = site.user("ada"), site.user("bob")
    mine = site.upload(ada, visibility="unlisted")
    theirs = site.upload(
        bob, archive(trial_entries("job-b", "trial-9", extra={"agent/private.txt": b"BOBS-PRIVATE-FILE"})), visibility="private"
    )
    (site.data / "outside.txt").write_text("OUTSIDE-THE-SHARE")
    (site.data / "shares" / mine["id"] / "beside-jobs.txt").write_text("OUTSIDE-THE-SHARE")
    return site, mine["id"], theirs["id"]


def test_the_api_under_a_share_reads_that_share(two_shares):
    site, mine, _ = two_shares
    client = site.client()
    jobs = client.get(f"/s/{mine}/api/jobs").json()
    assert [job["name"] for job in jobs["items"]] == ["job-a"]
    files = client.get(f"/s/{mine}/api/jobs/job-a/trials/trial-1/files")
    assert files.status_code == 200 and "note.txt" in files.text
    note = client.get(f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/note.txt")
    assert note.text == "inside the trial" and note.headers["content-type"].startswith("text/plain")
    assert client.head(f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/note.txt").status_code == 200


def test_no_path_through_one_share_reaches_another_share_or_the_server(two_shares):
    site, mine, theirs = two_shares
    data = str(site.data)
    up = "../" * 8
    encoded = "..%2F" * 8
    base = f"/s/{mine}/api/jobs/job-a/trials/trial-1"
    attempts = [
        f"{base}/files/{up}outside.txt",
        f"{base}/files/../../../beside-jobs.txt",
        f"{base}/raw/{up}outside.txt",
        f"{base}/files/{up}{data.lstrip('/')}/outside.txt",
        f"{base}/files/{data}/outside.txt",
        f"{base}/files//{data.lstrip('/')}/outside.txt",
        f"{base}/files/../../../../{theirs}/jobs/job-b/trial-9/agent/private.txt",
        f"{base}/raw/../../../../{theirs}/jobs/job-b/trial-9/agent/private.txt",
        f"/s/{mine}/api/jobs/../../{theirs}/jobs/job-b/trials/trial-9/files/agent/private.txt",
        f"/s/{mine}/api/jobs/job-a/trials/../../../{theirs}/jobs/job-b/trial-9/files/agent/private.txt",
        f"/s/{mine}/api/jobs/..%2F..%2F{theirs}%2Fjobs%2Fjob-b/trials/trial-9/files/agent/private.txt",
        f"/s/{mine}/../{theirs}/api/jobs",
        f"/s/{mine}/../{theirs}/api/jobs/job-b/trials/trial-9/files/agent/private.txt",
        f"/s/{mine}/api/../../{theirs}/api/jobs",
        f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/..\\..\\..\\..\\outside.txt",
        f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/note.txt\x00/../../../../outside.txt",
        f"/s/{mine}/api/jobs?job=../../{theirs}",
        f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/note.txt?step=../../../../{theirs}/jobs/job-b/trial-9",
        f"/s/{mine}/api/compare?jobs=../../{theirs}/jobs/job-b",
    ]
    for path in attempts:
        # Exactly as written, and again with the dots and slashes percent-encoded.
        for decoded, raw in ((path, None), (path, path.replace("../", "..%2F").encode("utf-8"))):
            status, _, body = raw_request(site.app, decoded.split("?")[0], raw_path=raw)
            assert b"OUTSIDE-THE-SHARE" not in body and b"BOBS-PRIVATE-FILE" not in body, path
            # (An error may repeat the request's own words; what counts is a value from the other share.)
            assert b'"job-b"' not in body and b'"trial-9"' not in body and b"private.txt" not in body.replace(path.encode(), b""), path
        via_client = site.client().get(path.replace("../", encoded[:5]).replace("\x00", "%00"))
        assert "OUTSIDE-THE-SHARE" not in via_client.text and "BOBS-PRIVATE-FILE" not in via_client.text, path
        assert '"job-b"' not in via_client.text, path

    # A path with ".." in it is refused outright rather than passed on.
    status, _, _ = raw_request(site.app, f"{base}/files/agent/../agent/note.txt")
    assert status == 400


def test_a_share_never_lists_or_serves_what_is_beside_its_jobs_folder(two_shares):
    site, mine, theirs = two_shares
    client = site.client()
    listed = client.get(f"/s/{mine}/api/jobs").text
    assert theirs not in listed and "job-b" not in listed and "beside-jobs" not in listed
    for job in (theirs, "shares", "..", "jobs", "tmp", "meta.sqlite3"):
        response = client.get(f"/s/{mine}/api/jobs/{job}")
        assert "BOBS-PRIVATE-FILE" not in response.text and "job-b" not in response.text


def test_writes_under_a_share_are_refused(two_shares):
    site, mine, _ = two_shares
    owner = site.client()
    for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"):
        for tail in ("", "/", "/api/jobs/job-a", "/api/jobs/job-a/trials/trial-1/files/agent/note.txt", "/api/run", "/api/jobs/job-a/upload"):
            response = owner.request(method, f"/s/{mine}{tail}")
            assert response.status_code == 405, (method, tail)
            assert response.headers["allow"] == "GET, HEAD"
    assert (site.data / "shares" / mine / "jobs" / "job-a" / "trial-1" / "agent" / "note.txt").is_file()


def test_harbor_routes_that_reach_the_network_or_run_pages_are_refused_under_a_share(two_shares):
    site, mine, _ = two_shares
    page = site.data / "shares" / mine / "jobs" / "job-a" / "trial-1" / "agent" / "page.html"
    page.write_text("<script>document.title='ran'</script>")
    client = site.client()
    for tail in (
        "/api/auth/organizations",
        "/api/auth/login-url",
        "/api/auth/logout",
        "/api/run",
        "/api/run/options",
        "/api/run/models",
        "/api/run/history",
        "/api/source/jobs",
        "/api/jobs/job-a/upload",
        "/api/jobs/job-a/summarize",
        "/api/jobs/job-a/trials/trial-1/summarize",
        "/api/jobs/job-a/trials/trial-1/preview/agent/page.html",
    ):
        response = client.get(f"/s/{mine}{tail}")
        assert response.status_code == 403, tail
        assert "ran" not in response.text
    # A line break or other control character in the path does not slip a route past the list.
    for tail in ("/api/run/a\nb/status", "/api/run/\n", "/api/jobs/job-a/upload\n", "/api/jobs/a\nb/trials/t/preview/x.html", "/api/auth/x\ty"):
        status, _, _ = raw_request(site.app, f"/s/{mine}{tail}")
        assert status in (400, 403), repr(tail)
        assert safety.refused_route(tail), repr(tail)
    assert site.created == []  # refused before Harbor was involved at all

    # Sign-in status is answered here, as "signed out", and never by Harbor.
    status = client.get(f"/s/{mine}/api/auth/status")
    assert status.status_code == 200 and status.json() == {"authenticated": False, "username": None}
    # So is the live-editor status.
    stream = client.get(f"/s/{mine}/api/jobs/job-a/trials/trial-1/stream")
    assert stream.json() == {"state": "disconnected", "available": False}
    assert site.created == []

    # The page's source is still readable, as text a browser will not run.
    source = client.get(f"/s/{mine}/api/jobs/job-a/trials/trial-1/files/agent/page.html")
    assert source.status_code == 200 and source.headers["content-type"].startswith("text/plain")
    assert source.headers["x-content-type-options"] == "nosniff"


def test_only_so_many_requests_read_through_harbor_at_once(tmp_path: Path):
    site = Site(tmp_path, max_reads=2)
    share = site.upload(site.user("ada"), visibility="unlisted")
    path = f"/s/{share['id']}/api/jobs"
    assert site.client().get(path).status_code == 200
    site.app._reading = 2  # two requests are in Harbor right now
    busy = site.client().get(path)
    assert busy.status_code == 503 and busy.headers["x-robots-tag"] == "noindex, nofollow"
    # The page itself and the answers this server gives without Harbor are not held up.
    assert site.client().get(f"/s/{share['id']}/").status_code == 200
    assert site.client().get(f"/s/{share['id']}/api/auth/status").status_code == 200
    site.app._reading = 0
    assert site.client().get(path).status_code == 200 and site.app._reading == 0
    # An error inside Harbor still gives the place back.
    assert site.client().get(f"/s/{share['id']}/api/jobs/nope/trials/nope/files/x").status_code == 404
    assert site.app._reading == 0


def test_config_under_a_share_reports_everything_off_and_no_server_path(two_shares):
    site, mine, _ = two_shares
    response = site.client().get(f"/s/{mine}/api/config")
    config = response.json()
    assert config["mode"] == "jobs"
    for flag in ("upload", "launch", "analysis", "controls", "pages"):
        assert config["capabilities"][flag] is False, flag
    assert config["folder"] == "trial-1"  # the share's title, not where it is kept
    assert str(site.data) not in response.text and "shares/" not in response.text


def test_no_answer_under_a_share_names_where_the_server_keeps_it(two_shares):
    site, mine, _ = two_shares
    client = site.client()
    job = client.get(f"/s/{mine}/api/jobs/job-a")
    assert job.status_code == 200 and job.json()["job_uri"] == "file:///share/job-a"
    assert int(job.headers["content-length"]) == len(job.content)
    assert client.head(f"/s/{mine}/api/jobs/job-a").headers["content-length"] == job.headers["content-length"]
    paths = share_paths(mine) + [
        f"/s/{mine}/api/jobs/job-a/trials",
        f"/s/{mine}/api/jobs/job-a/trials/trial-1/files",
        f"/s/{mine}/api/jobs/job-a/trials/trial-1/artifacts",
        f"/s/{mine}/api/jobs/nope",
        f"/s/{mine}/api/jobs/job-a/trials/nope/files/x",
        f"/s/{mine}/api/rollouts",
        f"/s/{mine}/api/compare?job=job-a",
    ]
    for path in paths:
        response = client.get(path)
        assert str(site.data) not in response.text and site.data.name + "/shares" not in response.text, path
    # A file of the share is sent as it is, even if it mentions such a path itself.
    stored = site.data / "shares" / mine / "jobs" / "job-a" / "trial-1" / "agent" / "paths.json"
    stored.write_text('{"cwd": "' + str(site.data / "shares" / mine / "jobs") + '"}')
    raw = client.get(f"/s/{mine}/api/jobs/job-a/trials/trial-1/raw/agent/paths.json")
    assert raw.status_code == 200 and raw.text == stored.read_text()


def test_every_answer_under_a_share_carries_the_safety_headers(two_shares):
    site, mine, _ = two_shares
    client = site.client()
    for path in share_paths(mine) + [f"/s/{mine}/api/nothing-here", f"/s/{mine}/api/jobs/nope/trials/nope"]:
        response = client.get(path)
        assert response.headers["x-content-type-options"] == "nosniff", path
        assert response.headers["referrer-policy"] == "no-referrer", path
        policy = response.headers["content-security-policy"]
        assert "default-src 'self'" in policy or "default-src 'none'" in policy, path
        assert "unsafe-inline'" not in policy.split("script-src")[1].split(";")[0] if "script-src" in policy else True
        assert "http:" not in policy and "https:" not in policy and "*" not in policy, path


def test_a_shared_svg_or_html_file_cannot_run_as_a_page_of_this_site(site: Site):
    key = site.user("mallory")
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/shares")</script></svg>'
    share = site.upload(
        key,
        archive(trial_entries(extra={"agent/evil.svg": svg, "agent/evil.html": b"<script>alert(1)</script>"})),
        visibility="unlisted",
    )
    client = site.client()
    base = f"/s/{share['id']}/api/jobs/job-a/trials/trial-1"

    image = client.get(f"{base}/files/agent/evil.svg")
    assert image.headers["content-type"].startswith("image/svg+xml")
    policy = image.headers["content-security-policy"]
    # Opened directly it is sandboxed (an origin of its own, no scripts), and no inline script is allowed anyway.
    assert policy.endswith("; sandbox") and "sha256-" not in policy and "'unsafe-inline'" not in policy.split("style-src")[0]
    assert image.headers["x-content-type-options"] == "nosniff"

    as_text = client.get(f"{base}/files/agent/evil.html")
    assert as_text.headers["content-type"].startswith("text/plain")
    raw = client.get(f"{base}/raw/agent/evil.html")
    assert "sandbox" in raw.headers["content-security-policy"] and "default-src 'none'" in raw.headers["content-security-policy"]
    assert raw.headers["content-disposition"].startswith("attachment")
    assert client.get(f"{base}/preview/agent/evil.html").status_code == 403
    # Nothing a share serves is typed as script, so the pages' "script-src 'self'" cannot be fed from one.
    for name in ("agent/evil.svg", "agent/evil.html", "agent/note.txt", "result.json"):
        for route in ("files", "raw"):
            kind = client.get(f"{base}/{route}/{name}").headers["content-type"]
            assert "javascript" not in kind and "ecmascript" not in kind


# --- the web app's page for a share --------------------------------------------


def test_the_page_is_adjusted_for_the_share_prefix(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="unlisted", title="Run 7")
    response = site.client().get(f"/s/{share['id']}/")
    text = response.text
    prefix = f"/s/{share['id']}"
    assert response.headers["content-type"].startswith("text/html")
    assert f'"basename":"{prefix}/"' in text and '"basename":"/"' not in text
    boot = f'<script>window.__REVIEW_API_BASE__="{prefix}";</script>'
    assert text.count(boot) == 1
    assert text.index(boot) == text.index("<script")  # before every other script
    # Apart from those two changes and the tags in the head, it is the built page.
    restored = text.replace(boot, "").replace(f'"basename":"{prefix}/"', '"basename":"/"')
    restored = re.sub(r'<meta property="og:[^>]*/>', "", restored)
    assert restored == INDEX_HTML
    # Any address under the share that is not the API gets the same page (the app routes it).
    for tail in ("/jobs/job-a", "/jobs/job-a/trials/trial-1", "/anything/else", "/assets/app.js", "/docs", "/openapi.json"):
        assert site.client().get(f"{prefix}{tail}").text == text, tail
    head = site.client().head(f"{prefix}/")
    assert head.status_code == 200 and head.content == b"" and int(head.headers["content-length"]) == len(response.content)


def test_the_pages_content_policy_admits_its_own_inline_scripts_and_no_others(site: Site):
    key = site.user("ada")
    share = site.upload(key, visibility="public", title=EVIL_TITLE)
    response = site.client().get(f"/s/{share['id']}/")
    page = Page(response.text)
    policy = response.headers["content-security-policy"]
    script_src = next(part for part in policy.split("; ") if part.startswith("script-src "))

    # Exactly the built page's three inline scripts plus the one this server adds.
    assert len(page.inline_scripts) == 4
    allowed = re.findall(r"'sha256-[^']+'", script_src)
    assert sorted(allowed) == sorted(sha(body) for body in page.inline_scripts)
    assert script_src.split(" ")[1:3] == ["'self'", "'wasm-unsafe-eval'"]
    assert "'unsafe-inline'" not in script_src and "'unsafe-eval'" not in script_src
    # And it is the local tool's policy for those hashes, nothing looser.
    assert policy == safety.content_policy(safety.script_hashes(response.text))
    assert page.handlers == []

    # A different share has a different page, so a different policy: hashes are of the page actually sent.
    other = site.upload(key, visibility="public")
    assert site.client().get(f"/s/{other['id']}/").headers["content-security-policy"] != policy


def test_a_title_with_html_in_it_stays_text_in_the_link_preview_tags(site: Site):
    key = site.user("ada")
    hostile_reward = archive(
        {
            "job-a/t/result.json": b'{"verifier_result": {"rewards": {"reward": "\\"><script>alert(3)</script>"}}}',
            "job-a/t/agent/x": b"",
        }
    )
    share = site.upload(key, hostile_reward, visibility="unlisted", title=EVIL_TITLE)
    text = site.client().get(f"/s/{share['id']}/").text
    page = Page(text)
    assert page.meta["og:title"] == EVIL_TITLE  # round-trips as text
    assert page.meta["og:description"] == "1 trial"
    assert page.meta["og:type"] == "website"
    assert "<img src=x" not in text and "alert(2)" not in "".join(page.inline_scripts) and "alert(3)" not in text
    assert len(page.inline_scripts) == 4
    assert text.index("og:title") < text.index("</head>")


def test_link_preview_tags_describe_the_trials_and_are_left_off_private_shares(site: Site):
    key = site.user("ada")
    entries = {**trial_entries("job-a", "t1", reward=0), **trial_entries("job-a", "t2", reward=1)}
    public = site.upload(key, archive(entries), visibility="public", title="Two runs")
    page = Page(site.client().get(f"/s/{public['id']}/").text)
    assert page.meta == {"og:title": "Two runs", "og:description": "2 trials · reward 0 and 1", "og:type": "website"}

    private = site.upload(key, archive(entries), title="Private runs")
    text = site.browser(key).get(f"/s/{private['id']}/").text
    assert "og:" not in text and "Private runs" not in text


def test_render_index_refuses_an_id_that_is_not_plain(tmp_path: Path):
    for bad in ('x";alert(1);//', "a/b", "a b", "</script>", ""):
        share = Share(bad, 1, "ada", "t", "public", "job", ["t"], "1 trial", 1, 1, 0)
        with pytest.raises(ValueError):
            render_index(INDEX_HTML, share)


def test_a_page_with_no_script_or_head_is_still_served(tmp_path: Path):
    (tmp_path / "static").mkdir()
    (tmp_path / "static" / "index.html").write_text("<html><body>app</body></html>")
    site = Site(tmp_path)
    key = site.user("ada")
    share = site.upload(key, visibility="public", title=EVIL_TITLE)
    response = site.client().get(f"/s/{share['id']}/")
    assert response.status_code == 200
    assert response.text == f'<html><body>app<script>window.__REVIEW_API_BASE__="/s/{share["id"]}";</script></body></html>'
    assert sha(f'window.__REVIEW_API_BASE__="/s/{share["id"]}";') in response.headers["content-security-policy"]


# --- the web app's files, and this server's own pages --------------------------


def test_the_web_apps_files_are_served_from_the_root_for_everyone(site: Site):
    client = site.client()
    script = client.get("/assets/app.js")
    assert script.status_code == 200 and "javascript" in script.headers["content-type"]
    assert script.headers["x-content-type-options"] == "nosniff"
    assert script.headers["content-security-policy"] == safety.content_policy([])
    assert client.get("/fonts/a.woff2").status_code == 200
    assert client.get("/favicon.svg").headers["content-type"].startswith("image/svg+xml")
    for path in ("/assets/../index.html", "/assets/%2e%2e/index.html", "/assets/..%2F..%2Fdata%2Fmeta.sqlite3", "/fonts/../../data/meta.sqlite3"):
        status, _, body = raw_request(site.app, path.replace("%2e", ".").replace("%2F", "/"))
        assert status == 404 and b"SQLite" not in body, path
    assert client.get("/index.html").status_code == 404
    assert client.get("/meta.sqlite3").status_code == 404


def pages_of(site: Site, key: str) -> dict[str, str]:
    browser = site.browser(key)
    return {
        "signed-out home": site.client().get("/").text,
        "sign-in": site.client().get("/signin").text,
        "failed sign-in": site.client().post("/signin", data={"key": EVIL_TITLE}, headers={"Origin": BASE}).text,
        "signed-in home": browser.get("/").text,
        "explore": site.client().get("/explore").text,
        "explore, signed in": browser.get("/explore").text,
        "not found": site.client().get("/no/such/page").text,
    }


def test_text_people_supply_is_escaped_on_every_page(site: Site):
    key = site.user("ada")
    hostile_names = archive(
        {
            "<b>job<b>&amp;/<i>trial<i>/result.json": b'{"verifier_result": {"rewards": {"reward": 1}}}',
            "<b>job<b>&amp;/<i>trial<i>/agent/x": b"",
        }
    )
    public = site.upload(key, hostile_names, visibility="public", title=EVIL_TITLE)
    site.upload(key, hostile_names, title=EVIL_TITLE + " (private)")
    assert public["job"] == "<b>job<b>&amp;" and public["trials"] == ["<i>trial<i>"]

    pages = pages_of(site, key)
    assert EVIL_TITLE not in "".join(pages.values())
    for name, text in pages.items():
        page = Page(text)
        assert page.inline_scripts == [], name
        assert page.script_sources == ["/site.js"], name
        assert page.handlers == [] and page.styles == 0, name
        assert "<img src=x" not in text and "<b>job" not in text and "<i>trial" not in text, name
    assert "&lt;img src=x onerror=alert(1)&gt;" in pages["signed-in home"]
    assert "&lt;img src=x onerror=alert(1)&gt;" in pages["explore"]
    assert "&lt;b&gt;job&lt;b&gt;&amp;amp;" in pages["explore"]
    assert "(private)" not in pages["explore"]


def test_this_servers_pages_allow_no_inline_script_or_style(site: Site):
    key = site.user("ada")
    site.upload(key, visibility="public")
    browser = site.browser(key)
    for client, path in ((site.client(), "/"), (site.client(), "/explore"), (site.client(), "/signin"), (browser, "/"), (site.client(), "/nope")):
        response = client.get(path)
        policy = response.headers["content-security-policy"]
        assert "'unsafe-inline'" not in policy and "'unsafe-eval'" not in policy
        assert "default-src 'none'" in policy and "script-src 'self'" in policy and "frame-ancestors 'none'" in policy
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["x-frame-options"] == "DENY"
        assert response.headers["cache-control"] == "no-store"
    assert "javascript" in site.client().get("/site.js").headers["content-type"]
    assert site.client().get("/site.css").headers["content-type"].startswith("text/css")
    css = site.client().get("/site.css").text
    for token in ("#111", "#fafafa", "#a1a1a1", "#1c1c1c", "rgba(255, 255, 255, 0.06)", "8px", "#05df72", "#ff6467", "system-ui"):
        assert token in css, token


def test_the_home_page_signed_out_explains_and_offers_sign_in(site: Site):
    text = site.client().get("/").text
    assert 'action="/signin"' in text and 'method="post"' in text and 'type="password"' in text
    assert "invitation" in text and "Explore" in text


def test_the_home_page_signed_in_lists_shares_and_gives_the_commands(tmp_path: Path):
    site = Site(tmp_path, public_url="https://share.example.com")
    key = site.user("ada")
    share = site.upload(key, title="My run", visibility="unlisted")
    browser = TestClient(site.app, base_url="https://share.example.com", follow_redirects=False)
    browser.post("/signin", data={"key": key}, headers={"Origin": "https://share.example.com"})
    text = browser.get("/").text
    assert "Your shares" in text and "My run" in text and f'href="/s/{share["id"]}/"' in text
    assert f'data-share-id="{share["id"]}"' in text and f'data-delete-share="{share["id"]}"' in text
    assert '<option value="unlisted" selected>' in text
    assert "trajectory-review login --server https://share.example.com" in text
    assert "trajectory-review share " in text
    assert key not in text
    assert 'action="/signout"' in text


def test_explore_shows_public_shares_newest_first_in_pages(site: Site, monkeypatch):
    from trajectory_review.hosted import store as store_module

    key = site.user("ada")
    clock = [1_700_000_000]
    monkeypatch.setattr(store_module.time, "time", lambda: clock[0])
    for number in range(23):
        clock[0] += 60
        site.upload(key, visibility="public", title=f"Run number {number:02d}.")
    site.upload(key, visibility="unlisted", title="Hidden one")

    first = site.client().get("/explore").text
    titles = re.findall(r"Run number (\d\d)\.", first)
    assert titles == [f"{n:02d}" for n in range(22, 2, -1)]
    assert 'href="/explore?page=2"' in first and "page=0" not in first
    second = site.client().get("/explore?page=2").text
    assert re.findall(r"Run number (\d\d)\.", second) == ["02", "01", "00"]
    assert 'href="/explore?page=1"' in second and "page=3" not in second
    assert "Hidden one" not in first + second
    for odd in ("0", "-5", "abc", "999999999999999999999", "2;drop"):
        assert site.client().get("/explore", params={"page": odd}).status_code == 200


def test_unknown_api_routes_and_methods_are_refused_plainly(site: Site):
    key = site.user("ada")
    client = site.client(key)
    assert client.get("/api/users").status_code == 404
    assert client.put("/api/shares").status_code == 405
    assert client.post("/api/me").status_code == 405
    assert client.get("/api/shares/" + "x" * 500).status_code == 404
    status, _, _ = raw_request(site.app, "/api/shares/../../etc/passwd", headers={"Authorization": f"Bearer {key}"})
    assert status == 404


def test_a_share_tells_the_app_it_keeps_no_notes(site):
    key = site.user("alice")
    share = site.upload(key, visibility="unlisted")
    anyone = site.client()
    info = anyone.get(f"/s/{share['id']}/review-api/info")
    assert info.status_code == 200
    assert info.headers["content-type"].startswith("application/json")
    assert info.json() == {"notesStore": False, "notesDir": None}
    assert anyone.get(f"/s/{share['id']}/review-api/notes").status_code == 404
    # Nothing can be saved through a share.
    saved = anyone.put(
        f"/s/{share['id']}/review-api/notes/job-a/trial-1",
        content="{}",
        headers={"x-requested-with": "trajectory-review", "content-type": "application/json"},
    )
    assert saved.status_code in (403, 404, 405)
    # A private share answers "not found" here too, to anyone but its owner.
    private = site.upload(key, visibility="private")
    assert anyone.get(f"/s/{private['id']}/review-api/info").status_code == 404


def test_the_web_apps_hashed_files_may_be_kept_for_good(site):
    """A hundred small files load once, not on every visit."""
    anyone = site.client()
    script = anyone.get("/assets/app.js")
    assert script.status_code == 200
    assert script.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert script.headers["x-content-type-options"] == "nosniff"
    font = anyone.get("/fonts/a.woff2")
    assert font.headers["cache-control"] == "public, max-age=86400"
    # A missing file is not told to be kept, and pages and shares keep their own rules.
    assert "immutable" not in anyone.get("/assets/nope.js").headers.get("cache-control", "")
    key = site.user("alice")
    share = site.upload(key, visibility="unlisted")
    assert anyone.get(f"/s/{share['id']}/").headers["cache-control"] == "private, no-store"
    assert "immutable" not in anyone.get("/").headers.get("cache-control", "")

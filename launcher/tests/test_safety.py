"""The four safety cases from the build plan, plus the read-only rule.

Middleware cases run against a tiny stand-in app. The path cases run against
Harbor's real server, because path confinement is Harbor's code and the claim
to prove is that it holds under our launcher.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from trajectory_review.cli import build_app
from trajectory_review.safety import (
    SafetyMiddleware,
    content_policy,
    cookie_name,
    inline_script_hashes,
)

PORT = 8090
TOKEN = "test-token-value"
BASE = f"http://127.0.0.1:{PORT}"


def _stub_app():
    async def hello(request):
        return PlainTextResponse("hello")

    return Starlette(routes=[Route("/", hello, methods=["GET", "POST", "DELETE"])])


@pytest.fixture
def client():
    app = SafetyMiddleware(_stub_app(), token=TOKEN, port=PORT)
    return TestClient(app, base_url=BASE, follow_redirects=False)


def _authed(client: TestClient) -> TestClient:
    client.cookies.set(cookie_name(PORT), TOKEN)
    return client


def test_wrong_host_is_refused(client):
    _authed(client)
    for host in ("evil.example", f"evil.example:{PORT}", "127.0.0.1:9999", "127.0.0.1"):
        response = client.get("/", headers={"host": host})
        assert response.status_code == 403, host
        assert "hello" not in response.text


def test_localhost_name_is_accepted(client):
    _authed(client)
    assert client.get("/", headers={"host": f"localhost:{PORT}"}).status_code == 200


def test_missing_token_is_refused(client):
    response = client.get("/")
    assert response.status_code == 403
    assert "hello" not in response.text


def test_wrong_token_is_refused(client):
    client.cookies.set(cookie_name(PORT), "not-the-token")
    assert client.get("/").status_code == 403
    assert client.get("/?t=not-the-token").status_code == 403


def test_token_link_sets_cookie_and_drops_token_from_address(client):
    response = client.get(f"/?t={TOKEN}&tab=files")
    assert response.status_code == 303
    assert response.headers["location"] == "/?tab=files"
    cookie = response.headers["set-cookie"]
    assert f"{cookie_name(PORT)}={TOKEN}" in cookie
    assert "HttpOnly" in cookie and "SameSite=Strict" in cookie
    # The cookie the redirect set is enough for the next request.
    assert client.get("/").status_code == 200


def test_token_link_keeps_the_address_exactly_as_sent(client):
    cases = {
        # A job name outside Latin-1, and a "#" and a "%" in a name, percent-encoded as browsers send them.
        f"/jobs/%E5%AE%9E%E9%AA%8C?t={TOKEN}": "/jobs/%E5%AE%9E%E9%AA%8C",
        f"/jobs/a%23b?t={TOKEN}": "/jobs/a%23b",
        f"/jobs/50%25?t={TOKEN}&tab=files": "/jobs/50%25?tab=files",
    }
    for url, location in cases.items():
        response = client.get(url)
        assert response.status_code == 303, url
        assert response.headers["location"] == location, url


def test_token_link_cannot_redirect_to_another_site(client):
    response = client.get(f"//evil.example/?t={TOKEN}")
    assert response.status_code == 303
    location = response.headers["location"]
    assert location.startswith("/") and not location.startswith("//")


def test_token_that_is_not_plain_text_is_refused_cleanly(client):
    assert client.get("/?t=%C3%A9").status_code == 403


def test_writes_are_refused_even_with_token(client):
    _authed(client)
    assert client.post("/").status_code == 405
    assert client.delete("/").status_code == 405


def _client_for(jobs: Path, tmp_path: Path) -> TestClient:
    static = tmp_path / "static"
    static.mkdir(exist_ok=True)
    (static / "index.html").write_text("<html><body>app</body></html>")
    client = TestClient(
        build_app(jobs, port=PORT, token=TOKEN, static_dir=static),
        base_url=BASE,
        follow_redirects=False,
    )
    client.cookies.set(cookie_name(PORT), TOKEN)
    return client


def test_routes_that_reach_the_network_or_run_trial_pages_are_refused(harbor_client):
    client, _, _ = harbor_client
    for path in (
        "/api/auth/organizations",
        "/api/auth/login-url",
        "/auth/callback",
        "/api/run",
        "/api/run/options",
        "/api/run/models",
        "/api/source/jobs",
        "/api/jobs/job-a/upload",
        "/api/jobs/job-a/summarize",
        "/api/jobs/job-a/trials/trial-1/summarize",
        "/api/jobs/job-a/trials/trial-1/preview/agent/page.html",
        "/docs",
        "/redoc",
        "/openapi.json",
    ):
        assert client.get(path).status_code == 403, path


def test_a_line_break_in_the_path_does_not_slip_a_route_past_the_refusals(harbor_client):
    """Harbor's router takes "/api/jobs/x/upload" followed by a line break as the upload route."""
    client, _, _ = harbor_client
    for path in (
        "/api/jobs/job-a/upload%0A",
        "/api/jobs/job-a/summarize%0A",
        "/api/run/a%0Ab/status",
        "/api/run%0A",
        "/api/source/jobs%0A",
        "/api/jobs/job-a/trials/trial-1/preview/agent/page.html%0A",
        "/api/jobs/job%0Aa/trials/trial-1/preview/agent/page.html",
    ):
        assert client.get(path).status_code == 403, path


def test_a_job_trial_or_file_named_like_a_refused_route_is_still_served(tmp_path: Path):
    jobs = tmp_path / "jobs"
    names = ("upload", "summarize", "analysis", "run")
    for job in names:
        trial = jobs / job / "auth"
        (trial / "agent").mkdir(parents=True)
        (trial / "config.json").write_text("{}")
        (trial / "agent" / "upload").write_text("a file called upload")
    client = _client_for(jobs, tmp_path)
    for job in names:
        assert client.get(f"/jobs/{job}").status_code == 200, job
        assert client.get(f"/api/jobs/{job}").status_code != 403, job
        response = client.get(f"/api/jobs/{job}/trials/auth/files/agent/upload")
        assert response.status_code == 200 and "a file called upload" in response.text, job


def test_a_trial_page_is_never_served_as_a_running_page(harbor_client):
    client, jobs, _ = harbor_client
    page = jobs / "job-a" / "trial-1" / "agent" / "page.html"
    page.write_text("<script>document.title='ran'</script>")
    assert client.get("/api/jobs/job-a/trials/trial-1/preview/agent/page.html").status_code == 403
    # Its source is still readable, as text that a browser will not run.
    source = client.get("/api/jobs/job-a/trials/trial-1/files/agent/page.html")
    assert source.status_code == 200
    assert source.headers["content-type"].startswith("text/plain")


def test_config_reports_upload_launch_and_analysis_as_off(harbor_client):
    client, jobs, _ = harbor_client
    config = client.get("/api/config").json()
    assert config["mode"] == "jobs" and config["folder"] == str(jobs)
    capabilities = config["capabilities"]
    assert capabilities["upload"] is False
    assert capabilities["launch"] is False
    assert capabilities["analysis"] is False
    assert capabilities["pages"] is False
    assert capabilities["workspace"] is True


def test_sign_in_status_is_answered_locally_as_signed_out(harbor_client):
    client, _, _ = harbor_client
    response = client.get("/api/auth/status")
    assert response.status_code == 200
    assert response.json() == {"authenticated": False, "username": None}


def test_content_policy_is_added(client):
    _authed(client)
    policy = client.get("/").headers["content-security-policy"]
    assert "default-src 'self'" in policy
    assert "connect-src 'self'" in policy
    assert "img-src 'self' data: blob:" in policy
    assert "http:" not in policy and "https:" not in policy and "*" not in policy


def test_inline_scripts_of_the_app_are_allowed_by_hash(tmp_path: Path):
    index = tmp_path / "index.html"
    index.write_text('<html><script>window.a=1;</script><script src="/assets/x.js"></script></html>')
    hashes = inline_script_hashes(index)
    assert len(hashes) == 1 and hashes[0].startswith("'sha256-")
    assert hashes[0] in content_policy(hashes)


# --- Path confinement, against Harbor's real server -------------------------


def _make_jobs(root: Path) -> Path:
    jobs = root / "jobs"
    trial = jobs / "job-a" / "trial-1"
    (trial / "agent").mkdir(parents=True)
    (jobs / "job-a" / "config.json").write_text(json.dumps({"job_name": "job-a"}))
    (trial / "config.json").write_text("{}")
    (trial / "agent" / "note.txt").write_text("inside the trial")
    return jobs


@pytest.fixture
def harbor_client(tmp_path: Path):
    jobs = _make_jobs(tmp_path)
    secret = tmp_path / "secret.txt"
    secret.write_text("OUTSIDE-THE-JOBS-FOLDER")
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<html><body>app</body></html>")
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=static)
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    client.cookies.set(cookie_name(PORT), TOKEN)
    return client, jobs, secret


def _leaked(response) -> bool:
    return "OUTSIDE-THE-JOBS-FOLDER" in response.text


def test_real_server_serves_a_file_inside_the_trial(harbor_client):
    client, _, _ = harbor_client
    response = client.get("/api/jobs/job-a/trials/trial-1/files/agent/note.txt")
    assert response.status_code == 200
    assert "inside the trial" in response.text


def test_path_that_escapes_the_folder_is_refused(harbor_client):
    client, _, _ = harbor_client
    attempts = [
        "/api/jobs/job-a/trials/trial-1/files/../../../secret.txt",
        "/api/jobs/job-a/trials/trial-1/files/..%2F..%2F..%2Fsecret.txt",
        "/api/jobs/job-a/trials/..%2F..%2Fsecret.txt/files/x",
        "/api/jobs/..%2F/trials/secret.txt/files/x",
    ]
    for url in attempts:
        response = client.get(url)
        assert response.status_code != 200 or not _leaked(response), url
        assert not _leaked(response), url


def test_symlink_pointing_outside_is_refused(harbor_client):
    client, jobs, secret = harbor_client
    (jobs / "job-a" / "trial-1" / "agent" / "link.txt").symlink_to(secret)
    response = client.get("/api/jobs/job-a/trials/trial-1/files/agent/link.txt")
    assert not _leaked(response)
    assert response.status_code in (400, 403, 404)


def test_real_server_refuses_requests_without_token(tmp_path: Path):
    jobs = _make_jobs(tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<html></html>")
    app = build_app(jobs, port=PORT, token=TOKEN, static_dir=static)
    client = TestClient(app, base_url=BASE, follow_redirects=False)
    assert client.get("/api/jobs").status_code == 403


# --- Folder scope and staying offline ---------------------------------------


def test_naming_one_trial_exposes_nothing_beside_it(tmp_path: Path):
    """The case that used to serve the home folder: a trial downloaded next to private files."""
    from trajectory_review.cli import resolve_jobs_dir

    home = tmp_path / "home"
    trial = home / "Downloads" / "trial-x"
    (trial / "agent").mkdir(parents=True)
    (trial / "result.json").write_text("{}")
    (trial / "agent" / "note.txt").write_text("inside the trial")
    (home / "Documents" / "taxes").mkdir(parents=True)
    (home / "Documents" / "taxes" / "secret.txt").write_text("OUTSIDE-THE-JOBS-FOLDER")
    (home / ".ssh" / "keys").mkdir(parents=True)
    (home / ".ssh" / "keys" / "id").write_text("OUTSIDE-THE-JOBS-FOLDER")

    jobs_dir, page = resolve_jobs_dir(trial)
    client = _client_for(jobs_dir, tmp_path)

    assert page == "/jobs/Downloads/trials/trial-x"
    assert "inside the trial" in client.get("/api/jobs/Downloads/trials/trial-x/files/agent/note.txt").text
    listed = client.get("/api/jobs").text
    assert "Documents" not in listed and ".ssh" not in listed
    for url in (
        "/api/jobs/Documents/trials/taxes/files/secret.txt",
        "/api/jobs/.ssh/trials/keys/files/id",
        "/api/jobs/Downloads/trials/trial-x/files/../../../Documents/taxes/secret.txt",
    ):
        assert not _leaked(client.get(url)), url


_OFFLINE_SCRIPT = r"""
import os, socket, sys, threading, time
from pathlib import Path

hits = []
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen()
def accept():
    while True:
        try:
            connection, _ = listener.accept()
        except OSError:
            return
        hits.append(1)
        connection.close()
threading.Thread(target=accept, daemon=True).start()
os.environ["LITELLM_MODEL_COST_MAP_URL"] = f"http://127.0.0.1:{listener.getsockname()[1]}/prices.json"
os.environ.pop("LITELLM_LOCAL_MODEL_COST_MAP", None)

mode, root = sys.argv[1], Path(sys.argv[2])
if mode == "control":
    import litellm  # without the launcher's setting: this is what goes out
else:
    from starlette.testclient import TestClient
    from trajectory_review.cli import build_app
    from trajectory_review.safety import cookie_name
    client = TestClient(build_app(root / "jobs", port=8090, token="t", static_dir=root / "static"), base_url="http://127.0.0.1:8090")
    client.cookies.set(cookie_name(8090), "t")
    print("STATUS", client.get("/api/pricing", params={"model": "gpt-4"}).status_code)
time.sleep(1.5)
print("HITS", len(hits))
"""


def _run_offline_script(mode: str, root: Path) -> str:
    import subprocess
    import sys

    done = subprocess.run(
        [sys.executable, "-c", _OFFLINE_SCRIPT, mode, str(root)],
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    return done.stdout


def test_pricing_lookup_does_not_contact_the_network(tmp_path: Path):
    """Harbor's pricing route imports litellm, which fetches a price table unless told not to."""
    _make_jobs(tmp_path)
    (tmp_path / "static").mkdir()
    (tmp_path / "static" / "index.html").write_text("<html></html>")

    # The control shows the listener does catch the fetch when nothing prevents it.
    assert "HITS 0" not in _run_offline_script("control", tmp_path)

    output = _run_offline_script("launcher", tmp_path)
    assert "STATUS 200" in output
    assert "HITS 0" in output


def test_no_other_origin_is_let_in_even_when_harbor_is_told_to(tmp_path, monkeypatch):
    """Harbor adds credentialed cross-origin access when this variable is set."""
    from starlette.testclient import TestClient

    from trajectory_review.cli import build_app
    from trajectory_review.safety import cookie_name

    monkeypatch.setenv("HARBOR_VIEWER_DEV_ORIGINS", "http://localhost:5173,https://evil.example")
    jobs = tmp_path / "jobs"
    (jobs / "job-a").mkdir(parents=True)
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<!doctype html><title>t</title>")
    port, token = 8123, "t" * 32
    app = build_app(jobs, port=port, token=token, static_dir=static, notes_dir=None)
    client = TestClient(app, base_url=f"http://127.0.0.1:{port}", follow_redirects=False)
    client.cookies.set(cookie_name(port), token)
    for origin in ("http://localhost:5173", "https://evil.example"):
        response = client.get("/api/jobs", headers={"Origin": origin})
        assert "access-control-allow-origin" not in {k.lower() for k in response.headers}
        preflight = client.options("/api/jobs", headers={"Origin": origin, "Access-Control-Request-Method": "GET"})
        assert "access-control-allow-origin" not in {k.lower() for k in preflight.headers}

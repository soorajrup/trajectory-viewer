"""Shared pieces for the share-server tests: a stand-in web app, archives, and a server."""

from __future__ import annotations

import io
import json
import tarfile
from pathlib import Path

import pytest
from starlette.testclient import TestClient

# The shape of the real built page: a head, inline scripts (one holding React
# Router's context), a module script and a stylesheet loaded by address.
INDEX_HTML = (
    '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/>'
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml"/>'
    '<link rel="stylesheet" href="/assets/root.css"/></head><body>'
    '<script>console.log("loading");</script>'
    '<script>window.__reactRouterContext = {"basename":"/","future":{},"ssr":false,"isSpaMode":true};</script>'
    '<script type="module" async="">import "/assets/app.js";</script>'
    "</body></html>"
)

BASE = "http://share.test"


def make_static(folder: Path) -> Path:
    (folder / "assets").mkdir(parents=True)
    (folder / "fonts").mkdir()
    (folder / "index.html").write_text(INDEX_HTML, encoding="utf-8")
    (folder / "assets" / "app.js").write_text("console.log('app');")
    (folder / "assets" / "root.css").write_text("body{}")
    (folder / "fonts" / "a.woff2").write_bytes(b"\x00font")
    (folder / "favicon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
    return folder


def trial_entries(job: str = "job-a", trial: str = "trial-1", reward: float | None = 1.0, extra: dict | None = None) -> dict[str, bytes]:
    """The files of one trial, as archive path → content."""
    result = {"trial_name": trial}
    if reward is not None:
        result["verifier_result"] = {"rewards": {"reward": reward}}
    entries = {
        f"{job}/{trial}/result.json": json.dumps(result).encode(),
        f"{job}/{trial}/config.json": b"{}",
        f"{job}/{trial}/agent/note.txt": b"inside the trial",
    }
    for name, content in (extra or {}).items():
        entries[f"{job}/{trial}/{name}"] = content
    return entries


def archive(entries: dict[str, bytes] | None = None, members: list[tuple[tarfile.TarInfo, bytes | None]] | None = None) -> bytes:
    """A gzip tar. ``entries`` are ordinary files; ``members`` are raw entries for hostile cases."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for name, content in (entries or {}).items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
        for info, content in members or []:
            if content is not None:
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
            else:
                tar.addfile(info)
    return buffer.getvalue()


def everything_under(folder: Path) -> set[str]:
    return {str(path.relative_to(folder)) for path in folder.rglob("*")}


class Site:
    """A share server on a temporary data directory, with helpers the tests share."""

    def __init__(self, tmp_path: Path, **options) -> None:
        from trajectory_review.hosted.app import ShareServer, harbor_app
        from trajectory_review.hosted.store import Store

        self.data = tmp_path / "data"
        self.static = make_static(tmp_path / "static") if not (tmp_path / "static").exists() else tmp_path / "static"
        self.store = Store(self.data)
        self.closed: list[str] = []
        self.created: list[str] = []

        def factory(jobs_dir: Path):
            app, close = harbor_app(jobs_dir)
            share_id = jobs_dir.parent.name
            self.created.append(share_id)

            async def recorded_close() -> None:
                self.closed.append(share_id)
                await close()

            return app, recorded_close

        self.app = ShareServer(self.store, static_dir=self.static, app_factory=factory, **options)

    def client(self, key: str | None = None) -> TestClient:
        client = TestClient(self.app, base_url=BASE, follow_redirects=False)
        if key is not None:
            client.headers["Authorization"] = f"Bearer {key}"
        return client

    def user(self, handle: str) -> str:
        return self.store.add_user(handle)[1]

    def browser(self, key: str) -> TestClient:
        """A client signed in through the form, holding only the session cookie."""
        client = self.client()
        response = client.post("/signin", data={"key": key}, headers={"Origin": BASE})
        assert response.status_code == 303, response.text
        return client

    def upload(self, key: str, body: bytes | None = None, **params) -> dict:
        response = self.client(key).post("/api/shares", params=params, content=body if body is not None else archive(trial_entries()))
        assert response.status_code == 201, response.text
        return response.json()

    def leftovers(self) -> set[str]:
        """Everything in the data directory's shares and tmp folders."""
        return everything_under(self.data / "shares") | everything_under(self.data / "tmp")


@pytest.fixture
def site(tmp_path: Path) -> Site:
    return Site(tmp_path)

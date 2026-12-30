"""The share server's web application.

Three things live at one address:

- ``/api/...``   upload and manage shares (API key, or the browser session).
- ``/``, ``/explore``, ``/signin``, ``/signout``   plain server-made pages.
- ``/s/<id>/...``   one share, shown by the product's web app. Requests under
  ``/s/<id>/api/`` are answered by Harbor's viewer server reading that share's
  folder and nothing else; every other address under ``/s/<id>/`` returns the
  web app's page, adjusted to live under that prefix.

Everything under ``/s/<id>/`` passes the same rules as the local tool
(``trajectory_review.safety``): reading only, Harbor's network and
process-starting routes refused, saved pages never run, capabilities reported
as off, and a content policy that admits this server's own files and exactly
the inline scripts of the page that was sent.

Who may open a share is decided before anything else about it is revealed: a
private share answers "not found" to everyone but its owner, exactly as an id
that does not exist.
"""

from __future__ import annotations

import asyncio
import html
import json
import os
import re
import secrets
import shutil
import time
from collections import OrderedDict, deque
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, quote, unquote, urlsplit

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect, Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from .. import safety
from . import pages
from .extract import MB, Limits, UploadRejected, extract, summarize
from .store import SESSION_SECONDS, SHARE_ID_SHAPE, VISIBILITIES, Share, Store, User, clean_title, new_share_id

SESSION_COOKIE = "trv_session"
CSRF_HEADER = "x-requested-with"
CSRF_VALUE = "trajectory-review"
SITE_DIR = Path(__file__).parent / "site"
EXPLORE_PAGE_SIZE = 20

# The server's own pages load one stylesheet and one script from this address
# and nothing else; no inline script or style is allowed on them at all.
SITE_POLICY = "; ".join(
    [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self'",
        "font-src 'self'",
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
    ]
)

_TEMPLATED_ID = re.compile(r"^[A-Za-z0-9_-]+$")
_FIRST_SCRIPT = re.compile(r"<script", re.IGNORECASE)
_HEAD_OPEN = re.compile(r"<head[^>]*>", re.IGNORECASE)
_STREAM_ROUTE = re.compile(r"^/api/jobs/[^/]+/trials/[^/]+/stream/?$")
_HOST_SHAPE = re.compile(r"^[A-Za-z0-9.\-]+(?::[0-9]{1,5})?$|^\[[0-9A-Fa-f:]+\](?::[0-9]{1,5})?$")
# Kinds of file a browser would open as a document of this address. Shared
# files of these kinds get "sandbox" added to their policy: opened directly,
# they run in an origin of their own with no access to this server's cookies.
# JSON answers up to this size are held in memory to take this server's own
# paths out of them (Harbor builds them in memory in the first place).
_REWRITE_LIMIT = 64 * 1024 * 1024
_DOCUMENT_TYPES = (b"image/svg+xml", b"text/html", b"application/xhtml+xml", b"text/xml", b"application/xml")


class ApiError(Exception):
    def __init__(self, status: int, message: str, headers: dict[str, str] | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.headers = headers or {}


class Attempts:
    """Failed key attempts per address, kept in memory: ``limit`` within ``window`` seconds."""

    def __init__(self, limit: int = 10, window: float = 900.0, clock: Callable[[], float] = time.monotonic) -> None:
        self.limit = limit
        self.window = window
        self._clock = clock
        self._failures: dict[str, deque[float]] = {}

    def _recent(self, address: str) -> deque[float]:
        failures = self._failures.get(address)
        if failures is None:
            return deque()
        cutoff = self._clock() - self.window
        while failures and failures[0] <= cutoff:
            failures.popleft()
        if not failures:
            self._failures.pop(address, None)
        return failures

    def blocked(self, address: str) -> bool:
        return len(self._recent(address)) >= self.limit

    def fail(self, address: str) -> None:
        if len(self._failures) > 50_000:
            # Bounded memory: forget everything that has expired, then, if a
            # flood of addresses is still held, start over.
            for known in list(self._failures):
                self._recent(known)
            if len(self._failures) > 50_000:
                self._failures.clear()
        self._failures.setdefault(address, deque()).append(self._clock())


def harbor_app(jobs_dir: Path) -> tuple[Any, Callable[[], Any]]:
    """Harbor's viewer server for one share's jobs folder, and how to close it."""
    # Same as the local tool: Harbor's pricing route must use the price table
    # bundled with the package, not download one.
    os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
    # Same as the local tool: no other origin may be let in to read a share.
    os.environ.pop("HARBOR_VIEWER_DEV_ORIGINS", None)
    from harbor.viewer import create_app
    from harbor.viewer.sources import FolderSource

    # The source create_app would make by default, made here so that it can be
    # closed (it holds a temporary index and a worker thread) when the share
    # leaves the cache.
    source = FolderSource(jobs_dir)
    return create_app(jobs_dir, mode="jobs", static_dir=None, source=source), source.close


class _Mounted:
    __slots__ = ("app", "close", "in_flight", "retired")

    def __init__(self, app: Any, close: Callable[[], Any]) -> None:
        self.app = app
        self.close = close
        self.in_flight = 0
        self.retired = False


class ShareApps:
    """A small cache of Harbor servers, one per recently opened share.

    The least recently used is closed when the cache is full, and a deleted
    share's server is dropped at once. One that is still answering a request
    is closed when that request ends.
    """

    def __init__(self, size: int = 16, factory: Callable[[Path], tuple[Any, Callable[[], Any]]] = harbor_app) -> None:
        self.size = max(1, size)
        self._factory = factory
        self._entries: OrderedDict[str, _Mounted] = OrderedDict()

    def __contains__(self, share_id: str) -> bool:
        return share_id in self._entries

    def __len__(self) -> int:
        return len(self._entries)

    @staticmethod
    async def _close(entry: _Mounted) -> None:
        try:
            await entry.close()
        except Exception:
            pass

    async def acquire(self, share_id: str, jobs_dir: Path) -> _Mounted:
        entry = self._entries.get(share_id)
        if entry is None:
            app, close = self._factory(jobs_dir)
            entry = _Mounted(app, close)
            self._entries[share_id] = entry
        self._entries.move_to_end(share_id)
        entry.in_flight += 1
        idle: list[_Mounted] = []
        while len(self._entries) > self.size:
            oldest_id = next(iter(self._entries))
            oldest = self._entries.pop(oldest_id)
            oldest.retired = True
            if oldest.in_flight == 0:
                idle.append(oldest)
        try:
            for old in idle:
                await self._close(old)
        except BaseException:
            # Cancelled while closing others: the caller never got the entry,
            # so it must not stay counted as in use.
            entry.in_flight -= 1
            raise
        return entry

    async def release(self, entry: _Mounted) -> None:
        entry.in_flight -= 1
        if entry.retired and entry.in_flight <= 0:
            await self._close(entry)

    async def drop(self, share_id: str) -> None:
        entry = self._entries.pop(share_id, None)
        if entry is not None:
            entry.retired = True
            if entry.in_flight <= 0:
                await self._close(entry)

    async def close_all(self) -> None:
        for share_id in list(self._entries):
            await self.drop(share_id)


def render_index(template: str, share: Share) -> str:
    """The web app's page for one share.

    1. React Router's context in the page says ``"basename":"/"``; it becomes
       ``"basename":"/s/<id>/"`` so the app's own addresses live under the share.
    2. Before the first script, a script sets ``window.__REVIEW_API_BASE__`` to
       ``"/s/<id>"``, which the web app puts in front of every API request.
    3. For unlisted and public shares, Open Graph tags give a link a title and
       one line of description when it is pasted somewhere.

    The id is the only value placed inside a script, and only after it is
    checked to be letters, digits, '-' and '_'. The title and description are
    HTML-escaped and go in attributes, never in a script.
    """
    if not _TEMPLATED_ID.match(share.id):
        raise ValueError("share id is not safe to place in a page")
    prefix = f"/s/{share.id}"
    page = template.replace('"basename":"/"', f'"basename":"{prefix}/"', 1)

    boot = f'<script>window.__REVIEW_API_BASE__="{prefix}";</script>'
    first = _FIRST_SCRIPT.search(page)
    if first is not None:
        at = first.start()
    else:
        lowered = page.lower()
        at = lowered.find("</head>")
        if at < 0:
            at = lowered.find("</body>")
        if at < 0:
            at = len(page)
    page = page[:at] + boot + page[at:]

    if share.visibility in ("unlisted", "public"):
        head = _HEAD_OPEN.search(page)
        if head is not None:
            tags = (
                f'<meta property="og:title" content="{html.escape(share.title, quote=True)}"/>'
                f'<meta property="og:description" content="{html.escape(share.summary, quote=True)}"/>'
                '<meta property="og:type" content="website"/>'
            )
            page = page[: head.end()] + tags + page[head.end() :]
    return page


def _header(scope: dict, name: bytes) -> str:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return ""


def _cookie(scope: dict, name: str) -> str:
    jar: SimpleCookie = SimpleCookie()
    try:
        jar.load(_header(scope, b"cookie"))
    except Exception:
        return ""
    return jar[name].value if name in jar else ""


def _bearer(scope: dict) -> str | None:
    value = _header(scope, b"authorization")
    scheme, _, credential = value.partition(" ")
    if scheme.lower() == "bearer" and credential.strip():
        return credential.strip()
    return None


def _address(scope: dict) -> str:
    client = scope.get("client")
    return str(client[0]) if client else "unknown"


class ShareServer:
    """The ASGI application. See the module description."""

    def __init__(
        self,
        store: Store,
        *,
        static_dir: Path,
        public_url: str | None = None,
        limits: Limits | None = None,
        cache_size: int = 16,
        attempts: Attempts | None = None,
        app_factory: Callable[[Path], tuple[Any, Callable[[], Any]]] = harbor_app,
        max_reads: int = 8,
    ) -> None:
        self.store = store
        self.static_dir = Path(static_dir)
        if not (self.static_dir / "index.html").is_file():
            raise FileNotFoundError(
                f"The web app is missing from this build ({self.static_dir}). Rebuild it with scripts/build-preview.sh."
            )
        self.public_url = public_url.rstrip("/") if public_url else None
        self.limits = limits or Limits()
        self.attempts = attempts or Attempts()
        self.apps = ShareApps(cache_size, app_factory)
        self._uploading: set[int] = set()
        self.max_reads = max_reads
        self.read_wait_seconds = 10.0
        self._reading = 0
        self._template: tuple[float, str] | None = None
        self.site = self._build_site()

    # --- ASGI entry --------------------------------------------------------

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        kind = scope["type"]
        if kind == "lifespan":
            await self._lifespan(receive, send)
            return
        if kind != "http":
            if kind == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return
        path = scope["path"]
        if path == "/s" or path.startswith("/s/"):
            await self._share_request(scope, receive, send)
            return

        app_file = path.startswith(("/assets/", "/fonts/"))
        https = self._https(scope)

        async def send_with_headers(message: dict) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                names = {k.lower() for k, _ in headers}
                if b"content-security-policy" not in names:
                    # The web app's own files get the policy the local tool
                    # gives them (a worker script is governed by the policy it
                    # arrives with); this server's pages get the stricter one.
                    policy = safety.content_policy([]) if app_file else SITE_POLICY
                    headers.append((b"content-security-policy", policy.encode("latin-1")))
                if b"x-content-type-options" not in names:
                    headers.append((b"x-content-type-options", b"nosniff"))
                if app_file and message.get("status") == 200:
                    # The web app is a hundred small files. Each one under
                    # /assets/ has a hash of its content in its name, so it can
                    # be kept for good: a browser, or a cache in front of this
                    # server, then asks for it once. The font's name has no
                    # hash, so it is kept for a day.
                    keep = b"public, max-age=31536000, immutable" if path.startswith("/assets/") else b"public, max-age=86400"
                    headers = [(k, v) for k, v in headers if k.lower() != b"cache-control"]
                    headers.append((b"cache-control", keep))
                if b"referrer-policy" not in names:
                    # "same-origin", not "no-referrer": with no-referrer a browser
                    # sends "Origin: null" on this server's own forms, and the
                    # sign-in form's origin check could not tell them apart.
                    headers.append((b"referrer-policy", b"same-origin"))
                if b"x-frame-options" not in names and not app_file:
                    headers.append((b"x-frame-options", b"DENY"))
                if https:
                    headers.append((b"strict-transport-security", b"max-age=31536000"))
                message = {**message, "headers": headers}
            await send(message)

        await self.site(scope, receive, send_with_headers)

    async def _lifespan(self, receive: Any, send: Any) -> None:
        while True:
            message = await receive()
            if message["type"] == "lifespan.startup":
                await send({"type": "lifespan.startup.complete"})
            elif message["type"] == "lifespan.shutdown":
                await self.apps.close_all()
                await send({"type": "lifespan.shutdown.complete"})
                return

    # --- who is asking -----------------------------------------------------

    def _key_user(self, scope: dict, key: str) -> User | None:
        """The user an API key belongs to. Failures count against the caller's address.

        A valid key is never turned away: the limit slows down guessing, and
        must not become a way for one caller (or everyone behind one proxy
        address) to lock the invited users out.
        """
        user = self.store.user_for_key(key)
        if user is not None:
            return user
        address = _address(scope)
        if self.attempts.blocked(address):
            raise ApiError(429, "Too many failed attempts from this address. Try again later.", {"Retry-After": "900"})
        self.attempts.fail(address)
        return None

    def _cookie_name(self, scope: dict) -> str:
        """The session cookie's name. Over HTTPS it carries the ``__Host-`` prefix.

        A browser accepts a ``__Host-`` cookie only from this exact host over
        HTTPS, so a page on a sibling subdomain cannot plant a session here.
        """
        return "__Host-" + SESSION_COOKIE if self._https(scope) else SESSION_COOKIE

    def _session_token(self, scope: dict) -> str:
        return _cookie(scope, self._cookie_name(scope))

    def _session_user(self, scope: dict) -> User | None:
        token = self._session_token(scope)
        return self.store.user_for_session(token) if token else None

    def _viewer(self, scope: dict) -> User | None:
        """Who is looking at a share: the session's user, or an API key's. Nobody is fine too."""
        user = self._session_user(scope)
        if user is not None:
            return user
        key = _bearer(scope)
        # Looked up without counting a failure: whether a wrong key is counted
        # must not depend on whether the share exists.
        return self.store.user_for_key(key) if key is not None else None

    def _same_origin(self, scope: dict) -> bool | None:
        """Whether the browser says the request came from this server's own pages. None: it does not say."""
        origin = _header(scope, b"origin")
        if not origin:
            site = _header(scope, b"sec-fetch-site")
            return None if not site else site == "same-origin"
        if self.public_url:
            # The operator said what this server's address is: that origin, scheme
            # included, and no other (not the same host over plain http).
            return origin == _origin_of(self.public_url)
        parts = urlsplit(origin)
        host = _header(scope, b"host").lower()
        return bool(host) and parts.scheme in ("http", "https") and parts.netloc.lower() == host

    def _api_user(self, request: Request, *, write: bool = False) -> User:
        """The caller of an API route, or a refusal.

        An API key in the Authorization header is enough by itself: another
        site cannot make a browser send it. The session cookie is sent by the
        browser on its own, so a state-changing request that relies on it must
        also prove it came from this server's pages: the custom header (a
        cross-site form cannot set one) and a matching Origin.
        """
        key = _bearer(request.scope)
        if key is not None:
            user = self._key_user(request.scope, key)
            if user is None:
                raise ApiError(401, "That API key was not accepted.", {"WWW-Authenticate": "Bearer"})
            return user
        user = self._session_user(request.scope)
        if user is None:
            raise ApiError(401, "Sign in, or send an API key as 'Authorization: Bearer <key>'.", {"WWW-Authenticate": "Bearer"})
        if write:
            if request.headers.get(CSRF_HEADER) != CSRF_VALUE or self._same_origin(request.scope) is not True:
                raise ApiError(403, "Refused: this request did not come from this server's own pages.")
        return user

    # --- addresses ---------------------------------------------------------

    def _https(self, scope: dict) -> bool:
        if self.public_url:
            return self.public_url.startswith("https://")
        # The scheme the server itself saw. Behind a proxy that is the proxy's
        # X-Forwarded-Proto, and only when the proxy is one the operator named
        # (--forwarded-allow-ips); the header is not read here from just anyone.
        return scope.get("scheme") == "https"

    def base_url(self, scope: dict) -> str:
        """The address links are made with: --public-url when given, else what the request named."""
        if self.public_url:
            return self.public_url
        host = _header(scope, b"host")
        if not _HOST_SHAPE.match(host):
            server = scope.get("server") or ("127.0.0.1", 8080)
            host = f"{server[0]}:{server[1]}"
        return f"{'https' if self._https(scope) else 'http'}://{host}"

    def _share_json(self, share: Share, scope: dict) -> dict:
        return {
            "id": share.id,
            "url": f"{self.base_url(scope)}/s/{share.id}/",
            "visibility": share.visibility,
            "title": share.title,
            "job": share.job,
            "trials": share.trials,
            "summary": share.summary,
            "size_bytes": share.size_bytes,
            "file_count": share.file_count,
            "created_at": share.created_at,
        }

    # --- the site: pages and API ------------------------------------------

    def _build_site(self) -> Starlette:
        def api(handler: Callable[[Request], Any]) -> Callable[[Request], Any]:
            async def wrapped(request: Request) -> Response:
                try:
                    return await handler(request)
                except ApiError as problem:
                    return JSONResponse(
                        {"error": problem.message},
                        status_code=problem.status,
                        headers={"Cache-Control": "no-store", **problem.headers},
                    )

            return wrapped

        routes: list[Any] = [
            Route("/", self._home, methods=["GET"]),
            Route("/explore", self._explore, methods=["GET"]),
            Route("/signin", self._signin_page, methods=["GET"]),
            Route("/signin", self._signin, methods=["POST"]),
            Route("/signout", self._signout, methods=["POST"]),
            Route("/site.css", self._site_file("site.css", "text/css; charset=utf-8"), methods=["GET"]),
            Route("/site.js", self._site_file("site.js", "text/javascript; charset=utf-8"), methods=["GET"]),
            Route("/favicon.svg", self._favicon, methods=["GET"]),
            Route("/healthz", self._health, methods=["GET"]),
            Route("/api/me", api(self._api_me), methods=["GET"]),
            Route("/api/shares", api(self._api_list), methods=["GET"]),
            Route("/api/shares", api(self._api_upload), methods=["POST"]),
            Route("/api/shares/{share_id}", api(self._api_get), methods=["GET"]),
            Route("/api/shares/{share_id}", api(self._api_patch), methods=["PATCH"]),
            Route("/api/shares/{share_id}", api(self._api_delete), methods=["DELETE"]),
        ]
        # The web app's own files hold no shared data and are public.
        for name in ("assets", "fonts"):
            folder = self.static_dir / name
            if folder.is_dir():
                routes.append(Mount(f"/{name}", StaticFiles(directory=folder), name=name))

        async def not_found(request: Request, exc: HTTPException) -> Response:
            if request.url.path.startswith("/api/"):
                return JSONResponse({"error": "Not found."}, status_code=404, headers={"Cache-Control": "no-store"})
            page = pages.message("Not found", "There is nothing at this address.", None)
            return HTMLResponse(page, status_code=404, headers={"Cache-Control": "no-store"})

        return Starlette(routes=routes, exception_handlers={404: not_found})

    @staticmethod
    def _page(text: str, status: int = 200) -> HTMLResponse:
        return HTMLResponse(text, status_code=status, headers={"Cache-Control": "no-store"})

    def _site_file(self, name: str, media_type: str) -> Callable[[Request], Any]:
        async def serve(request: Request) -> Response:
            return FileResponse(SITE_DIR / name, media_type=media_type, headers={"Cache-Control": "no-cache"})

        return serve

    async def _favicon(self, request: Request) -> Response:
        icon = self.static_dir / "favicon.svg"
        if not icon.is_file():
            raise HTTPException(404)
        return FileResponse(icon, media_type="image/svg+xml")

    async def _health(self, request: Request) -> Response:
        return JSONResponse({"status": "ok"})

    async def _home(self, request: Request) -> Response:
        user = self._session_user(request.scope)
        if user is None:
            return self._page(pages.signed_out())
        return self._page(
            pages.signed_in(
                user,
                self.store.list_shares(user.id),
                server_url=self.base_url(request.scope),
                used=self.store.usage(user.id),
                quota=self.limits.quota_bytes,
            )
        )

    async def _explore(self, request: Request) -> Response:
        try:
            page = max(1, min(int(request.query_params.get("page", "1")), 100_000))
        except ValueError:
            page = 1
        found = self.store.list_public(EXPLORE_PAGE_SIZE + 1, (page - 1) * EXPLORE_PAGE_SIZE)
        return self._page(
            pages.explore(
                found[:EXPLORE_PAGE_SIZE],
                page=page,
                has_next=len(found) > EXPLORE_PAGE_SIZE,
                user=self._session_user(request.scope),
            )
        )

    async def _signin_page(self, request: Request) -> Response:
        if self._session_user(request.scope) is not None:
            return RedirectResponse("/", status_code=303)
        return self._page(pages.signed_out())

    def _session_cookie(self, scope: dict, value: str, max_age: int) -> str:
        cookie = f"{self._cookie_name(scope)}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax"
        return cookie + ("; Secure" if self._https(scope) else "")

    async def _signin(self, request: Request) -> Response:
        """Exchange an API key, pasted into the form, for a session cookie."""
        if self._same_origin(request.scope) is False:
            return self._page(pages.signed_out("Refused: the sign-in form was sent from another site."), 403)
        body = b""
        try:
            async for chunk in request.stream():
                body += chunk
                if len(body) > 4096:
                    return self._page(pages.signed_out("That key was not accepted."), 400)
        except ClientDisconnect:
            return Response(status_code=400)
        fields = parse_qs(body.decode("utf-8", "replace"), keep_blank_values=True)
        key = (fields.get("key") or [""])[0].strip()

        try:
            user = self._key_user(request.scope, key)
        except ApiError as limited:
            response = self._page(pages.signed_out(limited.message), limited.status)
            response.headers["Retry-After"] = "900"
            return response
        if user is None:
            return self._page(pages.signed_out("That key was not accepted."), 401)

        # The session id is always made here, never taken from the request, so
        # a value planted in the browser beforehand is worthless. Whatever
        # session the browser held is ended.
        self.store.delete_session(self._session_token(request.scope))
        token = self.store.create_session(user.id)
        response = RedirectResponse("/", status_code=303, headers={"Cache-Control": "no-store"})
        response.raw_headers.append((b"set-cookie", self._session_cookie(request.scope, token, SESSION_SECONDS).encode("latin-1")))
        return response

    async def _signout(self, request: Request) -> Response:
        if self._same_origin(request.scope) is False:
            return self._page(pages.message("Refused", "The sign-out request was sent from another site.", None), 403)
        self.store.delete_session(self._session_token(request.scope))
        response = RedirectResponse("/", status_code=303, headers={"Cache-Control": "no-store"})
        response.raw_headers.append((b"set-cookie", self._session_cookie(request.scope, "", 0).encode("latin-1")))
        return response

    # --- API ---------------------------------------------------------------

    @staticmethod
    def _json(data: Any, status: int = 200) -> JSONResponse:
        return JSONResponse(data, status_code=status, headers={"Cache-Control": "no-store"})

    async def _api_me(self, request: Request) -> Response:
        user = self._api_user(request)
        return self._json(
            {
                "handle": user.handle,
                "used_bytes": self.store.usage(user.id),
                "quota_bytes": self.limits.quota_bytes,
                "limits": {
                    "max_upload_bytes": self.limits.max_upload_bytes,
                    "max_extracted_bytes": self.limits.max_extracted_bytes,
                    "max_files": self.limits.max_files,
                },
            }
        )

    async def _api_list(self, request: Request) -> Response:
        user = self._api_user(request)
        return self._json({"shares": [self._share_json(s, request.scope) for s in self.store.list_shares(user.id)]})

    def _owned(self, request: Request, user: User) -> Share:
        """The caller's own share named in the address. Someone else's is "not found", like one that does not exist."""
        share = self.store.get_share(request.path_params["share_id"])
        if share is None or share.user_id != user.id:
            raise ApiError(404, "Not found.")
        return share

    async def _api_get(self, request: Request) -> Response:
        user = self._api_user(request)
        return self._json(self._share_json(self._owned(request, user), request.scope))

    async def _api_patch(self, request: Request) -> Response:
        user = self._api_user(request, write=True)
        share = self._owned(request, user)
        body = b""
        async for chunk in request.stream():
            body += chunk
            if len(body) > 16 * 1024:
                raise ApiError(413, "The request is too large.")
        try:
            change = json.loads(body or b"{}")
        except ValueError:
            raise ApiError(400, "The request body must be JSON, for example {\"visibility\": \"unlisted\"}.") from None
        if not isinstance(change, dict):
            raise ApiError(400, "The request body must be a JSON object.")
        title = change.get("title")
        visibility = change.get("visibility")
        if title is None and visibility is None:
            raise ApiError(400, "Nothing to change: send title, visibility or both.")
        if title is not None and not isinstance(title, str):
            raise ApiError(400, "title must be text.")
        if visibility is not None and visibility not in VISIBILITIES:
            raise ApiError(400, "visibility must be private, unlisted or public.")
        self.store.update_share(
            share.id,
            title=clean_title(title, share.title) if title is not None else None,
            visibility=visibility,
        )
        updated = self.store.get_share(share.id)
        if updated is None:
            raise ApiError(404, "Not found.")
        return self._json(self._share_json(updated, request.scope))

    async def _api_delete(self, request: Request) -> Response:
        user = self._api_user(request, write=True)
        share = self._owned(request, user)
        # The record goes first, so the link is dead before the files are; then
        # the cached Harbor server for it, so nothing keeps reading the folder.
        await run_in_threadpool(self.store.delete_share, share.id)
        await self.apps.drop(share.id)
        return self._json({"deleted": share.id})

    async def _api_upload(self, request: Request) -> Response:
        user = self._api_user(request, write=True)
        limits = self.limits

        visibility = request.query_params.get("visibility") or request.headers.get("x-share-visibility") or "private"
        if visibility not in VISIBILITIES:
            raise ApiError(400, "visibility must be private, unlisted or public.")
        title = request.query_params.get("title")
        if title is None and "x-share-title" in request.headers:
            title = unquote(request.headers["x-share-title"])

        too_big = ApiError(413, f"The upload is larger than the {limits.max_upload_bytes // MB} MB limit.")
        declared = request.headers.get("content-length")
        if declared is not None:
            try:
                if int(declared) > limits.max_upload_bytes:
                    raise too_big
            except ValueError:
                raise ApiError(400, "Content-Length is not a number.") from None

        remaining = limits.quota_bytes - self.store.usage(user.id)
        if remaining <= 0:
            raise ApiError(413, "Your storage quota is used up. Delete a share to make room.")
        if self.store.count_shares(user.id) >= limits.max_shares:
            raise ApiError(413, f"You have {limits.max_shares} shares, the most one account can hold. Delete one first.")
        if user.id in self._uploading:
            raise ApiError(429, "Another upload of yours is still being received. Wait for it to finish.")

        self._uploading.add(user.id)
        incoming = self.store.tmp_dir / f"upload-{secrets.token_hex(8)}.tar.gz"
        staging = self.store.shares_dir / f".incoming-{secrets.token_hex(8)}"
        try:
            received = 0
            with open(incoming, "xb") as spool:
                async for chunk in request.stream():
                    received += len(chunk)
                    # Counted as it arrives: a body larger than the limit is
                    # cut off here, whatever Content-Length claimed.
                    if received > limits.max_upload_bytes:
                        raise too_big
                    spool.write(chunk)
            if received == 0:
                raise ApiError(400, "The request has no body. Send a gzip tar of <job>/<trial>/...")
            try:
                extracted, summary = await run_in_threadpool(self._unpack, incoming, staging, remaining)
            except UploadRejected as refused:
                raise ApiError(refused.status, str(refused)) from None

            share_id = new_share_id()
            final = self.store.share_dir(share_id)
            os.rename(staging, final)
            try:
                fallback = extracted.trials[0] if len(extracted.trials) == 1 else extracted.job
                share = self.store.add_share(
                    share_id,
                    user,
                    title=clean_title(title, fallback),
                    visibility=visibility,
                    job=extracted.job,
                    trials=extracted.trials,
                    summary=summary,
                    # What is counted against the quota: content plus a fixed
                    # cost per file and folder.
                    size_bytes=extracted.charged_bytes,
                    file_count=extracted.file_count,
                )
            except BaseException:
                shutil.rmtree(final, ignore_errors=True)
                raise
        except ClientDisconnect:
            raise ApiError(400, "The upload was interrupted.") from None
        finally:
            self._uploading.discard(user.id)
            incoming.unlink(missing_ok=True)
            shutil.rmtree(staging, ignore_errors=True)
        return self._json(self._share_json(share, request.scope), 201)

    def _unpack(self, incoming: Path, staging: Path, remaining: int):
        with open(incoming, "rb") as archive:
            extracted = extract(archive, staging / "jobs", self.limits, byte_budget=remaining)
        return extracted, summarize(staging / "jobs" / extracted.job, extracted.trials)

    # --- one share ---------------------------------------------------------

    def _index_template(self) -> str:
        index = self.static_dir / "index.html"
        stamp = index.stat().st_mtime
        if self._template is None or self._template[0] != stamp:
            self._template = (stamp, index.read_text(encoding="utf-8"))
        return self._template[1]

    async def _share_request(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["method"] not in ("GET", "HEAD"):
            await _answer(send, 405, b"Refused: shares are read-only.\n", extra=[(b"allow", b"GET, HEAD")])
            return

        share_id, slash, tail = scope["path"][3:].partition("/")
        share = self.store.get_share(share_id) if SHARE_ID_SHAPE.match(share_id) else None
        if share is None and share_id in self.apps:
            # Deleted (by its owner, or by the operator's command in another
            # process): its Harbor server goes too.
            await self.apps.drop(share_id)
        if share is not None and share.visibility == "private":
            viewer = self._viewer(scope)
            if viewer is None or viewer.id != share.user_id:
                share = None
        if share is None:
            # One answer for "no such share", "deleted" and "not yours", so an
            # id's existence is never confirmed to someone who may not open it.
            await _answer(
                send,
                404,
                b"Not found.\n",
                extra=[(b"x-robots-tag", b"noindex, nofollow"), (b"cache-control", b"private, no-store")],
            )
            return

        head_only = scope["method"] == "HEAD"
        https = self._https(scope)

        def finish(headers: list[tuple[bytes, bytes]], policy: str) -> list[tuple[bytes, bytes]]:
            out = safety.with_safety_headers(headers, policy)
            if https:
                out.append((b"strict-transport-security", b"max-age=31536000"))
            if share.visibility != "public":
                out = [(k, v) for k, v in out if k.lower() not in (b"cache-control", b"x-robots-tag")]
                out.append((b"cache-control", b"private, no-store"))
                out.append((b"x-robots-tag", b"noindex, nofollow"))
            elif not any(k.lower() == b"cache-control" for k, _ in out):
                # A public share can be made private or deleted at any time.
                out.append((b"cache-control", b"no-cache"))
            return out

        async def answer(status: int, body: bytes, content_type: bytes, policy: str | None = None) -> None:
            headers = [(b"content-type", content_type), (b"content-length", str(len(body)).encode("ascii"))]
            await send(
                {
                    "type": "http.response.start",
                    "status": status,
                    "headers": finish(headers, policy or safety.content_policy([])),
                }
            )
            await send({"type": "http.response.body", "body": b"" if head_only else body})

        if not slash:
            # /s/<id> → /s/<id>/, the address the web app's router expects.
            query = scope.get("query_string", b"")
            location = f"/s/{share.id}/".encode("ascii") + (b"?" + query if query else b"")
            await send(
                {
                    "type": "http.response.start",
                    "status": 307,
                    "headers": finish([(b"location", location), (b"content-length", b"0")], safety.content_policy([])),
                }
            )
            await send({"type": "http.response.body", "body": b""})
            return

        rest = "/" + tail
        if rest == "/review-api" or rest.startswith("/review-api/"):
            # A share keeps no notes: the web app then keeps them in the browser.
            # Answered as JSON so the app is told, instead of being handed a page.
            if rest.rstrip("/") == "/review-api/info":
                await answer(200, b'{"notesStore":false,"notesDir":null}', b"application/json")
            else:
                await answer(404, b'{"error":"A share keeps no notes."}', b"application/json")
            return
        if rest != "/api" and not rest.startswith("/api/"):
            page = render_index(self._index_template(), share)
            policy = safety.content_policy(safety.script_hashes(page))
            await answer(200, page.encode("utf-8"), b"text/html; charset=utf-8", policy)
            return

        text = b"text/plain; charset=utf-8"
        if any(part == ".." for part in rest.split("/")) or "\\" in rest or any(ord(c) < 32 or ord(c) == 127 for c in rest):
            await answer(400, b"Refused: not a path inside this share.\n", text)
            return
        if rest == "/api/auth/status":
            # Same as the local tool: answered here as "signed out", never by Harbor.
            await answer(200, safety.SIGNED_OUT, b"application/json")
            return
        if _STREAM_ROUTE.match(rest):
            # Harbor's live-editor connection. A share is a finished recording.
            await answer(200, b'{"state":"disconnected","available":false}', b"application/json")
            return
        if safety.refused_route(rest):
            await answer(
                403, b"Refused: a share is read-only and does not contact the network, start jobs or run trial pages.\n", text
            )
            return

        prefix = f"/s/{share.id}".encode("ascii")
        raw_path = scope.get("raw_path") or b""
        inner = {
            **scope,
            "method": "GET",
            "path": rest,
            "raw_path": raw_path[len(prefix) :] if raw_path.startswith(prefix + b"/") else quote(rest).encode("ascii"),
            "root_path": "",
        }
        # Harbor reads some files whole into memory; a bound on how many such
        # requests run at once is a bound on what a burst can cost. A request
        # past the bound waits its turn for a few seconds (one page load asks
        # for many things at once) and is refused only if none comes free.
        waited = 0.0
        while self._reading >= self.max_reads:
            if waited >= self.read_wait_seconds:
                await answer(503, b"Busy. Try again shortly.\n", text)
                return
            await asyncio.sleep(0.05)
            waited += 0.05
        self._reading += 1
        mounted = None
        try:
            mounted = await self.apps.acquire(share.id, self.store.jobs_dir(share.id))
            if rest == "/api/config":
                status, body = await safety.captured(mounted.app, inner, receive)
                if status == 200:
                    # Harbor reports the folder it reads; here that is a path on
                    # this server, so the share's title is given instead.
                    status, body = safety.read_only_config(body, folder=share.title)
                await answer(status, body, b"application/json")
                return

            # Harbor puts the folder it reads in some answers (a job's "job_uri").
            # Here that is a path on this server, so it is replaced in JSON
            # answers before they leave. Files of the share itself (sent with a
            # download name) are passed through untouched.
            jobs_dir = self.store.jobs_dir(share.id)
            private_paths = [(jobs_dir.as_uri().encode("utf-8"), b"file:///share"), (str(jobs_dir).encode("utf-8"), b"/share")]
            held: dict | None = None
            chunks: list[bytes] = []

            async def send_with_headers(message: dict) -> None:
                nonlocal held
                if message["type"] == "http.response.start":
                    headers = list(message.get("headers", []))
                    names = {k.lower(): v for k, v in headers}
                    kind = names.get(b"content-type", b"").split(b";")[0].strip().lower()
                    policy = safety.content_policy([])
                    if kind in _DOCUMENT_TYPES:
                        policy += "; sandbox"
                    message = {**message, "headers": finish(headers, policy)}
                    # Only answers of a known, bounded size are held; anything
                    # streamed without a length passes straight through.
                    declared = names.get(b"content-length", b"")
                    if (
                        kind == b"application/json"
                        and b"content-disposition" not in names
                        and declared.isdigit()
                        and int(declared) <= _REWRITE_LIMIT
                    ):
                        held = message
                        return
                elif message["type"] == "http.response.body" and held is not None:
                    chunks.append(message.get("body", b""))
                    if message.get("more_body"):
                        return
                    body = b"".join(chunks)
                    for private, public in private_paths:
                        body = body.replace(private, public)
                    start, held = held, None
                    start["headers"] = [
                        (k, str(len(body)).encode("ascii") if k.lower() == b"content-length" else v)
                        for k, v in start["headers"]
                    ]
                    await send(start)
                    message = {"type": "http.response.body", "body": b"" if head_only else body}
                elif head_only and message["type"] == "http.response.body":
                    message = {**message, "body": b""}
                await send(message)

            await mounted.app(inner, receive, send_with_headers)
        finally:
            self._reading -= 1
            if mounted is not None:
                await self.apps.release(mounted)


def _origin_of(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


async def _answer(send: Any, status: int, body: bytes, extra: list[tuple[bytes, bytes]] | None = None) -> None:
    headers = [
        (b"content-type", b"text/plain; charset=utf-8"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"x-content-type-options", b"nosniff"),
        (b"referrer-policy", b"no-referrer"),
        (b"content-security-policy", safety.content_policy([]).encode("latin-1")),
        *(extra or []),
    ]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


def create_server(
    data_dir: Path,
    *,
    static_dir: Path | None = None,
    public_url: str | None = None,
    limits: Limits | None = None,
    cache_size: int = 16,
) -> ShareServer:
    """The share server for a data directory, with leftovers of an interrupted run cleared."""
    from ..cli import STATIC_DIR

    store = Store(data_dir)
    store.clear_leftovers()
    return ShareServer(
        store,
        static_dir=STATIC_DIR if static_dir is None else static_dir,
        public_url=public_url,
        limits=limits,
        cache_size=cache_size,
    )

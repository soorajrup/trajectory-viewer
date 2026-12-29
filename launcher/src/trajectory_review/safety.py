"""Request checks that keep a local review server private to the person who started it.

Harbor's viewer server has no sign-in. Bound to 127.0.0.1 it is out of reach of
other machines, but not of other websites open in the same browser, which can
send requests to a local port. This middleware closes that gap:

- Host check: a request must name 127.0.0.1 or localhost on our own port. This
  stops DNS rebinding, where a remote name is pointed at the local address.
- Token: every request must carry a random value made at launch. The browser
  gets it once, in the link the launcher opens, and keeps it as a cookie that
  is never sent with requests started by another site.
- Read-only: only GET and HEAD are served. Harbor's server can also start jobs,
  upload and delete; a review tool needs none of that.
- Local only: Harbor's server has routes that contact Harbor's platform or a
  model provider (sign-in status, uploads, starting jobs, model-written
  summaries). Those are refused here, so the promise that nothing leaves the
  machine does not depend on the web app never calling them. (The launcher also
  tells the pricing library to use its bundled price table; see cli.py.)
- No running of trial content: the route that serves a trial's saved HTML file
  as a running page is refused.
- Content policy: pages may load scripts, styles, images and data from this
  server only, so trajectory content cannot pull in anything remote.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlencode

TOKEN_PARAM = "t"

# Routes of Harbor's server this tool refuses, matched as whole routes so that a
# job, trial or file that happens to be called "upload" or "run" is not caught.
_REFUSED_ROUTES = re.compile(
    r"^(?:"
    # Sign-in, starting jobs and the remote-source API contact Harbor's platform
    # or start processes.
    r"/api/auth(?:/.*)?"
    r"|/auth/.*"
    r"|/api/run(?:/.*)?"
    r"|/api/source(?:/.*)?"
    # Upload status asks Harbor's platform; summaries ask a model provider.
    r"|/api/jobs/[^/]+/(?:upload|summarize)"
    r"|/api/jobs/[^/]+/trials/[^/]+/summarize"
    # Harbor can run an HTML file a trial saved as a page, scripts included, in
    # a sandboxed frame. This tool never executes trial content, so the route
    # that serves a file as a running page is refused; the file's source is
    # still readable as text.
    r"|/api/jobs/[^/]+/trials/[^/]+/preview/.*"
    r")/?$"
)
_SIGNED_OUT = b'{"authenticated":false,"username":null}'


def refused_route(path: str) -> bool:
    return _REFUSED_ROUTES.match(path) is not None


def _same(offered: str, token: str) -> bool:
    """Constant-time comparison that accepts any text (compare_digest rejects non-ASCII str)."""
    return secrets.compare_digest(offered.encode("utf-8", "replace"), token.encode("utf-8"))
_INLINE_SCRIPT = re.compile(
    r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", re.DOTALL | re.IGNORECASE
)


def new_token() -> str:
    return secrets.token_urlsafe(24)


def cookie_name(port: int) -> str:
    # Cookies are shared across ports of one host, so the name carries the port.
    return f"tr_token_{port}"


def inline_script_hashes(index_html: Path | None) -> list[str]:
    """Hashes of the inline scripts in the app's own index.html.

    The built app starts from a small inline script. Allowing exactly those
    scripts by hash keeps the policy strict without breaking the app.
    """
    if index_html is None or not index_html.is_file():
        return []
    text = index_html.read_text(encoding="utf-8")
    hashes = []
    for body in _INLINE_SCRIPT.findall(text):
        digest = hashlib.sha256(body.encode("utf-8")).digest()
        hashes.append("'sha256-" + base64.b64encode(digest).decode("ascii") + "'")
    return hashes


def content_policy(script_hashes: list[str]) -> str:
    scripts = " ".join(["'self'", "'wasm-unsafe-eval'", *script_hashes])
    return "; ".join(
        [
            "default-src 'self'",
            f"script-src {scripts}",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self'",
            "media-src 'self' blob:",
            "worker-src 'self' blob:",
            "frame-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'self'",
        ]
    )


class SafetyMiddleware:
    """ASGI middleware applying the checks described in this module."""

    def __init__(
        self,
        app: Any,
        *,
        token: str,
        port: int,
        index_html: Path | None = None,
    ) -> None:
        self.app = app
        self.token = token
        self.cookie = cookie_name(port)
        self.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        self._index_html = index_html
        self._index_stamp: float | None = None
        self._policy = content_policy([])

    @property
    def policy(self) -> str:
        """The content policy, rebuilt when the app's index.html is replaced by a new build."""
        index = self._index_html
        stamp = index.stat().st_mtime if index is not None and index.is_file() else None
        if stamp != self._index_stamp:
            self._index_stamp = stamp
            self._policy = content_policy(inline_script_hashes(index))
        return self._policy

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        kind = scope["type"]
        if kind == "lifespan":
            await self.app(scope, receive, send)
            return
        if kind != "http":
            # WebSockets and anything else are not part of a read-only review tool.
            if kind == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return

        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        host = headers.get(b"host", b"").decode("latin-1").strip().lower()
        if host not in self.allowed_hosts:
            await _plain(send, 403, "Refused: this server answers only its own local address.")
            return

        if scope["method"] not in ("GET", "HEAD"):
            await _plain(send, 405, "Refused: this review server is read-only.")
            return

        query = parse_qsl(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True)
        offered = next((v for k, v in query if k == TOKEN_PARAM), None)
        if offered is not None and _same(offered, self.token):
            # First visit from the launcher's link: keep the token as a cookie
            # and drop it from the address bar. The address is rebuilt from the
            # path exactly as it was sent (still percent-encoded), so names with
            # non-Latin letters, "#" or "%" survive, and a leading "//" cannot
            # turn the redirect into one to another site.
            rest = urlencode([(k, v) for k, v in query if k != TOKEN_PARAM])
            raw_path = scope.get("raw_path") or quote(scope["path"]).encode("ascii")
            location = "/" + raw_path.decode("latin-1").lstrip("/") + (f"?{rest}" if rest else "")
            cookie = (
                f"{self.cookie}={self.token}; Path=/; HttpOnly; SameSite=Strict"
            )
            await send(
                {
                    "type": "http.response.start",
                    "status": 303,
                    "headers": [
                        (b"location", location.encode("latin-1")),
                        (b"set-cookie", cookie.encode("latin-1")),
                        (b"cache-control", b"no-store"),
                        (b"referrer-policy", b"no-referrer"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": b""})
            return

        jar = SimpleCookie()
        try:
            jar.load(headers.get(b"cookie", b"").decode("latin-1"))
        except Exception:
            jar = SimpleCookie()
        held = jar[self.cookie].value if self.cookie in jar else ""
        if not _same(held, self.token):
            await _plain(
                send,
                403,
                "Refused: open the link printed in the terminal where the review tool was started.",
            )
            return

        path = scope["path"]
        if path == "/api/auth/status":
            # The web app asks this on load. Answer "signed out" ourselves
            # instead of letting Harbor check the credential with its platform.
            await _body(send, 200, _SIGNED_OUT, b"application/json")
            return
        if refused_route(path):
            await _plain(
                send,
                403,
                "Refused: this review server does not contact the network, start jobs or run trial pages.",
            )
            return

        if path == "/api/config":
            await self._config(scope, receive, send)
            return

        async def send_with_headers(message: dict) -> None:
            if message["type"] == "http.response.start":
                out = list(message.get("headers", []))
                names = {k.lower() for k, _ in out}
                # Harbor sets its own policy on the trial files it serves as
                # downloads (one that loads and runs nothing); keep that one
                # where present.
                if b"content-security-policy" not in names:
                    out.append((b"content-security-policy", self.policy.encode("latin-1")))
                if b"x-content-type-options" not in names:
                    out.append((b"x-content-type-options", b"nosniff"))
                if b"referrer-policy" not in names:
                    out.append((b"referrer-policy", b"no-referrer"))
                message = {**message, "headers": out}
            await send(message)

        await self.app(scope, receive, send_with_headers)


    async def _config(self, scope: dict, receive: Any, send: Any) -> None:
        """Harbor's config, with the capabilities a read-only local tool lacks switched off.

        The web app hides its upload and launch controls when these flags are
        false, so the controls disappear without editing each screen.
        """
        status = 200
        chunks: list[bytes] = []

        async def capture(message: dict) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))

        await self.app(scope, receive, capture)
        body = b"".join(chunks)
        if status == 200:
            try:
                config = json.loads(body)
                capabilities = dict(config.get("capabilities") or {})
                # "pages" off: the web app then shows a saved HTML file as text
                # instead of offering to run it.
                capabilities.update(
                    upload=False, launch=False, analysis=False, controls=False, pages=False
                )
                config["capabilities"] = capabilities
                body = json.dumps(config).encode("utf-8")
            except (ValueError, AttributeError):
                status, body = 502, b'{"detail":"unreadable config"}'
        await _body(send, status, body, b"application/json")


async def _plain(send: Any, status: int, text: str) -> None:
    await _body(send, status, (text + "\n").encode("utf-8"), b"text/plain; charset=utf-8")


async def _body(send: Any, status: int, body: bytes, content_type: bytes) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", content_type),
                (b"content-length", str(len(body)).encode("ascii")),
                (b"cache-control", b"no-store"),
                (b"x-content-type-options", b"nosniff"),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})

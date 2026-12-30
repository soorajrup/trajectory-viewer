"""The operator's command: run the share server and manage who may use it.

    trajectory-review-server serve --data DIR [--host 127.0.0.1] [--port 8080] [--public-url URL]
    trajectory-review-server user add <handle> --data DIR      (prints the API key once)
    trajectory-review-server user list --data DIR
    trajectory-review-server key add <handle> --data DIR       (a further key for an existing user)
    trajectory-review-server key revoke <handle> --data DIR    (all their keys and sessions)
    trajectory-review-server share list --data DIR
    trajectory-review-server share delete <id> --data DIR

``--data`` can also be given as the TRAJECTORY_REVIEW_DATA environment variable.
The user, key and share commands work on the data directory directly and may be
run while the server is running.
"""

from __future__ import annotations

import argparse
import ipaddress
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from .. import __version__
from .extract import MB, Limits
from .pages import day, size
from .store import Store, StoreError

PROG = "trajectory-review-server"


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _parser() -> argparse.ArgumentParser:
    data = argparse.ArgumentParser(add_help=False)
    data.add_argument(
        "--data",
        default=os.environ.get("TRAJECTORY_REVIEW_DATA"),
        metavar="DIR",
        help="the data directory (or set TRAJECTORY_REVIEW_DATA)",
    )

    parser = argparse.ArgumentParser(
        prog=PROG,
        description="Run a share server for the trajectory review tool, and manage its users and shares.",
    )
    parser.add_argument("--version", action="version", version=f"{PROG} {__version__}")
    commands = parser.add_subparsers(dest="command", required=True)

    serve = commands.add_parser("serve", parents=[data], help="run the server")
    serve.add_argument("--host", default="127.0.0.1", help="address to listen on (default: 127.0.0.1, this machine only)")
    serve.add_argument("--port", type=int, default=8080)
    serve.add_argument("--public-url", metavar="URL", help="the address people reach the server at, used in the links it prints")
    serve.add_argument("--max-upload-mb", type=int, default=200, help="largest upload, compressed (default: 200)")
    serve.add_argument("--max-extracted-mb", type=int, default=1024, help="largest upload, unpacked (default: 1024)")
    serve.add_argument("--max-files", type=int, default=20_000, help="most files and folders in one upload (default: 20000)")
    serve.add_argument("--max-file-mb", type=int, default=64, help="largest single file in an upload (default: 64)")
    serve.add_argument("--max-json-mb", type=int, default=32, help="largest single .json file in an upload (default: 32)")
    serve.add_argument("--quota-mb", type=int, default=5120, help="storage per user (default: 5120)")
    serve.add_argument("--max-shares", type=int, default=1000, help="most shares one user can hold (default: 1000)")
    serve.add_argument(
        "--forwarded-allow-ips",
        default="127.0.0.1",
        metavar="ADDRESSES",
        help="proxies whose X-Forwarded-For and X-Forwarded-Proto are believed (default: 127.0.0.1)",
    )
    serve.add_argument("--access-log", action="store_true", help="log every request (the log then holds share links)")

    user = commands.add_parser("user", help="add or list users").add_subparsers(dest="action", required=True)
    user.add_parser("add", parents=[data], help="create a user and print their API key once").add_argument("handle")
    user.add_parser("list", parents=[data], help="list users")

    key = commands.add_parser("key", help="issue or revoke API keys").add_subparsers(dest="action", required=True)
    key.add_parser("add", parents=[data], help="issue a further key to an existing user").add_argument("handle")
    key.add_parser("revoke", parents=[data], help="revoke all of a user's keys and sign them out").add_argument("handle")

    share = commands.add_parser("share", help="list or delete shares").add_subparsers(dest="action", required=True)
    share.add_parser("list", parents=[data], help="list every share")
    share.add_parser("delete", parents=[data], help="delete a share and its files").add_argument("id")
    return parser


def _store(args: argparse.Namespace, *, create: bool) -> Store:
    if not args.data:
        raise StoreError("Name the data directory with --data DIR (or set TRAJECTORY_REVIEW_DATA).")
    folder = Path(args.data).expanduser()
    if not create and not (folder / "meta.sqlite3").is_file():
        raise StoreError(f"{folder} is not a share server's data directory (no meta.sqlite3 in it).")
    return Store(folder)


def _print_key(handle: str, key: str) -> None:
    print(f"API key for {handle} (shown once; it is not stored and cannot be shown again):")
    print()
    print(f"  {key}")
    print()
    print("Send it to them privately. They sign in with it on the website, and in a terminal with:")
    print("  trajectory-review login --server <this server's address>")


def _serve(args: argparse.Namespace) -> int:
    from ..cli import StartError, check_harbor
    from .app import create_server

    public_url = args.public_url
    if public_url:
        parts = urlsplit(public_url)
        if parts.scheme not in ("http", "https") or not parts.netloc or parts.path not in ("", "/") or parts.query:
            raise StoreError("--public-url must look like https://share.example.com (no path).")
    try:
        check_harbor()
    except StartError as problem:
        raise StoreError(str(problem)) from None

    if not args.data:
        raise StoreError("Name the data directory with --data DIR (or set TRAJECTORY_REVIEW_DATA).")
    limits = Limits(
        max_upload_bytes=args.max_upload_mb * MB,
        max_extracted_bytes=args.max_extracted_mb * MB,
        max_files=args.max_files,
        quota_bytes=args.quota_mb * MB,
        max_file_bytes=args.max_file_mb * MB,
        max_json_bytes=args.max_json_mb * MB,
        max_shares=args.max_shares,
    )
    try:
        app = create_server(Path(args.data), public_url=public_url, limits=limits)
    except FileNotFoundError as problem:
        raise StoreError(str(problem)) from None

    shown = public_url or f"http://{args.host}:{args.port}"
    print(f"Share server on {args.host}:{args.port}, data in {app.store.root}", flush=True)
    print(f"  Links are printed as {shown.rstrip('/')}/s/<id>/", flush=True)
    if not _is_loopback(args.host):
        print(
            "  Listening beyond this machine. This server speaks plain HTTP: put a proxy that\n"
            "  terminates HTTPS in front of it, and do not expose this port directly. API keys and\n"
            "  session cookies are sent with every request.",
            file=sys.stderr,
            flush=True,
        )
        if not (public_url or "").startswith("https://"):
            print(
                "  No https --public-url was given. Give one: without it the server cannot tell an\n"
                "  https page of its own from an http one, and session cookies are only marked Secure\n"
                "  when the proxy's X-Forwarded-Proto is believed (see --forwarded-allow-ips).",
                file=sys.stderr,
                flush=True,
            )
    if '"basename":"/"' not in (app.static_dir / "index.html").read_text(encoding="utf-8"):
        print(
            "  Warning: the web app's page does not hold the router setting this server rewrites;\n"
            "  shares may not open correctly. Rebuild with scripts/build-preview.sh.",
            file=sys.stderr,
            flush=True,
        )

    import uvicorn

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        log_level="info",
        # Off unless asked for: request lines hold share ids, and an unlisted
        # link is only as secret as its id.
        access_log=args.access_log,
        proxy_headers=True,
        forwarded_allow_ips=args.forwarded_allow_ips,
        server_header=False,
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "serve":
            return _serve(args)

        store = _store(args, create=(args.command, args.action) == ("user", "add"))
        if args.command == "user" and args.action == "add":
            _, key = store.add_user(args.handle)
            _print_key(args.handle, key)
        elif args.command == "user":
            users = store.list_users()
            if not users:
                print("No users yet. Add one with: trajectory-review-server user add <handle> --data DIR")
            for user in users:
                print(
                    f"{user['handle']:<24} created {day(user['created_at'])}  "
                    f"keys {user['active_keys']}  shares {user['shares']}  {size(user['bytes'])}"
                )
        elif args.command == "key" and args.action == "add":
            _print_key(args.handle, store.add_key(args.handle))
        elif args.command == "key":
            count = store.revoke_keys(args.handle)
            print(f"Revoked {count} key{'s' if count != 1 else ''} of {args.handle} and signed them out everywhere.")
            print("Their shares are still there. Issue a new key with: trajectory-review-server key add <handle>")
        elif args.command == "share" and args.action == "list":
            shares = store.list_shares()
            if not shares:
                print("No shares.")
            for share in shares:
                print(
                    f"{share.id}  {share.visibility:<8}  {day(share.created_at)}  {size(share.size_bytes):>9}  "
                    f"{share.owner}  {share.title}"
                )
        else:
            if not store.delete_share(args.id):
                raise StoreError(f"No share with id {args.id!r}.")
            print(f"Deleted {args.id}. Its link no longer works and its files are removed.")
    except StoreError as problem:
        print(f"{PROG}: {problem}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

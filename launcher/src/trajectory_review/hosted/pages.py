"""The share server's own pages, as plain strings.

No template engine and no inline script or style: every value that came from a
person (titles, handles, job and trial names) goes through ``e()`` before it
is put in a page, and the pages load one stylesheet and one script by address.
"""

from __future__ import annotations

import html
import time

from .store import VISIBILITIES, Share, User

PRODUCT = "Trajectory review"

VISIBILITY_WORDS = {
    "private": "only you, when signed in",
    "unlisted": "anyone who has the link",
    "public": "anyone, and listed on Explore",
}


def e(value: object) -> str:
    """Escape text for HTML, in content and in quoted attributes alike."""
    return html.escape(str(value), quote=True)


def size(count: int) -> str:
    if count < 1024:
        return f"{count} B"
    if count < 1024**2:
        return f"{count / 1024:.0f} KB"
    if count < 1024**3:
        return f"{count / 1024**2:.1f} MB"
    return f"{count / 1024**3:.2f} GB"


def day(timestamp: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(timestamp))


def layout(title: str, body: str, user: User | None) -> str:
    if user is not None:
        account = (
            f'<span class="muted">{e(user.handle)}</span>'
            '<form method="post" action="/signout"><button class="quiet" type="submit">Sign out</button></form>'
        )
    else:
        account = '<a href="/signin">Sign in</a>'
    return (
        "<!DOCTYPE html>"
        '<html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{e(title)}</title>"
        '<link rel="icon" href="/favicon.svg" type="image/svg+xml">'
        '<link rel="stylesheet" href="/site.css">'
        "</head><body>"
        '<header class="bar">'
        f'<a class="name" href="/">{e(PRODUCT)}</a><span class="preview">Preview</span>'
        f'<nav><a href="/explore">Explore</a>{account}</nav>'
        "</header>"
        f"<main>{body}</main>"
        '<script src="/site.js" defer></script>'
        "</body></html>"
    )


def _signin_form(error: str | None) -> str:
    problem = f'<p class="error" role="alert">{e(error)}</p>' if error else ""
    return (
        '<section class="card"><h2>Sign in</h2>'
        f"{problem}"
        '<form method="post" action="/signin">'
        '<div class="field"><label for="key">API key</label>'
        '<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required></div>'
        '<button type="submit">Sign in</button>'
        "</form>"
        '<p class="muted">Paste the key you were given. It starts with <code>trv_</code>. '
        "This browser stays signed in for 30 days or until you sign out.</p>"
        "</section>"
    )


def signed_out(error: str | None = None) -> str:
    body = (
        "<h1>Share an agent trial as a link</h1>"
        '<p class="lead">This server holds Harbor agent trials that people chose to share from the '
        "review tool. A shared trial opens in the same viewer as on your own machine: where it failed, "
        "what the agent changed, and how two trials of one task split. Shares are read-only.</p>"
        '<div class="columns">'
        f"{_signin_form(error)}"
        '<section class="card"><h2>Getting access</h2>'
        "<p>Access is by invitation while this is a preview. There is no sign-up form: the person "
        "who runs this server creates each account and hands over an API key.</p>"
        '<p class="muted">You do not need an account to open a link someone sent you, or to browse '
        '<a href="/explore">public shares</a>.</p>'
        "</section>"
        "</div>"
    )
    return layout(f"{PRODUCT}: shared trials", body, None)


def _share_row(share: Share) -> str:
    options = "".join(
        f'<option value="{e(v)}"{" selected" if v == share.visibility else ""}>{e(v)}</option>' for v in VISIBILITIES
    )
    link = f"/s/{e(share.id)}/"
    return (
        "<tr>"
        f'<td class="title"><a href="{link}">{e(share.title)}</a>'
        f'<div class="muted">{e(share.summary)}</div></td>'
        f'<td><select aria-label="Who can open {e(share.title)}" data-share-id="{e(share.id)}" '
        f'data-current="{e(share.visibility)}">{options}</select></td>'
        f'<td class="num">{e(day(share.created_at))}</td>'
        f'<td class="num">{e(size(share.size_bytes))}</td>'
        f'<td><a href="{link}">Open</a></td>'
        f'<td><button class="danger" type="button" data-delete-share="{e(share.id)}" '
        f'data-title="{e(share.title)}">Delete</button><span class="row-status muted" data-status></span></td>'
        "</tr>"
    )


def signed_in(user: User, shares: list[Share], *, server_url: str, used: int, quota: int) -> str:
    if shares:
        table = (
            '<section class="card table-card"><table>'
            "<thead><tr><th>Title</th><th>Who can open it</th><th>Created</th><th>Size</th><th>Link</th><th></th></tr></thead>"
            f"<tbody>{''.join(_share_row(share) for share in shares)}</tbody>"
            "</table></section>"
        )
    else:
        table = '<section class="card"><p class="empty">Nothing shared yet. Share a trial from your terminal with the commands below.</p></section>'
    words = "".join(f"<li><strong>{e(name)}</strong>: {e(meaning)}.</li>" for name, meaning in VISIBILITY_WORDS.items())
    body = (
        "<h1>Your shares</h1>"
        f'<p class="lead">Using {e(size(used))} of {e(size(quota))}.</p>'
        f"{table}"
        '<section class="card"><h2>Share from your terminal</h2>'
        "<p>Sign in once with your API key (it is asked for, not passed on the command line):</p>"
        f"<pre>trajectory-review login --server {e(server_url)}</pre>"
        "<p>Then share one trial folder, or one job folder:</p>"
        "<pre>trajectory-review share ./jobs/my-job/my-trial\n"
        "trajectory-review share ./jobs/my-job --title \"What went wrong\" --visibility unlisted</pre>"
        '<p class="muted">Before anything is sent, the command looks through the files for things that '
        "look like secrets and asks you to confirm. Shares start private.</p>"
        f'<ul class="muted">{words}</ul>'
        "<pre>trajectory-review shares\n"
        "trajectory-review shares set &lt;id&gt; --visibility public\n"
        "trajectory-review shares delete &lt;id&gt;</pre>"
        "</section>"
    )
    return layout(f"Your shares: {PRODUCT}", body, user)


def explore(shares: list[Share], *, page: int, has_next: bool, user: User | None) -> str:
    if shares:
        items = "".join(
            "<li>"
            f'<a class="what" href="/s/{e(share.id)}/">{e(share.title)}</a>'
            f'<div class="muted">{e(share.summary)} · job {e(share.job)} · shared by {e(share.owner)} on {e(day(share.created_at))}</div>'
            "</li>"
            for share in shares
        )
        listing = f'<section class="card table-card"><ul class="list">{items}</ul></section>'
    else:
        listing = '<section class="card"><p class="empty">No public shares on this page.</p></section>'
    links = []
    if page > 1:
        links.append(f'<a href="/explore?page={page - 1}" rel="prev">Newer</a>')
    if has_next:
        links.append(f'<a href="/explore?page={page + 1}" rel="next">Older</a>')
    pager = f'<nav class="pager" aria-label="Pages">{"".join(links)}</nav>' if links else ""
    body = (
        "<h1>Explore</h1>"
        '<p class="lead">Trials their owners made public, newest first.</p>'
        f"{listing}{pager}"
    )
    return layout(f"Explore: {PRODUCT}", body, user)


def message(title: str, text: str, user: User | None) -> str:
    body = f'<h1>{e(title)}</h1><p class="lead">{e(text)}</p><p><a href="/">Back to the start</a></p>'
    return layout(f"{title}: {PRODUCT}", body, user)

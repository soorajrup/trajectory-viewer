# Running a share server (preview)

The share server lets people you invite upload a Harbor trial or job from the
review tool and get a link. It is one process and one data directory. Read
[Before you put this on the internet](#before-you-put-this-on-the-internet)
first: it lists what is not done.

The image in this folder has been written but not built or run. Treat the
first build as a test.

## Build

From the repository root:

```bash
./scripts/build-preview.sh                                   # web app + wheel in launcher/dist/
docker build -f deploy/Dockerfile -t trajectory-review-server .
```

## Run

```bash
docker volume create trajectory-review-data

docker run -d --name trajectory-review-server \
  --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v trajectory-review-data:/data \
  trajectory-review-server \
  serve --data /data --host 0.0.0.0 --port 8080 \
        --public-url https://share.example.com \
        --forwarded-allow-ips 172.17.0.1
```

- `-p 127.0.0.1:8080:8080` publishes the port to this machine only. The
  HTTPS proxy on the same machine is the only thing that should reach it. Do
  not publish it as `-p 8080:8080` on a machine with a public address.
- `--public-url` is the address people use. Always give it. Links are printed
  with it, the session cookie is marked `Secure` (and bound to this exact
  host) when it starts with `https://`, and it is the one origin, scheme
  included, that the browser must name when signing in or when changing or
  deleting a share. Without it the server accepts any origin whose host
  matches the request, over http or https.
- `--forwarded-allow-ips` is the address the proxy's requests come from, as
  the container sees it (with the default Docker network and a proxy on the
  host, the bridge gateway, usually `172.17.0.1`). The server then believes
  that proxy's `X-Forwarded-For`, which the limit on wrong keys needs:
  without it every visitor looks like the proxy and shares one allowance of
  ten wrong keys per fifteen minutes. (A valid key is never refused, so this
  cannot lock anyone out; it only makes the limit coarse.)
- Without Docker: `uvx --from launcher/dist/trajectory_review-0.1.0-py3-none-any.whl
  trajectory-review-server serve --data /srv/trajectory-review --public-url https://share.example.com`.
  It listens on 127.0.0.1 unless `--host` says otherwise.

Other `serve` options, with their defaults: `--max-upload-mb 200` (compressed),
`--max-extracted-mb 1024`, `--max-files 20000`, `--max-file-mb 64` (one
file), `--max-json-mb 32` (one `.json` file; these are parsed whole in
memory when viewed), `--quota-mb 5120` and `--max-shares 1000` (per user),
`--access-log` (off: request lines hold share ids, and an unlisted link is
only as secret as its id). Sizes are counted as content plus 4 KB for every
file and folder, so a share of many empty files is not free.

## HTTPS in front

The server speaks plain HTTP. API keys and session cookies travel with every
request, so it must only be reachable through a proxy that terminates HTTPS.
With Caddy on the same machine, the whole configuration is:

```
share.example.com {
    request_body {
        max_size 210MB
    }
    reverse_proxy 127.0.0.1:8080
}
```

Whatever proxy you use: allow request bodies a little over `--max-upload-mb`,
allow a few minutes for an upload, pass the `Host` header through unchanged,
and set `X-Forwarded-For` and `X-Forwarded-Proto`.

## Create the first user

Accounts are created by you; there is no sign-up.

```bash
docker exec trajectory-review-server trajectory-review-server user add ada
```

This prints an API key once. It is not stored (only its hash is) and cannot
be shown again. Send it to the person privately. They sign in on the website
by pasting it, and in a terminal with:

```bash
trajectory-review login --server https://share.example.com
trajectory-review share ./jobs/my-job/my-trial
```

The rest of the operator's commands (run them the same way, through
`docker exec`):

```bash
trajectory-review-server user list
trajectory-review-server key revoke ada     # all of ada's keys and browser sessions; shares stay
trajectory-review-server key add ada        # a new key for an existing user
trajectory-review-server share list         # every share, with owner and visibility
trajectory-review-server share delete <id>  # takes effect on the next request
```

## The data directory

Everything the server keeps is under `/data` (the volume above):

```
meta.sqlite3                      users, key hashes, session hashes, the list of shares
shares/<share id>/jobs/<job>/<trial>/...
tmp/                              uploads being received; emptied at start-up
```

The directory is made private to the server's account (mode 0700). If you
mount a host folder instead of a volume, it must be writable by uid 10001.

At start-up the server empties `tmp/` and removes anything under `shares/`
that has no record in the database (what an upload interrupted at its last
step leaves). So restore the database and the folders together, never one
without the other.

## Backups

Copy the data directory. To be sure the database file is whole, stop the
server for the copy:

```bash
docker stop trajectory-review-server
docker run --rm -v trajectory-review-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/trajectory-review-$(date +%F).tar.gz -C /data .
docker start trajectory-review-server
```

Restoring is unpacking that archive into an empty data directory. A backup
holds every private share and the hashes of every key, so keep it as private
as the server. Deleting a share deletes it from the server at once, not from
your backups.

## Upgrading

Build the new image, stop and remove the container, and run it again on the
same volume. The database is created on first start; this preview has no
migrations, so a release that changes the tables will say so.

## Before you put this on the internet

What is in place: uploads are unpacked as hostile (no links, devices,
absolute paths or `..`; size, count and quota limits applied while reading);
a private share answers "not found" to everyone but its owner; shares are
served read-only behind the same checks as the local tool; keys and sessions
are stored as hashes; cookie-authenticated changes need an `Origin` and a
custom header.

What is not done. Each of these is a reason to keep a server small and
invite-only for now.

**Accounts**

- Sign-in is by API key only. No email, no OAuth or single sign-on, no second
  factor, no self-service: a lost or leaked key is fixed by you, by hand, with
  `key revoke` and `key add`. Keys do not expire.
- Sessions last 30 days with no idle time-out, and a person cannot list or end
  their other sessions.
- There is no "delete my account" and no export. `key revoke` leaves a
  person's shares up.

**Shared content**

- Shares are served from the same origin as the dashboard and its session
  cookie. What stands between a hostile shared file and a signed-in visitor
  is the content policy, `nosniff`, plain-text or sandboxed serving of
  HTML and SVG, and the refusal to run saved pages. That has not been
  reviewed by anyone but its author. The sturdier design is a separate
  domain for share content, which is not built.
- Nothing scans what is uploaded: no malware scan, no moderation, no abuse
  report or takedown form. `/explore` lists anything a user marks public. You
  need your own terms, privacy notice and takedown contact; none are included.
- The secret scan runs on the uploader's machine, is advisory, and can miss
  secrets. The server does not scan. Trials routinely hold more than people
  expect: local paths, user names, environment dumps, prompts.
- Harbor's viewer server reads every uploaded file. It was written for a
  person's own files on their own machine; how it behaves on deliberately
  malformed or enormous trial files (slow requests, high memory, errors) has
  not been tested beyond the limits above.
- A share never expires. Unlisted ids are long and random, but they end up in
  browser histories and in anything the link is pasted into.

**Operations**

- No audit log: nothing records who uploaded, opened, changed or deleted
  what, or what the operator did.
- The limit on wrong keys is in memory and per address. It resets on restart
  and depends on `--forwarded-allow-ips` being right. Apart from it, one
  upload at a time per user, and at most eight requests at once reading share
  data, nothing is rate-limited: not uploads per hour, not page views, not
  `/explore`. Put request limits in the proxy.
- Memory: Harbor parses a trial's trajectory and result files whole on every
  view, with no cache. One 32 MB JSON file costs several hundred megabytes
  while a request for it runs, and eight such requests can run at once. Give
  the server memory to match the limits you set, or lower `--max-json-mb`.
- One process, by design: the one-upload-at-a-time rule, the cache of open
  shares and the rate limit live in its memory, and the database is SQLite. Do not
  run two servers on one data directory.
- No overall disk limit: the ceiling is users × quota. Watch the volume.
- Deleting is immediate and not recoverable. There is no retention policy and
  no scheduled backup.
- No metrics, no error reporting, no request time-outs beyond the proxy's.
- The server starts Harbor's viewer through functions Harbor does not publish
  as an API, pinned to one Harbor release. Upgrading Harbor means re-testing.
- No security review, penetration test or dependency audit has been done.

**Product**

- The dashboard's visibility selector and delete button need JavaScript.
- "Your shares" is not paged.

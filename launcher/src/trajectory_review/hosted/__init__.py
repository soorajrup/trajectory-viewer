"""Share server: lets invited people upload a trial or a job and get a link.

The local tool (``trajectory_review.cli``) never sends anything anywhere. This
package is the other half, run by whoever hosts shares:

- ``store``    accounts, sessions and the list of shares (one SQLite file) and
               the folders the shares live in.
- ``extract``  unpacking an upload, treating it as hostile.
- ``app``      the web server: upload and manage, the pages, and each share
               served through Harbor's viewer server behind the same safety
               rules the local tool applies.
- ``admin``    the ``trajectory-review-server`` command.
"""

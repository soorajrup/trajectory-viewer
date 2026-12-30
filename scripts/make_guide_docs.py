#!/usr/bin/env python3
"""Write chapter one and the command list into docs/guide.md.

Chapter one of the guide is kept once, in
launcher/src/trajectory_review/chapter_one.json. The app and the
`trajectory-review guide` command read that file as it is. The docs hold the
same text as Markdown, between marker lines; this script writes it there with
the launcher's own renderer. A launcher test fails when the docs fall behind.

    python3 scripts/make_guide_docs.py          # rewrite the marked parts of docs/guide.md
    python3 scripts/make_guide_docs.py --check  # say whether they are up to date
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "launcher" / "src"))

from trajectory_review import guide  # noqa: E402  (needs the path set above; standard library only)

DOCS = ROOT / "docs" / "guide.md"


def rendered(document: str) -> str:
    document = guide.write_into(document, guide.DOCS_START, guide.DOCS_END, guide.chapter_markdown())
    return guide.write_into(document, guide.COMMANDS_START, guide.COMMANDS_END, guide.commands_markdown())


def main(argv: list[str]) -> int:
    current = DOCS.read_text(encoding="utf-8")
    wanted = rendered(current)
    if "--check" in argv:
        if current != wanted:
            print("docs/guide.md is behind chapter_one.json. Run: python3 scripts/make_guide_docs.py")
            return 1
        print("docs/guide.md is up to date.")
        return 0
    DOCS.write_text(wanted, encoding="utf-8")
    print(f"Wrote chapter one and the command list into {DOCS}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

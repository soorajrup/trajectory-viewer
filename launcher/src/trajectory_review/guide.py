"""`trajectory-review guide`, and the words the tool says to someone new.

Chapter one of the guide (how a trial on Harbor Hub becomes files on this
computer, and what the app then shows from each file) is kept once, in
``chapter_one.json`` beside this module. Three places show it and must agree:

- this command prints it as text for a terminal;
- the app imports the same file for its Guide panel and its Help page;
- ``docs/guide.md`` holds it as Markdown between two marker lines, written by
  ``scripts/make_guide_docs.py`` with the renderer below.

A test checks that the Markdown in the docs equals what this module renders,
and that each problem listed is a message the tool really prints.
"""

from __future__ import annotations

import json
import re
import textwrap
from pathlib import Path
from typing import Any

SOURCE = Path(__file__).parent / "chapter_one.json"
DEMO_HINT = "New here? Run with --demo to try the tool on a demo job of made-up trials."
HELP_HINT = "Press ? in the app for help. The Guide button there teaches each feature."

# The marker lines in docs/guide.md between which chapter one is written.
DOCS_START = "<!-- chapter-one:start (written by scripts/make_guide_docs.py from launcher/src/trajectory_review/chapter_one.json; do not edit here) -->"
DOCS_END = "<!-- chapter-one:end -->"
COMMANDS_START = "<!-- commands:start (written by scripts/make_guide_docs.py; do not edit here) -->"
COMMANDS_END = "<!-- commands:end -->"

WIDTH = 78


def load() -> dict[str, Any]:
    return json.loads(SOURCE.read_text(encoding="utf-8"))


def _plain(text: str) -> str:
    """Text for a terminal: the backticks that mark code in the source are dropped."""
    return text.replace("`", "")


def _wrap(text: str, indent: str = "", first: str | None = None) -> list[str]:
    return textwrap.wrap(
        _plain(text),
        width=WIDTH,
        initial_indent=indent if first is None else first,
        subsequent_indent=indent,
        break_long_words=False,
        break_on_hyphens=False,
    ) or [""]


def _block_text(block: dict[str, Any]) -> list[str]:
    if "p" in block:
        return [*_wrap(block["p"]), ""]
    if "code" in block:
        return [f"    {block['code']}", ""]
    if "cmd" in block:
        lines = [f"    $ {block['cmd']}"]
        if block.get("note"):
            lines += _wrap(block["note"], indent="      ")
        return [*lines, ""]
    if "list" in block:
        lines: list[str] = []
        for item in block["list"]:
            lines += _wrap(item, indent="    ", first="  - ")
        return [*lines, ""]
    if "tree" in block:
        return [*(f"    {line}" for line in block["tree"]), ""]
    if "table" in block:
        lines = []
        for row in block["table"]["rows"]:
            lines += _wrap(row[0], indent="  ")
            for cell in row[1:]:
                lines += _wrap(cell, indent="      ")
        return [*lines, ""]
    if "problems" in block:
        lines = []
        for problem in block["problems"]:
            lines += _wrap(problem["title"], indent="  ")
            lines += _wrap(f'The message starts: "{problem["says"]}"', indent="      ")
            lines += _wrap(problem["fix"], indent="      ")
            lines.append("")
        return lines
    raise ValueError(f"unknown block in chapter_one.json: {sorted(block)}")


def chapter_text() -> str:
    """Chapter one for a terminal."""
    chapter = load()
    lines = [chapter["title"].upper(), ""]
    for paragraph in chapter["intro"]:
        lines += [*_wrap(paragraph), ""]
    for section in chapter["sections"]:
        lines += [section["title"], "-" * len(section["title"]), ""]
        for block in section["blocks"]:
            lines += _block_text(block)
    return "\n".join(lines).rstrip("\n") + "\n"


def commands_text() -> str:
    """Every command with what it does and one example."""
    lines = ["COMMANDS", ""]
    for group in load()["commands"]:
        lines += [group["group"], ""]
        for item in group["items"]:
            lines.append(f"  {item['command']}")
            lines += _wrap(item["does"], indent="      ")
            lines.append(f"      example: {item['example']}")
            lines.append("")
    lines += _wrap("Every command has its own --help. The full guide is in docs/guide.md, and in the app under Help (press ?).")
    return "\n".join(lines).rstrip("\n") + "\n"


def _cell(text: str) -> str:
    return text.replace("|", "\\|")


def _block_markdown(block: dict[str, Any]) -> list[str]:
    if "p" in block:
        return [block["p"], ""]
    if "code" in block:
        return ["```text", block["code"], "```", ""]
    if "cmd" in block:
        lines = ["```bash", block["cmd"], "```", ""]
        if block.get("note"):
            lines += [block["note"], ""]
        return lines
    if "list" in block:
        return [*(f"- {item}" for item in block["list"]), ""]
    if "tree" in block:
        return ["```text", *block["tree"], "```", ""]
    if "table" in block:
        head = block["table"]["head"]
        lines = ["| " + " | ".join(_cell(cell) for cell in head) + " |", "|" + "---|" * len(head)]
        lines += ["| " + " | ".join(_cell(cell) for cell in row) + " |" for row in block["table"]["rows"]]
        return [*lines, ""]
    if "problems" in block:
        lines = ["| Problem | The message starts | What to do |", "|---|---|---|"]
        lines += [f"| {_cell(problem['title'])} | \"{_cell(problem['says'])}\" | {_cell(problem['fix'])} |" for problem in block["problems"]]
        return [*lines, ""]
    raise ValueError(f"unknown block in chapter_one.json: {sorted(block)}")


def chapter_markdown() -> str:
    """Chapter one as the docs hold it, without the marker lines."""
    chapter = load()
    lines = [f"## {chapter['title']}", "", *sum(([paragraph, ""] for paragraph in chapter["intro"]), [])]
    for section in chapter["sections"]:
        lines += [f"### {section['title']}", ""]
        for block in section["blocks"]:
            lines += _block_markdown(block)
    return "\n".join(lines).rstrip("\n") + "\n"


def commands_markdown() -> str:
    lines: list[str] = []
    for group in load()["commands"]:
        lines += [f"**{group['group']}**", "", "| Command | What it does | Example |", "|---|---|---|"]
        lines += [f"| `{_cell(item['command'])}` | {_cell(item['does'])} | `{_cell(item['example'])}` |" for item in group["items"]]
        lines.append("")
    return "\n".join(lines).rstrip("\n") + "\n"


def write_into(document: str, start: str, end: str, body: str) -> str:
    """``document`` with what is between the two marker lines replaced by ``body``."""
    pattern = re.compile(re.escape(start) + r"\n.*?" + re.escape(end), re.DOTALL)
    if not pattern.search(document):
        raise ValueError(f"marker lines not found: {start}")
    return pattern.sub(lambda _: f"{start}\n\n{body}\n{end}", document, count=1)


def getting_started(folder: Path) -> str:
    """What the bare command says when there is nothing in ``folder`` to open."""
    return (
        f"trajectory-review: no Harbor trials were found in {folder} (and there is no ./jobs folder here).\n"
        "\n"
        "This tool reviews Harbor trials that are files on this computer. Three ways to start:\n"
        "\n"
        "  Try the demo (made-up trials, nothing to download):\n"
        "      trajectory-review --demo\n"
        "\n"
        "  Get a trial or a job from Harbor Hub (copy the address of its page):\n"
        "      trajectory-review fetch <address>\n"
        "\n"
        "  Open trials you already have (a trial folder, a job folder, or a folder of jobs):\n"
        "      trajectory-review <folder>\n"
        "\n"
        "`trajectory-review guide` explains each step. `trajectory-review --help` lists every option.\n"
    )


def main(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        prog="trajectory-review guide",
        description=(
            "Print the getting-started guide: how a trial on Harbor Hub becomes files on this computer, "
            "what the app shows from each file, and every command with one example. Nothing is opened or downloaded."
        ),
    )
    parser.add_argument("--commands", action="store_true", help="print only the list of commands")
    args = parser.parse_args(argv)
    if not args.commands:
        print(chapter_text())
    print(commands_text(), end="")
    return 0

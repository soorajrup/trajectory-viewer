"""Look for likely secrets in a folder before it is shared.

Trials hold whatever the agent saw and typed: environment dumps, config files,
request headers. This scan looks for the common shapes of credentials so the
person sharing gets a chance to stop. It is advisory. It reads text files only,
knows a fixed list of patterns, and can miss secrets (anything in a binary
file, in a file over the size limit, encoded, split across lines, or simply of
a shape it does not know). A clean result is not a promise.

Everything here is a pure function of its input: no network, no state.
"""

from __future__ import annotations

import bisect
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

MAX_FILE_BYTES = 20 * 1024 * 1024
_SNIFF_BYTES = 8192

ADVISORY = (
    "This scan is advisory: it checks text files for common credential shapes and can miss "
    "secrets. You are responsible for what you share."
)


@dataclass(frozen=True)
class Finding:
    file: str
    line: int
    column: int
    kind: str
    masked: str


@dataclass
class Report:
    findings: list[Finding] = field(default_factory=list)
    scanned: int = 0
    skipped_binary: int = 0
    skipped_large: int = 0
    skipped_unreadable: int = 0

    @property
    def skipped(self) -> int:
        return self.skipped_binary + self.skipped_large + self.skipped_unreadable


def mask(value: str) -> str:
    """The first four characters of a match and its length, never the rest."""
    return f"{value[:4]}… ({len(value)} characters)"


# Every pattern starts from a literal, so scanning stays linear in the size of
# the text even on megabytes of base64 with no line breaks.
_VALUE = r"[A-Za-z0-9+/=_.~!@#%^&*-]{8,200}"
# Between a name and its value: closing quote of the name (also as written
# inside a JSON string, \"), then = or :, then an opening quote.
_ASSIGN = r"""(?:\\?["'])?\s{0,4}(?:=|:|:=|=>)\s{0,4}(?:\\?["'])?"""

_SPECIFIC: list[tuple[str, re.Pattern[str]]] = [
    (
        "private key block",
        re.compile(r"-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----"),
    ),
    ("AWS access key id", re.compile(r"(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])")),
    (
        "AWS secret access key",
        re.compile(
            r"(?i:aws_?secret_?access_?key|aws_?secret_?key|secret_?access_?key)"
            + _ASSIGN
            + r"([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])"
        ),
    ),
    ("GitHub token", re.compile(r"(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,255}(?![A-Za-z0-9])")),
    ("GitHub token", re.compile(r"(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,255}(?![A-Za-z0-9_])")),
    ("Anthropic API key", re.compile(r"(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])")),
    ("OpenAI API key", re.compile(r"(?<![A-Za-z0-9_-])sk-(?!ant-)[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])")),
    ("Slack token", re.compile(r"(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,255}(?![A-Za-z0-9-])")),
    ("Slack token", re.compile(r"(?<![A-Za-z0-9])xapp-[0-9]-[A-Za-z0-9-]{10,255}(?![A-Za-z0-9-])")),
    (
        "Slack webhook",
        re.compile(r"https://hooks\.slack\.com/services/[A-Za-z0-9]+/[A-Za-z0-9]+/[A-Za-z0-9]{8,}"),
    ),
    ("Google API key", re.compile(r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])")),
    (
        "JSON Web Token",
        re.compile(
            r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,1000}"
        ),
    ),
    (
        "Authorization: Bearer header",
        re.compile(
            r"(?i:authorization)" + _ASSIGN + r"(?i:bearer)\s{1,4}([A-Za-z0-9._~+/=-]{16,2000})"
        ),
    ),
]

# NAME=value where the name ends in a word that means "credential". The name
# may carry a prefix (OPENAI_API_KEY, db.password); what follows the word must
# be the assignment itself, so max_tokens, token_count and password_hint pass.
_GENERIC = re.compile(
    r"(?i:api[_-]?key|apikey|secret[_-]?key|client[_-]?secret|access[_-]?key|access[_-]?token"
    r"|auth[_-]?token|secret|token|password|passwd|pwd)"
    r"(?![A-Za-z0-9_-])" + _ASSIGN + r"(" + _VALUE + r")(?![(\[{])"
)

_PLACEHOLDER = re.compile(
    r"(?i)x{4,}|\*{3,}|\.{4,}|_{4,}|-{5,}|0{8,}"
    r"|your|example|redacted|placeholder|changeme|change[_-]me|dummy|sample|fake|todo|insert|replace"
    r"|not[_-]?set|none|null|undefined|secret[_-]?here|key[_-]?here|token[_-]?here"
    r"|^test|^abc|1234567"
)
# Code, not a literal value: a name being read (config.password, args.token_2).
_REFERENCE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$")


def _placeholder(value: str) -> bool:
    return _PLACEHOLDER.search(value) is not None or len(set(value)) < 4


def _generic_value_counts(value: str) -> bool:
    """A value worth flagging for the generic rule: mixed letters and digits, not a placeholder."""
    if _placeholder(value) or _REFERENCE.match(value):
        return False
    has_letter = any(c.isalpha() for c in value)
    has_digit = any(c.isdigit() for c in value)
    return has_letter and has_digit


def scan_text(text: str, file: str = "") -> list[Finding]:
    """Findings in one text, ordered by position. Overlapping matches are reported once."""
    starts = [0]
    starts.extend(m.end() for m in re.finditer(r"\n", text))

    hits: list[tuple[int, int, str, str]] = []
    for kind, pattern in _SPECIFIC:
        for match in pattern.finditer(text):
            group = 1 if pattern.groups else 0
            value = match.group(group)
            # A private key header has no value to judge; everything else is
            # dropped when it is plainly a stand-in (AKIAIOSFODNN7EXAMPLE).
            if kind != "private key block" and _placeholder(value):
                continue
            if kind == "OpenAI API key" and not any(c.isdigit() for c in value):
                continue
            hits.append((match.start(group), match.end(group), kind, value))
    for match in _GENERIC.finditer(text):
        value = match.group(1)
        if _generic_value_counts(value):
            hits.append((match.start(1), match.end(1), "assigned secret (API_KEY=, TOKEN=, PASSWORD=…)", value))

    hits.sort(key=lambda hit: (hit[0], -hit[1]))
    findings: list[Finding] = []
    covered_until = -1
    for start, end, kind, value in hits:
        if start < covered_until:
            continue
        covered_until = end
        line = bisect.bisect_right(starts, start)
        column = start - starts[line - 1] + 1
        findings.append(Finding(file=file, line=line, column=column, kind=kind, masked=mask(value)))
    return findings


def looks_binary(sample: bytes) -> bool:
    return b"\x00" in sample


def scan_bytes(data: bytes, name: str = "") -> tuple[str, list[Finding]]:
    """Scan one file's content. Returns ("scanned" | "binary" | "large", findings)."""
    if len(data) > MAX_FILE_BYTES:
        return "large", []
    if looks_binary(data[:_SNIFF_BYTES]):
        return "binary", []
    return "scanned", scan_text(data.decode("utf-8", errors="replace"), name)


def scan_file(path: Path, name: str | None = None) -> tuple[str, list[Finding]]:
    """Scan one file. Returns ("scanned" | "binary" | "large" | "unreadable", findings)."""
    label = name if name is not None else str(path)
    try:
        if path.is_symlink() or not path.is_file():
            return "unreadable", []
        if path.stat().st_size > MAX_FILE_BYTES:
            return "large", []
        data = path.read_bytes()
    except OSError:
        return "unreadable", []
    return scan_bytes(data, label)


def count(report: Report, outcome: str, findings: list[Finding]) -> None:
    """Add one file's outcome to a report."""
    if outcome == "scanned":
        report.scanned += 1
        report.findings.extend(findings)
    elif outcome == "binary":
        report.skipped_binary += 1
    elif outcome == "large":
        report.skipped_large += 1
    else:
        report.skipped_unreadable += 1


def scan_tree(root: Path) -> Report:
    """Scan every regular file under ``root``. Symbolic links are not followed."""
    report = Report()
    for current, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        for filename in sorted(filenames):
            path = Path(current) / filename
            count(report, *scan_file(path, path.relative_to(root).as_posix()))
    return report


def describe(report: Report, limit: int = 40) -> list[str]:
    """The lines to print for a report: what was read, what was not, what was found."""
    lines = [
        f"Secret scan: read {report.scanned} text file{'s' if report.scanned != 1 else ''}; "
        f"not read: {report.skipped_binary} binary, {report.skipped_large} over "
        f"{MAX_FILE_BYTES // (1024 * 1024)} MB"
        + (f", {report.skipped_unreadable} unreadable" if report.skipped_unreadable else "")
        + "."
    ]
    if not report.findings:
        lines.append("  Nothing that looks like a secret was found.")
    else:
        count = len(report.findings)
        lines.append(f"  {count} possible secret{'s' if count != 1 else ''} found:")
        for finding in report.findings[:limit]:
            lines.append(
                f"    {finding.file}:{finding.line}"
                + (f" (column {finding.column})" if finding.column > 200 else "")
                + f"  {finding.kind}  {finding.masked}"
            )
        if count > limit:
            lines.append(f"    … and {count - limit} more.")
    lines.append("  " + ADVISORY)
    return lines

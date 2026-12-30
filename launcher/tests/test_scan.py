"""The secret scan: what it flags, what it leaves alone, and what it says it did not read.

Every credential here is made up and assembled at run time from pieces, so that
no line of this file looks like a real key to a scanner reading the repository.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from trajectory_review import scan
from trajectory_review.scan import mask, scan_file, scan_text, scan_tree

MIX = "a1B2c3D4e5F6g7H8i9J0"  # 20 mixed characters


def kinds(text: str) -> list[str]:
    return [finding.kind for finding in scan_text(text)]


FLAGGED = {
    "AWS access key id": "aws_access_key_id = " + "AKIA" + "Q7RTZ2MNB4KLW9XP",
    "AWS secret access key": "AWS_SECRET_ACCESS_KEY=" + "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "zzq9Ab12Cd",
    "GitHub token": "export GH=" + "ghp_" + MIX + "k1L2m3N4o5P6q7R8",
    "GitHub token (oauth)": "gho_" + MIX + "k1L2m3N4o5P6q7R8",
    "GitHub token (fine-grained)": "github_pat_" + "11ABCDEFG0" + MIX + "_" + MIX,
    "OpenAI API key": "sk-" + MIX + MIX + "abcd1234",
    "OpenAI API key (project)": "sk-proj-" + MIX + "-" + MIX,
    "Anthropic API key": "sk-ant-" + "api03-" + MIX + "-" + MIX,
    "Slack token": "xoxb-" + "2048" + "-" + "30405060" + "-" + MIX,
    "Slack webhook": "https://hooks.slack.com/services/" + "T01ABCDEF/B01ABCDEF/" + MIX,
    "Google API key": "AIza" + "SyB1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R",
    "private key block": "-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----",
    "private key block (openssh)": "-----BEGIN OPENSSH PRIVATE KEY-----",
    "private key block (plain)": "-----BEGIN PRIVATE KEY-----",
    "JSON Web Token": "eyJ" + "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" + "." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + "." + "SflKxwRJSMeKKF2QT4fwpM",
    "Authorization: Bearer header": "Authorization: Bearer " + MIX + MIX,
    "assigned secret": "DATABASE_PASSWORD=" + "hunter2-" + "Tr0ub4dor",
}


@pytest.mark.parametrize("label", sorted(FLAGGED))
def test_each_kind_of_secret_is_flagged(label: str):
    found = kinds(FLAGGED[label])
    assert len(found) == 1, (label, found)
    assert label.split(" (")[0] in found[0] or found[0].startswith(label.split(" (")[0])


@pytest.mark.parametrize(
    "line",
    [
        'API_KEY="' + "q9W8e7R6t5Y4u3I2" + '"',
        "SECRET=" + "p4ssw0rdValue99",
        "TOKEN: " + "tok3nValue12345",
        "export MY_SERVICE_TOKEN=" + "9f8e7d6c5b4a3210",
        "password = '" + "Corr3ctHorse" + "'",
        '{"client_secret": "' + "Zx9Yw8Vu7Ts6" + '"}',
        "db.password=" + "s3cr3tPassw0rd",
    ],
)
def test_generic_assignments_with_a_real_looking_value_are_flagged(line: str):
    assert kinds(line) == ["assigned secret (API_KEY=, TOKEN=, PASSWORD=…)"], line


def test_an_assignment_inside_a_json_string_is_flagged():
    # How a shell command looks inside a trajectory file: quotes are escaped.
    line = '{"command": "export API_KEY=\\"' + "q9W8e7R6t5Y4u3I2" + '\\" && run"}'
    assert kinds(line) == ["assigned secret (API_KEY=, TOKEN=, PASSWORD=…)"]


@pytest.mark.parametrize(
    "line",
    [
        "API_KEY=xxxxxxxxxxxxxxxx",
        "API_KEY=your-key-here",
        "API_KEY=<redacted>",
        "API_KEY=$OPENAI_API_KEY",
        "API_KEY=${OPENAI_API_KEY}",
        "TOKEN=REDACTED1234",
        "PASSWORD=changeme123",
        "SECRET=********",
        "password = None",
        "password=example123",
        "api_key = os.environ['OPENAI_API_KEY']",
        "token = get_token(request)",
        "token = self.config.token_v2",
        "password: str",
        "max_tokens=4096",
        '"total_tokens": 152340',
        "n_input_tokens: 512, n_output_tokens: 1024",
        "token_count = 12345678",
        "password_hint=mothers1maiden",
        "the secret is that there is no secret",
        "TOKEN=1234567890",
        "sk-learn-is-a-python-library-for-machine-learning",
        "AKIA" + "IOSFODNN7EXAMPLE",
        "sk-" + "x" * 40,
        "ghp_" + "x" * 36,
        "Authorization: Bearer <token>",
        "Authorization: Bearer $TOKEN",
        "commit 3f2a9c1d8b7e6f5a4c3b2a1d0e9f8a7b6c5d4e3f",
        "eyJ is how a base64 JSON object starts",
        "-----BEGIN CERTIFICATE-----",
        "-----BEGIN PUBLIC KEY-----",
    ],
)
def test_placeholders_and_ordinary_code_are_left_alone(line: str):
    assert scan_text(line) == [], line


def test_a_finding_names_the_line_and_shows_only_four_characters():
    secret = "ghp_" + MIX + "k1L2m3N4o5P6q7R8"
    text = "first line\nsecond line\n  token here: " + secret + "\n"
    (finding,) = scan_text(text, "agent/log.txt")
    assert (finding.file, finding.line, finding.kind) == ("agent/log.txt", 3, "GitHub token")
    assert finding.column == len("  token here: ") + 1
    assert finding.masked.startswith("ghp_…")
    assert secret[4:] not in finding.masked and secret[4:12] not in finding.masked


def test_mask_never_shows_more_than_four_characters():
    assert mask("abcdefghijkl") == "abcd… (12 characters)"
    assert mask("ab") == "ab… (2 characters)"


def test_one_secret_is_reported_once_even_when_two_rules_match():
    # An assignment whose value is a provider key matches the specific rule and the generic one.
    line = "OPENAI_API_KEY=" + "sk-" + MIX + MIX + "abcd1234"
    assert kinds(line) == ["OpenAI API key"]
    line = "ANTHROPIC_API_KEY=" + "sk-ant-" + "api03-" + MIX + "-" + MIX
    assert kinds(line) == ["Anthropic API key"]


def test_several_secrets_on_several_lines_come_back_in_order():
    text = "\n".join(
        [
            "nothing",
            "AKIA" + "Q7RTZ2MNB4KLW9XP",
            "nothing",
            "xoxb-" + "2048" + "-" + "30405060" + "-" + MIX,
        ]
    )
    assert [(f.line, f.kind) for f in scan_text(text)] == [(2, "AWS access key id"), (4, "Slack token")]


def test_binary_files_and_large_files_are_skipped_and_counted(tmp_path: Path, monkeypatch):
    secret = "ghp_" + MIX + "k1L2m3N4o5P6q7R8"
    (tmp_path / "agent").mkdir()
    (tmp_path / "agent" / "log.txt").write_text("x\n" + secret + "\n")
    (tmp_path / "agent" / "clean.txt").write_text("nothing to see")
    (tmp_path / "agent" / "image.bin").write_bytes(b"\x89PNG\x00\x00" + secret.encode())
    (tmp_path / "agent" / "huge.txt").write_text(secret + "\n" + "a" * 4096)
    monkeypatch.setattr(scan, "MAX_FILE_BYTES", 2048)

    report = scan_tree(tmp_path)
    assert [(f.file, f.line) for f in report.findings] == [("agent/log.txt", 2)]
    assert (report.scanned, report.skipped_binary, report.skipped_large) == (2, 1, 1)

    lines = "\n".join(scan.describe(report))
    assert "1 binary" in lines and "1 over" in lines
    assert "agent/log.txt:2" in lines and "ghp_…" in lines
    assert secret not in lines
    assert "advisory" in lines and "can miss secrets" in lines


def test_a_clean_report_still_says_the_scan_can_miss_secrets(tmp_path: Path):
    (tmp_path / "a.txt").write_text("hello")
    lines = "\n".join(scan.describe(scan_tree(tmp_path)))
    assert "Nothing that looks like a secret" in lines
    assert "can miss secrets" in lines


def test_symbolic_links_are_not_followed(tmp_path: Path):
    outside = tmp_path / "outside.txt"
    outside.write_text("ghp_" + MIX + "k1L2m3N4o5P6q7R8")
    root = tmp_path / "root"
    root.mkdir()
    (root / "link.txt").symlink_to(outside)
    report = scan_tree(root)
    assert report.findings == [] and report.scanned == 0 and report.skipped_unreadable == 1
    assert scan_file(root / "link.txt") == ("unreadable", [])


def test_text_that_is_not_valid_utf8_is_still_scanned(tmp_path: Path):
    file = tmp_path / "latin.txt"
    file.write_bytes(b"caf\xe9\n" + ("AKIA" + "Q7RTZ2MNB4KLW9XP").encode())
    outcome, findings = scan_file(file, "latin.txt")
    assert outcome == "scanned" and [f.line for f in findings] == [2]


def test_megabytes_without_a_line_break_do_not_stall_the_scan():
    import time

    blob = "A" * 3_000_000 + " token=" + "tok3nValue12345" + " " + "sk-" * 100_000
    started = time.monotonic()
    found = scan_text(blob)
    assert time.monotonic() - started < 20
    assert [f.kind for f in found] == ["assigned secret (API_KEY=, TOKEN=, PASSWORD=…)"]
    assert found[0].line == 1 and found[0].column == 3_000_000 + len(" token=") + 1

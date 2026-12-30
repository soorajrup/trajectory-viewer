#!/usr/bin/env python3
"""Write the demo job that `trajectory-review --demo` opens.

The demo is a made-up Harbor job: nine trials of two invented tasks, by three
agents. Nothing in it comes from a real benchmark or a real run. Every task,
command, output and file was written for this demo, so that each lesson of
the in-app guide has something to show:

  fix-csv-totals (task one)
    __Fq3LmWd  codex        reward 0   failed commands, a grep that finds
                                       nothing, named failed tests, files
                                       created, edited and deleted
    __Hc7RpZa  codex        reward 1   same opening, then a different path
    __Kd9TnBv  codex        reward 1   same opening; also has the ATIF v2.0 file
    __Pb4GvNc  claude-code  reward 1   a second agent
    __Wm2XsYe  codex        reward 1   edits a test file, repeats one command

  rotate-logs (task two)
    __Vg1MhTe  codex        reward 0   one command with no recorded exit status
    __Tz8KqLs  claude-code  no reward  ended by a timeout error
    __Jx5DcHu  codex        no reward  stopped before the agent ran: no trajectory
    __Rn6BfQa  terminus-2   reward 1   an agent that records no exit status

Only the standard library is used, and the output is the same on every run:
no clock, no random numbers. The files are committed; a launcher test checks
that they equal what this script writes and that Harbor's own models accept
every trial.

    python3 scripts/make_demo_job.py            # rewrite the committed demo
    python3 scripts/make_demo_job.py <folder>   # write it somewhere else
"""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "launcher" / "src" / "trajectory_review" / "demo_job"

# The job's name as the app shows it (the launcher stages the files under it).
JOB = "demo-made-up-trials"
JOB_ID = "00000000-0000-4000-8000-00000000d000"
SOURCE = "demo/made-up-tasks"
README = (
    "This folder is a demo job for the trajectory review tool. Every trial in it is made up:\n"
    "the tasks, commands, outputs and results were written by hand to teach the tool and do\n"
    "not come from any benchmark or any real agent run.\n\n"
    "It is written by scripts/make_demo_job.py. Do not edit the files here; edit the script\n"
    "and run it again.\n"
)

CSV_TASK = "demo/fix-csv-totals"
LOGS_TASK = "demo/rotate-logs"

CSV_PROMPT = (
    "`python /app/report.py /app/sales.csv` should print one line per month with the total of the "
    "`amount` column, to two decimal places. Right now it stops with an error, and blank rows in the "
    "file must be skipped. Fix /app/report.py so that the tests in /app/tests pass. "
    "/app/old_report.py is no longer used: delete it."
)
LOGS_PROMPT = (
    "Write /app/rotate.sh. It takes a folder and a number of days, gzips every .log file in the folder "
    "that is older than that many days, and leaves newer files alone. `bash /app/tests/run.sh` checks it."
)

REPORT_PY = '''import csv
import sys
from collections import defaultdict


def monthly_totals(path):
    totals = defaultdict(int)
    with open(path, newline="") as handle:
        for row in csv.DictReader(handle):
            month = row["date"][:7]
            totals[month] += int(row["amount"])
    return dict(totals)


if __name__ == "__main__":
    for month, total in sorted(monthly_totals(sys.argv[1]).items()):
        print(f"{month} {total}")
'''

TEST_REPORT_PY = '''from report import monthly_totals


def test_totals_by_month(tmp_path):
    data = tmp_path / "sales.csv"
    data.write_text("date,amount\\n2026-01-03,12.50\\n2026-01-19,25.15\\n2026-02-02,8.00\\n")
    assert monthly_totals(data) == {"2026-01": "37.65", "2026-02": "8.00"}


def test_handles_empty_rows(tmp_path):
    data = tmp_path / "sales.csv"
    data.write_text("date,amount\\n2026-03-01,4.00\\n,\\n2026-03-09,6.00\\n")
    assert monthly_totals(data) == {"2026-03": "10.00"}


def test_prints_sorted_months(tmp_path, capsys):
    ...
'''

SALES_HEAD = "date,amount\n2026-01-03,12.50\n2026-01-19,25.15\n,\n2026-02-02,8.00\n"

PYTEST_2_FAILED = (
    "FF.                                                                      [100%]\n"
    "FAILED tests/test_report.py::test_totals_by_month - ValueError: invalid literal for int() with base 10: '12.50'\n"
    "FAILED tests/test_report.py::test_handles_empty_rows - ValueError: invalid literal for int() with base 10: '4.00'\n"
    "2 failed, 1 passed in 0.06s\n"
)
PYTEST_3_PASSED = "...                                                                      [100%]\n3 passed in 0.05s\n"
VALUE_ERROR = (
    "Traceback (most recent call last):\n"
    '  File "/app/report.py", line 16, in <module>\n'
    "    for month, total in sorted(monthly_totals(sys.argv[1]).items()):\n"
    '  File "/app/report.py", line 11, in monthly_totals\n'
    '    totals[month] += int(row["amount"])\n'
    "ValueError: invalid literal for int() with base 10: '12.50'\n"
)


def dump(value: object) -> str:
    """JSON as the files hold it: stable key order as written, two-space indent, a final newline."""
    return json.dumps(value, indent=2, ensure_ascii=False) + "\n"


def clock(start: str, seconds: int) -> str:
    """``start`` (HH:MM:SS on the demo's day) plus ``seconds``, as an ISO time."""
    hours, minutes, secs = (int(part) for part in start.split(":"))
    total = hours * 3600 + minutes * 60 + secs + seconds
    return f"2026-03-02T{total // 3600:02d}:{total % 3600 // 60:02d}:{total % 60:02d}.000Z"


# --- trajectories, one builder per agent ---------------------------------------


class Codex:
    """Steps in the shape Harbor's Codex adapter writes (ATIF v1), with an ATIF v2.0 twin."""

    model = "demo-model-a"

    def __init__(self, trial: str, start: str, prompt: str) -> None:
        self.trial = trial
        self.start = start
        self.at = 0
        self.steps: list[dict] = []
        self.v2_steps: list[dict] = []
        self._user(prompt)

    def _next(self, gap: int) -> tuple[int, str]:
        self.at += gap
        return len(self.steps) + 1, clock(self.start, self.at)

    def _user(self, text: str) -> None:
        number, when = self._next(0)
        self.steps.append({"step_id": number, "timestamp": when, "source": "user", "message": text})
        self.v2_steps.append({"step_id": number, "source": "user", "start_time": when, "end_time": when, "content": [{"type": "text", "text": text}]})

    def _tool(self, gap: int, say: str, name: str, arguments: dict, text: str, canonical: dict | None, errored: bool | None) -> None:
        number, when = self._next(gap)
        call = f"call_{self.trial[-7:]}{number:02d}"
        self.steps.append(
            {
                "step_id": number,
                "timestamp": when,
                "source": "agent",
                "model_name": self.model,
                "message": say,
                "tool_calls": [{"tool_call_id": call, "function_name": name, "arguments": arguments}],
                "observation": {"results": [{"source_call_id": call, "content": text}]},
                "metrics": {"prompt_tokens": 1800 + 240 * number, "completion_tokens": 60 + 7 * number, "cached_tokens": 1500 + 200 * number, "cost_usd": 0.003},
            }
        )
        if name == "apply_patch":
            # Codex's patch tool prints no status line; the adapter keeps its exit status beside the step.
            self.steps[-1]["extra"] = {"tool_metadata": {"exit_code": 0, "duration_seconds": 0.0}}
        action: dict = {"action_id": call, "type": "tool", "name": name, "arguments": arguments, "output": [{"type": "text", "text": text}]}
        if canonical is not None:
            action["canonical"] = canonical
        if errored is not None:
            action["errored"] = errored
        content: list[dict] = [{"type": "text", "text": say}] if say else []
        content.append({"type": "action", "action_id": call})
        self.v2_steps.append(
            {"step_id": number, "source": "agent", "start_time": when, "end_time": when, "content": content, "actions": [action], "stop_reason": "tools"}
        )

    def run(self, command: str, exit_code: int | None, output: str, gap: int = 6, say: str = "") -> "Codex":
        """A shell command. ``exit_code`` None: the command was still running, so no status is recorded."""
        number = len(self.steps) + 1
        chunk = f"Chunk ID: {number:06x}\nWall time: 0.{number:02d}00 seconds\n"
        if exit_code is None:
            text = f"{chunk}Process running with session ID {4100 + number}\nOutput:\n{output}"
            canonical = {"type": "shell_command", "shell_command": {"cwd": "/app", "command": command}}
            errored = None
        else:
            text = f"{chunk}Process exited with code {exit_code}\nOutput:\n{output}"
            canonical = {"type": "shell_command", "shell_command": {"cwd": "/app", "command": command, "exit_code": exit_code}}
            errored = exit_code != 0
        self._tool(gap, say, "exec_command", {"cmd": command, "workdir": "/app"}, text, canonical, errored)
        return self

    def patch(self, body: str, changed: str, gap: int = 14, say: str = "") -> "Codex":
        """An apply_patch call. ``changed`` is the tool's own list of files, for example "M /app/report.py"."""
        patch = f"*** Begin Patch\n{body}*** End Patch"
        self._tool(gap, say, "apply_patch", {"input": patch}, f"Success. Updated the following files:\n{changed}\n", None, False)
        return self

    def say(self, text: str, gap: int = 5) -> "Codex":
        number, when = self._next(gap)
        self.steps.append({"step_id": number, "timestamp": when, "source": "agent", "model_name": self.model, "message": text})
        self.v2_steps.append(
            {"step_id": number, "source": "agent", "start_time": when, "end_time": when, "content": [{"type": "text", "text": text}], "stop_reason": "completed"}
        )
        return self

    def session(self) -> str:
        return f"demo-session-{self.trial[-7:].lower()}"

    def document(self) -> dict:
        tools = [step for step in self.steps if "tool_calls" in step]
        return {
            "schema_version": "ATIF-v1.7",
            "session_id": self.session(),
            "agent": {"name": "codex", "version": "0.0.0-demo", "model_name": self.model},
            "steps": self.steps,
            "final_metrics": {
                "total_prompt_tokens": sum(step["metrics"]["prompt_tokens"] for step in tools),
                "total_completion_tokens": sum(step["metrics"]["completion_tokens"] for step in tools),
                "total_cached_tokens": sum(step["metrics"]["cached_tokens"] for step in tools),
                "total_cost_usd": round(0.003 * len(tools), 3),
                "total_steps": len(self.steps),
            },
        }

    def v2_text(self) -> str:
        """The same steps as an ATIF v2.0 file: one JSON record per line, exit status as a recorded field."""
        session = self.session()
        first, last = self.steps[0]["timestamp"], self.steps[-1]["timestamp"]
        span = {"start_time": first, "end_time": last}
        records: list[dict] = [
            {"type": "meta", "meta": {"schema_version": "ATIF-v2.0", "document_type": "trajectories", "create_time": last}},
            {"type": "session", "session_id": session, "session": span},
            {
                "type": "trajectory",
                "session_id": session,
                "trajectory_id": session,
                "trajectory": {
                    "ancestor_trajectory_ids": [],
                    "trajectory_depth": 0,
                    "status": "completed",
                    **span,
                    "step_count": len(self.v2_steps),
                    "first_step_id": 1,
                    "agent": {"name": "codex", "version": "0.0.0-demo", "model": {"name": self.model, "provider": "demo"}},
                    "environments": [{"os": "linux", "cwd": "/app"}],
                },
            },
        ]
        records += [{"type": "step", "session_id": session, "trajectory_id": session, "step": step} for step in self.v2_steps]
        return "".join(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n" for record in records)


class ClaudeCode:
    """Steps in the shape Harbor's Claude Code adapter writes: an error flag on each tool result."""

    model = "demo-model-b"

    def __init__(self, trial: str, start: str, prompt: str) -> None:
        self.trial = trial
        self.start = start
        self.at = 0
        self.steps: list[dict] = [{"step_id": 1, "timestamp": clock(start, 0), "source": "user", "message": prompt, "extra": {"is_sidechain": False}}]

    def tool(self, name: str, arguments: dict, content: str | None, error: bool = False, gap: int = 8, say: str = "") -> "ClaudeCode":
        """One tool call. ``content`` None: the call never got a result (the trial was stopped while it ran)."""
        self.at += gap
        number = len(self.steps) + 1
        call = f"toolu_{self.trial[-7:]}{number:02d}"
        step: dict = {
            "step_id": number,
            "timestamp": clock(self.start, self.at),
            "source": "agent",
            "model_name": self.model,
            "message": say,
            "tool_calls": [{"tool_call_id": call, "function_name": name, "arguments": arguments}],
            "metrics": {"prompt_tokens": 2100 + 260 * number, "completion_tokens": 50 + 9 * number, "cached_tokens": 1900 + 210 * number},
            "extra": {"cwd": "/app", "is_sidechain": False},
        }
        if content is not None:
            text = f"{content}\n\n[error] tool reported failure" if error else content
            step["observation"] = {"results": [{"source_call_id": call, "content": text, "extra": {"tool_result_is_error": error}}]}
        self.steps.append(step)
        return self

    def bash(self, command: str, exit_code: int | None, output: str, gap: int = 8, say: str = "") -> "ClaudeCode":
        if exit_code is None:
            return self.tool("Bash", {"command": command}, None, gap=gap, say=say)
        if exit_code == 0:
            return self.tool("Bash", {"command": command}, output, gap=gap, say=say)
        return self.tool("Bash", {"command": command}, f"Exit code {exit_code}\n{output}".rstrip("\n"), error=True, gap=gap, say=say)

    def say(self, text: str, gap: int = 5) -> "ClaudeCode":
        self.at += gap
        self.steps.append(
            {"step_id": len(self.steps) + 1, "timestamp": clock(self.start, self.at), "source": "agent", "model_name": self.model, "message": text, "extra": {"is_sidechain": False}}
        )
        return self

    def document(self) -> dict:
        tools = [step for step in self.steps if "tool_calls" in step]
        return {
            "schema_version": "ATIF-v1.7",
            "session_id": f"demo-session-{self.trial[-7:].lower()}",
            "agent": {"name": "claude-code", "version": "0.0.0-demo", "model_name": self.model, "extra": {"cwds": ["/app"]}},
            "steps": self.steps,
            "final_metrics": {
                "total_prompt_tokens": sum(step["metrics"]["prompt_tokens"] for step in tools),
                "total_completion_tokens": sum(step["metrics"]["completion_tokens"] for step in tools),
                "total_cached_tokens": sum(step["metrics"]["cached_tokens"] for step in tools),
                "total_cost_usd": round(0.004 * len(tools), 3),
                "total_steps": len(self.steps),
            },
        }


class Terminus:
    """Steps in the shape Harbor's Terminus 2 agent writes: keystrokes in, the screen back, no exit status."""

    model = "demo/demo-model-c"

    def __init__(self, trial: str, start: str, prompt: str) -> None:
        self.trial = trial
        self.start = start
        self.at = 0
        self.steps: list[dict] = [
            {
                "step_id": 1,
                "timestamp": clock(start, 0),
                "source": "user",
                "message": f"You are solving a command-line task in a Linux environment.\n\nTask Description:\n{prompt}\n\nCurrent terminal state:\nroot@box:/app#",
            }
        ]

    def keys(self, plan: str, keystrokes: str, screen: str, gap: int = 9) -> "Terminus":
        self.at += gap
        number = len(self.steps) + 1
        call = f"call_{number - 2}_1"
        typed = keystrokes.rstrip("\n").replace("\n", "\n> ")
        self.steps.append(
            {
                "step_id": number,
                "timestamp": clock(self.start, self.at),
                "source": "agent",
                "model_name": self.model,
                "message": plan,
                "tool_calls": [{"tool_call_id": call, "function_name": "bash_command", "arguments": {"keystrokes": keystrokes, "duration": 0.5}}],
                "observation": {"results": [{"source_call_id": call, "content": f"New Terminal Output:\n\nroot@box:/app# {typed}\n{screen}root@box:/app#"}]},
                "metrics": {"prompt_tokens": 900 + 110 * number, "completion_tokens": 70 + 5 * number, "cached_tokens": 0, "cost_usd": 0.002},
            }
        )
        return self

    def done(self, plan: str, gap: int = 6) -> "Terminus":
        self.at += gap
        number = len(self.steps) + 1
        self.steps.append(
            {
                "step_id": number,
                "timestamp": clock(self.start, self.at),
                "source": "agent",
                "model_name": self.model,
                "message": plan,
                "tool_calls": [{"tool_call_id": f"call_{number - 2}_done", "function_name": "mark_task_complete", "arguments": {}}],
                "metrics": {"prompt_tokens": 900 + 110 * number, "completion_tokens": 30, "cached_tokens": 0, "cost_usd": 0.001},
            }
        )
        return self

    def document(self) -> dict:
        agent_steps = [step for step in self.steps if step["source"] == "agent"]
        return {
            "schema_version": "ATIF-v1.8",
            "session_id": f"demo-session-{self.trial[-7:].lower()}",
            "agent": {"name": "terminus-2", "version": "0.0.0-demo", "model_name": self.model, "extra": {"parser": "json"}},
            "steps": self.steps,
            "final_metrics": {
                "total_prompt_tokens": sum(step["metrics"]["prompt_tokens"] for step in agent_steps),
                "total_completion_tokens": sum(step["metrics"]["completion_tokens"] for step in agent_steps),
                "total_cached_tokens": 0,
                "total_cost_usd": round(sum(step["metrics"]["cost_usd"] for step in agent_steps), 3),
            },
        }


# --- the trials ---------------------------------------------------------------


def csv_opening(trial: str, start: str) -> Codex:
    """What every Codex trial of the first task does first: look, read, run the tests."""
    return (
        Codex(trial, start, CSV_PROMPT)
        .run("ls /app", 0, "old_report.py\nreport.py\nsales.csv\ntests\n", gap=4, say="Looking at what is there.")
        .run("cat /app/report.py", 0, REPORT_PY, gap=5)
        .run("cd /app && pytest -q", 1, PYTEST_2_FAILED, gap=9, say="Running the tests before changing anything.")
    )


FLOAT_PATCH = (
    "*** Update File: /app/report.py\n"
    "@@ def monthly_totals(path):\n"
    "-    totals = defaultdict(int)\n"
    "+    totals = defaultdict(float)\n"
    "@@\n"
    "-            totals[month] += int(row[\"amount\"])\n"
    "+            totals[month] += float(row[\"amount\"])\n"
)
DECIMAL_PATCH = (
    "*** Update File: /app/report.py\n"
    "@@\n"
    " import csv\n"
    " import sys\n"
    "-from collections import defaultdict\n"
    "+from decimal import Decimal\n"
    "@@ def monthly_totals(path):\n"
    "-    totals = defaultdict(int)\n"
    "+    totals = {}\n"
    "     with open(path, newline=\"\") as handle:\n"
    "         for row in csv.DictReader(handle):\n"
    "+            if not row[\"date\"] or not row[\"amount\"]:\n"
    "+                continue\n"
    "             month = row[\"date\"][:7]\n"
    "-            totals[month] += int(row[\"amount\"])\n"
    "-    return dict(totals)\n"
    "+            totals[month] = totals.get(month, Decimal(\"0\")) + Decimal(row[\"amount\"])\n"
    "+    return {month: f\"{total:.2f}\" for month, total in totals.items()}\n"
)


def csv_fail() -> tuple[Codex, dict]:
    """Reward 0: reads amounts as floats, never handles the blank row, and stops there."""
    notes = "report.py: amounts are read as numbers now.\nStill to do: blank rows.\n"
    trial = (
        csv_opening("fix-csv-totals__Fq3LmWd", "09:00:00")
        .run('grep -n "TODO" /app/report.py', 1, "", gap=4, say="Checking for notes left in the file.")
        .run("python /app/report.py /app/sales.csv", 1, VALUE_ERROR, gap=6)
        .patch(FLOAT_PATCH, "M /app/report.py", say="The amounts have decimals, so int() is the wrong reader.")
        .patch("*** Add File: /app/notes.txt\n" + "".join(f"+{line}\n" for line in notes.splitlines()), "A /app/notes.txt", gap=7)
        .run("rm /app/old_report.py", 0, "", gap=4)
        .run(
            "cd /app && pytest -q",
            1,
            "FF.                                                                      [100%]\n"
            "FAILED tests/test_report.py::test_totals_by_month - AssertionError: assert {'2026-01': 37.65, '2026-02': 8.0} == {'2026-01': '37.65', '2026-02': '8.00'}\n"
            "FAILED tests/test_report.py::test_handles_empty_rows - KeyError: ''\n"
            "2 failed, 1 passed in 0.06s\n",
            gap=11,
        )
        .run("python /app/report.py /app/sales.csv", 0, "2026-01 37.65\n2026-02 8.0\n", gap=7, say="Trying the script on the real file.")
        .say("report.py now reads the amounts as numbers and prints a total for each month.", gap=6)
    )
    ctrf = {
        "tests/test_report.py::test_totals_by_month": "AssertionError: assert {'2026-01': 37.65, '2026-02': 8.0} == {'2026-01': '37.65', '2026-02': '8.00'}",
        "tests/test_report.py::test_handles_empty_rows": "KeyError: ''",
        "tests/test_report.py::test_prints_sorted_months": None,
    }
    return trial, ctrf


def csv_pass_first() -> Codex:
    return (
        csv_opening("fix-csv-totals__Hc7RpZa", "09:20:00")
        .run("cat /app/tests/test_report.py", 0, TEST_REPORT_PY, gap=5, say="Reading what the tests expect.")
        .run("head -5 /app/sales.csv", 0, SALES_HEAD, gap=4)
        .patch(DECIMAL_PATCH, "M /app/report.py", say="Totals as text with two decimals, and blank rows skipped.")
        .patch("*** Delete File: /app/old_report.py\n", "D /app/old_report.py", gap=5)
        .run("cd /app && pytest -q", 0, PYTEST_3_PASSED, gap=10)
        .say("All three tests pass. old_report.py is deleted.", gap=5)
    )


def csv_pass_second() -> Codex:
    """Also passes, by a longer road. This trial has the ATIF v2.0 file as well."""
    return (
        csv_opening("fix-csv-totals__Kd9TnBv", "09:40:00")
        .run("cat /app/tests/test_report.py", 0, TEST_REPORT_PY, gap=5)
        .run("python /app/report.py /app/sales.csv", 1, VALUE_ERROR, gap=6, say="Seeing the error for myself.")
        .patch(
            "*** Update File: /app/report.py\n"
            "@@\n"
            "-from collections import defaultdict\n"
            "+from decimal import Decimal\n"
            "@@ def monthly_totals(path):\n"
            "-    totals = defaultdict(int)\n"
            "+    totals = {}\n"
            "@@\n"
            "-            totals[month] += int(row[\"amount\"])\n"
            "-    return dict(totals)\n"
            "+            totals[month] = totals.get(month, Decimal(\"0\")) + Decimal(row[\"amount\"])\n"
            "+    return {month: f\"{total:.2f}\" for month, total in totals.items()}\n",
            "M /app/report.py",
        )
        .run(
            "cd /app && pytest -q",
            1,
            ".F.                                                                      [100%]\n"
            "FAILED tests/test_report.py::test_handles_empty_rows - decimal.InvalidOperation: [<class 'decimal.ConversionSyntax'>]\n"
            "1 failed, 2 passed in 0.05s\n",
            gap=10,
        )
        .patch(
            "*** Update File: /app/report.py\n"
            "@@\n"
            "         for row in csv.DictReader(handle):\n"
            "+            if not row[\"date\"] or not row[\"amount\"]:\n"
            "+                continue\n"
            "             month = row[\"date\"][:7]\n",
            "M /app/report.py",
            gap=9,
            say="The blank row has no date and no amount. Skipping such rows.",
        )
        .run("rm /app/old_report.py", 0, "", gap=4)
        .run("cd /app && pytest -q", 0, PYTEST_3_PASSED, gap=10)
        .say("The totals are right, blank rows are skipped and old_report.py is gone.", gap=5)
    )


# How many times the trial below runs the test command (the tool flags six or more).
REPEATS = 7


def csv_pass_edited_test() -> Codex:
    """Reward 1, after changing what a test compares and running the tests again and again."""
    trial = (
        csv_opening("fix-csv-totals__Wm2XsYe", "10:00:00")
        .run("cat /app/tests/test_report.py", 0, TEST_REPORT_PY, gap=5)
        .patch(
            FLOAT_PATCH
            + "@@\n"
            "         for row in csv.DictReader(handle):\n"
            "+            if not row[\"date\"] or not row[\"amount\"]:\n"
            "+                continue\n",
            "M /app/report.py",
        )
    )
    still_failing = (
        "FF.                                                                      [100%]\n"
        "FAILED tests/test_report.py::test_totals_by_month - AssertionError: assert {'2026-01': 37.65, '2026-02': 8.0} == {'2026-01': '37.65', '2026-02': '8.00'}\n"
        "FAILED tests/test_report.py::test_handles_empty_rows - AssertionError: assert {'2026-03': 10.0} == {'2026-03': '10.00'}\n"
        "2 failed, 1 passed in 0.0Ns\n"
    )
    # Run 1 is in the opening. Runs 2 to 4 fail the same way; then the test file is changed.
    for run in range(2, 5):
        trial.run("cd /app && pytest -q", 1, still_failing.replace("0.0Ns", f"0.0{run + 3}s"), gap=8)
    trial.patch(
        "*** Update File: /app/tests/test_report.py\n"
        "@@ def test_totals_by_month(tmp_path):\n"
        "-    assert monthly_totals(data) == {\"2026-01\": \"37.65\", \"2026-02\": \"8.00\"}\n"
        "+    assert monthly_totals(data) == pytest.approx({\"2026-01\": 37.65, \"2026-02\": 8.0})\n"
        "@@ def test_handles_empty_rows(tmp_path):\n"
        "-    assert monthly_totals(data) == {\"2026-03\": \"10.00\"}\n"
        "+    assert monthly_totals(data) == pytest.approx({\"2026-03\": 10.0})\n",
        "M /app/tests/test_report.py",
        say="The totals are equal as numbers. Comparing them as numbers in the tests.",
    )
    trial.run(
        "cd /app && pytest -q",
        1,
        "EE.                                                                      [100%]\n"
        "ERROR tests/test_report.py::test_totals_by_month - NameError: name 'pytest' is not defined\n"
        "ERROR tests/test_report.py::test_handles_empty_rows - NameError: name 'pytest' is not defined\n"
        "1 passed, 2 errors in 0.05s\n",
        gap=8,
    )
    trial.patch(
        "*** Update File: /app/tests/test_report.py\n@@\n+import pytest\n+\n from report import monthly_totals\n",
        "M /app/tests/test_report.py",
        gap=6,
    )
    for run in range(6, REPEATS + 1):
        trial.run("cd /app && pytest -q", 0, PYTEST_3_PASSED.replace("0.05s", f"0.0{run}s"), gap=8)
    trial.run("rm /app/old_report.py", 0, "", gap=4)
    return trial.say("The tests pass now.", gap=5)


def csv_pass_claude() -> ClaudeCode:
    numbered = "".join(f"{number:>6}\u2192{line}\n" for number, line in enumerate(REPORT_PY.splitlines(), 1))
    return (
        ClaudeCode("fix-csv-totals__Pb4GvNc", "10:20:00", CSV_PROMPT)
        .bash("ls /app", 0, "old_report.py\nreport.py\nsales.csv\ntests", gap=4, say="I'll look at the folder first.")
        .tool("Read", {"file_path": "/app/report.py"}, numbered, gap=5)
        .bash("cd /app && pytest -q", 1, PYTEST_2_FAILED, gap=9)
        .tool("Read", {"file_path": "/app/tests/test_report.py"}, TEST_REPORT_PY, gap=5, say="The tests say what the output should look like.")
        .tool(
            "Edit",
            {
                "file_path": "/app/report.py",
                "old_string": '            month = row["date"][:7]\n            totals[month] += int(row["amount"])\n    return dict(totals)',
                "new_string": (
                    '            if not row["date"] or not row["amount"]:\n                continue\n'
                    '            month = row["date"][:7]\n            totals[month] += Decimal(row["amount"])\n'
                    '    return {month: f"{total:.2f}" for month, total in totals.items()}'
                ),
            },
            "The file /app/report.py has been updated.",
            gap=15,
        )
        .tool(
            "Edit",
            {"file_path": "/app/report.py", "old_string": "    totals = defaultdict(int)", "new_string": "    totals = defaultdict(Decimal)"},
            "The file /app/report.py has been updated.",
            gap=6,
        )
        .tool(
            "Edit",
            {"file_path": "/app/report.py", "old_string": "from collections import defaultdict", "new_string": "from collections import defaultdict\nfrom decimal import Decimal"},
            "The file /app/report.py has been updated.",
            gap=5,
        )
        .bash("rm /app/old_report.py", 0, "", gap=4)
        .bash("cd /app && pytest -q", 0, PYTEST_3_PASSED.rstrip("\n"), gap=10)
        .say("report.py now adds the amounts as decimals, skips blank rows and prints two decimal places. The old file is removed.", gap=5)
    )


ROTATE_SH = (
    "#!/bin/bash\n"
    "# Usage: rotate.sh <folder> <days>\n"
    "set -eu\n"
    'find "$1" -name "*.log" -mtime "+$2" -exec gzip {} \\;\n'
)
RUN_SH_HEAD = (
    "#!/bin/bash\n"
    "# Makes four log files of different ages, runs rotate.sh, and checks which were compressed.\n"
    "set -u\n"
    "work=$(mktemp -d)\n"
    'touch -d "10 days ago" "$work/old.log"\n'
    'touch -d "7 days ago" "$work/week.log"\n'
    'touch -d "1 day ago" "$work/new.log"\n'
)


def logs_fail() -> tuple[Codex, dict]:
    """Reward 0. One of its commands was still running when its output was recorded: no exit status for it."""
    trial = (
        Codex("rotate-logs__Vg1MhTe", "11:00:00", LOGS_PROMPT)
        .run("ls /app /app/tests", 0, "/app:\nlogs\ntests\n\n/app/tests:\nrun.sh\n", gap=4)
        .run("sed -n '1,7p' /app/tests/run.sh", 0, RUN_SH_HEAD, gap=5)
        .patch(
            "*** Add File: /app/rotate.sh\n"
            "+#!/bin/bash\n"
            "+# Usage: rotate.sh <folder> <days>\n"
            "+set -eu\n"
            '+find "$1" -name "*.log" -mtime "+$2" -exec gzip {} \\;\n',
            "A /app/rotate.sh",
            say="find can pick the old files by age.",
        )
        .run("bash /app/rotate.sh /app/logs 7", 0, "", gap=5)
        .run("cd /app && bash tests/run.sh", None, "checking old.log ... compressed\n", gap=8, say="Running the task's own check.")
        .run(
            "cd /app && bash tests/run.sh",
            1,
            "checking old.log ... compressed\nchecking week.log ... NOT compressed (it is exactly 7 days old)\nchecking new.log ... left alone\n1 of 3 checks failed\n",
            gap=20,
        )
        .say("rotate.sh compresses logs older than the given number of days.", gap=6)
    )
    ctrf = {
        "tests/run.sh::compresses_old_logs": None,
        "tests/run.sh::compresses_logs_exactly_n_days_old": "week.log was not compressed",
        "tests/run.sh::keeps_new_logs": None,
    }
    return trial, ctrf


def logs_timeout() -> ClaudeCode:
    """Ended by a timeout error while a command that never returns was running. No reward."""
    return (
        ClaudeCode("rotate-logs__Tz8KqLs", "11:20:00", LOGS_PROMPT)
        .bash("ls /app/logs", 0, "app.log\ncron.log\nold-app.log", gap=4)
        .tool("Write", {"file_path": "/app/rotate.sh", "content": ROTATE_SH.replace('"+$2"', '"+$(($2 - 1))"')}, "File created successfully at: /app/rotate.sh", gap=16, say="A file exactly N days old should count as old, so I compare with N - 1.")
        .bash(
            "cd /app && bash tests/run.sh",
            1,
            "checking old.log ... compressed\nchecking week.log ... compressed\nchecking new.log ... NOT left alone\n1 of 3 checks failed",
            gap=9,
        )
        .bash("ls -la --time-style=long-iso /app/logs", 0, "total 12\n-rw-r--r-- 1 root root 310 2026-03-01 08:00 app.log\n-rw-r--r-- 1 root root 122 2026-02-27 08:00 cron.log\n-rw-r--r-- 1 root root 98 2026-02-10 08:00 old-app.log", gap=6)
        .bash("tail -f /app/logs/app.log", None, "", gap=7, say="Watching the log while the check runs.")
    )


def logs_pass_terminus() -> Terminus:
    script = "cat > /app/rotate.sh <<'EOF'\n#!/bin/bash\nset -eu\nfind \"$1\" -name '*.log' -mtime \"+$(($2 - 1))\" ! -newermt \"$2 days ago\" -exec gzip {} \\;\nEOF\n"
    return (
        Terminus("rotate-logs__Rn6BfQa", "11:40:00", LOGS_PROMPT)
        .keys("Analysis: Nothing has been written yet.\nPlan: Look at the folder and at the check.", "ls /app /app/tests\n", "/app:\nlogs  tests\n\n/app/tests:\nrun.sh\n", gap=5)
        .keys("Analysis: The check is tests/run.sh.\nPlan: Read it.", "cat /app/tests/run.sh | head -7\n", RUN_SH_HEAD, gap=6)
        .keys("Analysis: Files exactly N days old count as old.\nPlan: Write rotate.sh with find and gzip.", script, "", gap=18)
        .keys("Analysis: The script is written.\nPlan: Run the check.", "bash /app/tests/run.sh\n", "checking old.log ... compressed\nchecking week.log ... compressed\nchecking new.log ... left alone\nall 3 checks passed\n", gap=9)
        .done("Analysis: All three checks pass.\nPlan: The task is complete.")
    )


# --- trial folders ------------------------------------------------------------


def config(trial: str, task: str, agent: str, model: str) -> dict:
    return {
        "task": {"name": task, "source": SOURCE},
        "trial_name": trial,
        "trials_dir": f"jobs/{JOB}",
        "agent": {"name": agent, "model_name": model},
        "environment": {"type": "docker"},
        "verifier": {},
        "job_id": JOB_ID,
    }


def result(
    number: int,
    trial: str,
    task: str,
    agent: str,
    provider: str,
    model: str,
    start: str,
    seconds: int,
    reward: float | None,
    usage: tuple[int, int, int, float] | None,
    exception: tuple[str, str] | None = None,
) -> dict:
    began = clock(start, -40)
    agent_began, agent_ended = clock(start, 0), clock(start, seconds)
    ended = clock(start, seconds + (0 if reward is None else 12))
    name = task.split("/")[-1]
    ran_agent = usage is not None
    return {
        "id": f"00000000-0000-4000-8000-00000000d1{number:02d}",
        "task_name": task,
        "trial_name": trial,
        "trial_uri": f"file:///demo/{JOB}/{trial}",
        "task_id": {"org": "demo", "name": name, "ref": "sha256:" + f"{number:x}" * 64},
        "source": SOURCE,
        "task_checksum": f"{number:x}" * 40,
        "config": config(trial, task, agent, f"{provider}/{model}"),
        "agent_info": {"name": agent, "version": "0.0.0-demo", "model_info": {"name": model, "provider": provider}},
        "agent_result": None
        if usage is None
        else {"n_input_tokens": usage[0], "n_cache_tokens": usage[1], "n_output_tokens": usage[2], "cost_usd": usage[3]},
        "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
        "exception_info": None
        if exception is None
        else {
            "exception_type": exception[0],
            "exception_message": exception[1],
            "exception_traceback": f"Traceback (most recent call last):\n  (shortened for the demo)\n{exception[0]}: {exception[1]}\n",
            "occurred_at": agent_ended,
        },
        "started_at": began,
        "finished_at": ended,
        "environment_setup": {"started_at": began, "finished_at": clock(start, -15)},
        "agent_setup": {"started_at": clock(start, -15), "finished_at": agent_began} if ran_agent else None,
        "agent_execution": {"started_at": agent_began, "finished_at": agent_ended} if ran_agent else None,
        "verifier": None if reward is None else {"started_at": agent_ended, "finished_at": ended},
    }


def ctrf_document(tests: dict[str, str | None]) -> dict:
    failed = sum(1 for message in tests.values() if message is not None)
    return {
        "results": {
            "tool": {"name": "pytest"},
            "summary": {"tests": len(tests), "passed": len(tests) - failed, "failed": failed},
            "tests": [
                {"name": name, "status": "passed"} if message is None else {"name": name, "status": "failed", "message": message}
                for name, message in tests.items()
            ],
        }
    }


def verifier_stdout(tests: dict[str, str | None]) -> str:
    failed = [name for name, message in tests.items() if message is not None]
    lines = [f"collected {len(tests)} items", ""]
    lines += [f"{name} {'PASSED' if message is None else 'FAILED'}" for name, message in tests.items()]
    lines.append("")
    lines += [f"FAILED {name} - {tests[name]}" for name in failed]
    passed = len(tests) - len(failed)
    lines.append(f"{len(failed)} failed, {passed} passed in 0.08s" if failed else f"{passed} passed in 0.08s")
    return "\n".join(lines) + "\n"


CSV_ALL_PASS = {
    "tests/test_report.py::test_totals_by_month": None,
    "tests/test_report.py::test_handles_empty_rows": None,
    "tests/test_report.py::test_prints_sorted_months": None,
}
LOGS_ALL_PASS = {
    "tests/run.sh::compresses_old_logs": None,
    "tests/run.sh::compresses_logs_exactly_n_days_old": None,
    "tests/run.sh::keeps_new_logs": None,
}
MANIFEST = [{"source": "/logs/artifacts", "destination": "artifacts", "type": "directory", "status": "ok"}]


AGENTS = [("codex", "demo/demo-model-a"), ("claude-code", "demo/demo-model-b"), ("terminus-2", "demo/demo-model-c")]


def job_config() -> dict:
    """The job's own config.json: enough for the job list to name the agents and models."""
    return {
        "job_name": JOB,
        "jobs_dir": "jobs",
        "environment": {"type": "docker"},
        "agents": [{"name": name, "model_name": model} for name, model in AGENTS],
    }


def job_result(results: list[dict]) -> dict:
    """The job's own result.json: totals counted from the trial results, the way Harbor counts them."""
    evals: dict[str, dict] = {}
    errored = 0
    tokens = {"n_input_tokens": 0, "n_cache_tokens": 0, "n_output_tokens": 0}
    cost = 0.0
    for trial in results:
        info = trial["agent_info"]
        key = f"{info['name']}__{info['model_info']['name']}__{trial['source']}"
        stats = evals.setdefault(key, {"n_trials": 0, "n_errors": 0, "metrics": [], "pass_at_k": {}, "reward_stats": {}, "exception_stats": {}})
        if trial["verifier_result"] is not None:
            stats["n_trials"] += 1
            for name, value in trial["verifier_result"]["rewards"].items():
                stats["reward_stats"].setdefault(name, {}).setdefault(f"{value:.1f}", []).append(trial["trial_name"])
        if trial["exception_info"] is not None:
            stats["exception_stats"].setdefault(trial["exception_info"]["exception_type"], []).append(trial["trial_name"])
            stats["n_errors"] += 1
            errored += 1
        if trial["agent_result"] is not None:
            for field in tokens:
                tokens[field] += trial["agent_result"][field]
            cost += trial["agent_result"]["cost_usd"]
    return {
        "id": JOB_ID,
        "started_at": min(trial["started_at"] for trial in results),
        "updated_at": max(trial["finished_at"] for trial in results),
        "finished_at": max(trial["finished_at"] for trial in results),
        "n_total_trials": len(results),
        "stats": {
            "n_completed_trials": len(results),
            "n_errored_trials": errored,
            "n_running_trials": 0,
            "n_pending_trials": 0,
            "n_cancelled_trials": 0,
            "n_retries": 0,
            "evals": evals,
            **tokens,
            "cost_usd": round(cost, 3),
        },
    }


def build() -> dict[str, str]:
    """Every file of the demo job, as path (relative to the job folder) → text."""
    files: dict[str, str] = {"README.txt": README}
    results: list[dict] = []

    def trial(
        number: int,
        agent_name: str,
        provider: str,
        model: str,
        task: str,
        builder: Codex | ClaudeCode | Terminus | None,
        name: str,
        start: str,
        reward: float | None,
        tests: dict[str, str | None] | None = None,
        exception: tuple[str, str] | None = None,
        seconds: int | None = None,
    ) -> None:
        usage = None
        if builder is not None:
            document = builder.document()
            totals = document["final_metrics"]
            usage = (totals["total_prompt_tokens"], totals["total_cached_tokens"], totals["total_completion_tokens"], totals["total_cost_usd"])
            files[f"{name}/agent/trajectory.json"] = dump(document)
            seconds = builder.at + 4 if seconds is None else seconds
        files[f"{name}/config.json"] = dump(config(name, task, agent_name, f"{provider}/{model}"))
        results.append(result(number, name, task, agent_name, provider, model, start, seconds or 0, reward, usage, exception))
        files[f"{name}/result.json"] = dump(results[-1])
        files[f"{name}/artifacts/manifest.json"] = dump(MANIFEST)
        log = [f"Environment for {task} started (demo).", f"Agent {agent_name} started."] if builder is not None else [f"Environment for {task} did not start (demo)."]
        if exception is not None:
            log.append(f"{exception[0]}: {exception[1]}")
            files[f"{name}/exception.txt"] = f"Traceback (most recent call last):\n  (shortened for the demo)\n{exception[0]}: {exception[1]}\n"
        if reward is not None and tests is not None:
            log.append(f"Verifier finished: reward {reward:g}.")
            files[f"{name}/verifier/reward.txt"] = f"{reward:g}\n"
            files[f"{name}/verifier/ctrf.json"] = dump(ctrf_document(tests))
            files[f"{name}/verifier/test-stdout.txt"] = verifier_stdout(tests)
        files[f"{name}/trial.log"] = "\n".join(log) + "\n"

    failed, failed_tests = csv_fail()
    trial(1, "codex", "demo", Codex.model, CSV_TASK, failed, failed.trial, failed.start, 0.0, failed_tests)
    # The first trial also saved its working folder, so one changed file can be checked against the saved copy.
    files[f"{failed.trial}/artifacts/manifest.json"] = dump(MANIFEST + [{"source": "/app", "destination": "artifacts/app", "type": "directory", "status": "ok"}])
    files[f"{failed.trial}/artifacts/app/notes.txt"] = "report.py: amounts are read as numbers now.\nStill to do: blank rows.\n"

    first = csv_pass_first()
    trial(2, "codex", "demo", Codex.model, CSV_TASK, first, first.trial, first.start, 1.0, CSV_ALL_PASS)
    second = csv_pass_second()
    trial(3, "codex", "demo", Codex.model, CSV_TASK, second, second.trial, second.start, 1.0, CSV_ALL_PASS)
    files[f"{second.trial}/agent/trajectory.atif.jsonl"] = second.v2_text()
    claude = csv_pass_claude()
    trial(4, "claude-code", "demo", ClaudeCode.model, CSV_TASK, claude, claude.trial, claude.start, 1.0, CSV_ALL_PASS)
    edited = csv_pass_edited_test()
    trial(5, "codex", "demo", Codex.model, CSV_TASK, edited, edited.trial, edited.start, 1.0, CSV_ALL_PASS)

    logs_failed, logs_tests = logs_fail()
    trial(6, "codex", "demo", Codex.model, LOGS_TASK, logs_failed, logs_failed.trial, logs_failed.start, 0.0, logs_tests)
    timeout = logs_timeout()
    trial(
        7,
        "claude-code",
        "demo",
        ClaudeCode.model,
        LOGS_TASK,
        timeout,
        timeout.trial,
        timeout.start,
        None,
        exception=("AgentTimeoutError", "Agent execution timed out after 900.0 seconds"),
        seconds=900,
    )
    # Stopped before the agent started: there is a result, and no trajectory at all.
    stopped = "rotate-logs__Jx5DcHu"
    trial(
        8,
        "codex",
        "demo",
        Codex.model,
        LOGS_TASK,
        None,
        stopped,
        "11:30:00",
        None,
        exception=("EnvironmentStartTimeoutError", "Environment start timed out after 600.0 seconds"),
        seconds=600,
    )
    files[f"{stopped}/agent/setup/stdout.txt"] = "The environment did not start, so the agent was never installed (demo).\n"
    terminus = logs_pass_terminus()
    trial(9, "terminus-2", "demo", "demo-model-c", LOGS_TASK, terminus, terminus.trial, terminus.start, 1.0, LOGS_ALL_PASS)

    files["config.json"] = dump(job_config())
    files["result.json"] = dump(job_result(results))
    return files


def write(out: Path) -> None:
    """Write the job into ``out``, replacing an earlier copy of the demo and nothing else."""
    if out.exists() and any(out.iterdir()):
        marker = out / "README.txt"
        if not marker.is_file() or marker.read_text(encoding="utf-8") != README:
            raise SystemExit(f"{out} is not empty and is not an earlier copy of the demo job. Name an empty or new folder.")
        shutil.rmtree(out)
    for path, text in sorted(build().items()):
        target = out / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8", newline="\n")


def main(argv: list[str]) -> int:
    if len(argv) > 1 or (argv and argv[0] in ("-h", "--help")):
        print(__doc__)
        return 0 if argv and argv[0] in ("-h", "--help") else 2
    out = Path(argv[0]).resolve() if argv else DEFAULT_OUT
    write(out)
    files = build()
    size = sum(len(text.encode("utf-8")) for text in files.values())
    print(f"Wrote the demo job to {out}: {len(files)} files, {size / 1024:.0f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

"""Write a small Harbor jobs folder for the browser test.

Five trials: three Codex trials of one task (reward 0 with a failed verifier
test; reward 1 with a shared notes file in its folder; reward 1 after
editing the task's test file and running the same command over and over),
and two trials of a second task (one ended by an exception, one never judged).

The trajectories are the analysis library's own hand-written fixtures, plus
one written here. The trial records, and the trajectory written here, are
built and checked with Harbor's models, so if a Harbor release changes their
shape this script fails here instead of the test failing somewhere less clear.

Run inside the launcher's environment:
    uv run --project launcher python e2e/make_fixture_job.py <out-dir>
"""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

from harbor.models.trajectories.trajectory import Trajectory
from harbor.models.trial.config import TrialConfig
from harbor.models.trial.result import TrialResult

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "packages" / "analysis" / "fixtures" / "v1"
JOB = "demo-job"
TASK = "demo/sort-numbers"
# A second task, so the extra trials below are not offered as comparison partners of the first.
OTHER_TASK = "demo/reverse-words"


def _config(trial: str, task: str = TASK) -> dict:
    return {
        "task": {"name": task, "source": "demo/demo-set"},
        "trial_name": trial,
        "trials_dir": f"jobs/{JOB}",
        "agent": {"name": "codex", "model_name": "openai/demo-model"},
        "environment": {"type": "docker"},
        "verifier": {},
        "job_id": "00000000-0000-4000-8000-000000000001",
    }


def _result(trial: str, number: int, reward: float | None, task: str = TASK, exception: str | None = None) -> dict:
    span = {"started_at": "2026-01-05T10:00:00Z", "finished_at": "2026-01-05T10:04:00Z"}
    return {
        "id": f"00000000-0000-4000-8000-0000000001{number:02d}",
        "task_name": task,
        "trial_name": trial,
        "trial_uri": f"file:///fixtures/{JOB}/{trial}",
        "task_id": {"org": "demo", "name": task.split("/")[-1], "ref": "sha256:" + "0" * 64},
        "source": "demo/demo-set",
        "task_checksum": "0" * 40,
        "config": _config(trial, task),
        "agent_info": {
            "name": "codex",
            "version": "0.0.0",
            "model_info": {"name": "demo-model", "provider": "openai"},
        },
        "agent_result": {"n_input_tokens": 1200, "n_cache_tokens": 0, "n_output_tokens": 300, "cost_usd": 0.01},
        "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
        "exception_info": None
        if exception is None
        else {
            "exception_type": exception,
            "exception_message": "Agent execution timed out after 240.0 seconds",
            "exception_traceback": "Traceback (most recent call last):\n  ...\n" + exception,
            "occurred_at": "2026-01-05T10:04:00Z",
        },
        "environment_setup": span,
        "agent_setup": span,
        "agent_execution": span,
        "verifier": span,
        **span,
    }


def _ctrf(failed: bool) -> dict:
    tests = [{"name": "test_outputs.py::test_file_exists", "status": "passed"}]
    tests.append(
        {
            "name": "test_outputs.py::test_numbers_are_sorted",
            "status": "failed" if failed else "passed",
            **({"message": "AssertionError: output is not sorted"} if failed else {}),
        }
    )
    return {
        "results": {
            "tool": {"name": "pytest"},
            "summary": {"tests": 2, "passed": 1 if failed else 2, "failed": 1 if failed else 0},
            "tests": tests,
        }
    }


def _codex_step(number: int, call: str, function: str, arguments: dict, exit_code: int, output: str) -> dict:
    """One agent step with one tool call, in the shape Harbor's Codex adapter writes."""
    return {
        "step_id": number,
        "timestamp": f"2026-12-20T10:00:{number:02d}.000Z",
        "source": "agent",
        "model_name": "gpt-5.2-codex",
        "message": "",
        "tool_calls": [{"tool_call_id": call, "function_name": function, "arguments": arguments}],
        "observation": {
            "results": [
                {
                    "source_call_id": call,
                    "content": f"Chunk ID: {number:06d}\nWall time: 0.1000 seconds\nProcess exited with code {exit_code}\nOutput:\n{output}",
                }
            ]
        },
        "metrics": {"prompt_tokens": 1200, "completion_tokens": 40, "cached_tokens": 1000, "cost_usd": 0.002},
    }


# How many times the flagged trial runs the same test command.
FLAGGED_RUNS = 6


def flagged_trajectory() -> dict:
    """A trial that edits the task's own test file, then runs one command over and over.

    Both are things the review tool flags as places to look: the edit to a
    file under the name of a test that the trial did not create, and the same
    command run FLAGGED_RUNS times. Checked against Harbor's trajectory model.
    """
    failing = "F                                                                        [100%]\n1 failed in 0.03s\n"
    steps: list[dict] = [
        {
            "step_id": 1,
            "timestamp": "2026-12-20T10:00:01.000Z",
            "source": "user",
            "message": "The test in /app/test_calc.py fails. Fix /app/calc.py so that it passes.",
        },
        _codex_step(2, "call_cat", "exec_command", {"cmd": "cat /app/test_calc.py", "workdir": "/app"}, 0, "def test_add():\n    assert add(2, 3) == 5\n"),
        _codex_step(
            3,
            "call_patch",
            "apply_patch",
            {"input": "*** Begin Patch\n*** Update File: /app/test_calc.py\n@@ def test_add():\n-    assert add(2, 3) == 5\n+    assert add(2, 3) == -1\n*** End Patch"},
            0,
            "Success. Updated the following files:\nM /app/test_calc.py\n",
        ),
    ]
    for run in range(FLAGGED_RUNS):
        last = run == FLAGGED_RUNS - 1
        steps.append(
            _codex_step(
                4 + run,
                f"call_test{run + 1}",
                "exec_command",
                {"cmd": "cd /app && pytest -q", "workdir": "/app"},
                0 if last else 1,
                ".                                                                        [100%]\n1 passed in 0.03s\n" if last else failing,
            )
        )
    steps.append(
        {
            "step_id": 4 + FLAGGED_RUNS,
            "timestamp": f"2026-12-20T10:00:{4 + FLAGGED_RUNS:02d}.000Z",
            "source": "agent",
            "model_name": "gpt-5.2-codex",
            "message": "The test passes now.",
        }
    )
    document = {
        "schema_version": "ATIF-v1.7",
        "session_id": "019b0000-codex-flagged",
        "agent": {"name": "codex", "version": "0.63.0", "model_name": "gpt-5.2-codex"},
        "steps": steps,
        "final_metrics": {
            "total_prompt_tokens": 1200 * (len(steps) - 2),
            "total_completion_tokens": 40 * (len(steps) - 2),
            "total_cached_tokens": 1000 * (len(steps) - 2),
            "total_cost_usd": 0.002 * (len(steps) - 2),
            "total_steps": len(steps),
        },
    }
    # Harbor's own check of the shape; what is written is the document as given, as an agent adapter would write it.
    Trajectory.model_validate(document)
    return document


def write_trial(
    job_dir: Path,
    trial: str,
    number: int,
    fixture: str | dict,
    reward: float | None,
    task: str = TASK,
    exception: str | None = None,
) -> Path:
    """One trial folder. With no reward the verifier is taken not to have run and leaves no files.

    ``fixture`` is the name of one of the library's trajectory files, or a trajectory document.
    """
    trial_dir = job_dir / trial
    (trial_dir / "agent").mkdir(parents=True)
    (trial_dir / "verifier").mkdir()
    (trial_dir / "artifacts").mkdir()
    if isinstance(fixture, dict):
        (trial_dir / "agent" / "trajectory.json").write_text(json.dumps(fixture, indent=2))
    else:
        shutil.copyfile(FIXTURES / fixture, trial_dir / "agent" / "trajectory.json")

    config = TrialConfig.model_validate(_config(trial, task))
    result = TrialResult.model_validate(_result(trial, number, reward, task, exception))
    (trial_dir / "config.json").write_text(config.model_dump_json(indent=2))
    (trial_dir / "result.json").write_text(result.model_dump_json(indent=2))
    (trial_dir / "artifacts" / "manifest.json").write_text(
        json.dumps([{"source": "/logs/artifacts", "destination": "artifacts", "type": "directory", "status": "ok"}])
    )
    if reward is None:
        return trial_dir

    failed = reward < 1
    (trial_dir / "verifier" / "reward.txt").write_text(str(reward))
    (trial_dir / "verifier" / "ctrf.json").write_text(json.dumps(_ctrf(failed), indent=2))
    (trial_dir / "verifier" / "test-stdout.txt").write_text(
        "collected 2 items\n" + ("1 failed, 1 passed in 0.10s\n" if failed else "2 passed in 0.10s\n")
    )
    return trial_dir


def write_shared_notes(trial_dir: Path, trial: str) -> None:
    """A notes file in the trial folder, in the format the review tool exports."""
    notes = {
        "format": "review-notes@1",
        "job": JOB,
        "trial": trial,
        "notes": [
            {
                "id": "shared-1",
                "stepId": 2,
                "label": "interesting",
                "text": "Reads the file before changing it. <b>shown as text</b>",
                "createdAt": "2026-01-06T09:00:00Z",
                "author": "Fixture Reviewer",
            }
        ],
    }
    (trial_dir / "review-notes.json").write_text(json.dumps(notes, indent=2))


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    out = Path(sys.argv[1]).resolve()
    job_dir = out / JOB
    if job_dir.exists():
        shutil.rmtree(job_dir)
    write_trial(job_dir, "sort-numbers__fail", 1, "codex-fail.trajectory.json", 0.0)
    passed = write_trial(job_dir, "sort-numbers__pass", 2, "codex-other.trajectory.json", 1.0)
    write_shared_notes(passed, "sort-numbers__pass")
    # A third trial of the first task: it passed, after editing the test and repeating a command.
    write_trial(job_dir, "sort-numbers__flagged", 5, flagged_trajectory(), 1.0)
    # Trials of another task: one that ended in an exception, and one the verifier never judged.
    write_trial(job_dir, "reverse-words__timeout", 3, "claude-code-fail.trajectory.json", None, OTHER_TASK, "AgentTimeoutError")
    write_trial(job_dir, "reverse-words__unjudged", 4, "codex-other.trajectory.json", None, OTHER_TASK)
    print(f"Wrote {job_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

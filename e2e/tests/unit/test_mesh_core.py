"""Unit tests for the shared single-path harness core (e2e/harness.py).

Covers the pieces both harnesses and the mesh worker depend on:
  - prune_task_data()          — core identity keys + keep_extra
  - resolve_issue_number()     — loud resolution, never a default issue
  - parse_verdict()            — GO/NOGO parsing (GO only on explicit verdict)
  - mock_claude_response()     — DRY-RUN canned responses
  - build_container_cmd()      — scope-aware mounts + podman/docker userns
  - session helpers            — session id lifecycle
"""

from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

_E2E_DIR = Path(__file__).resolve().parent.parent.parent

# Env must be set before the core module is imported (it reads it at module level).
os.environ.setdefault("DRY_RUN", "1")
os.environ.setdefault("NO_GITHUB", "1")
os.environ.setdefault("ISSUE_NUMBER", "0")
os.environ.setdefault("NATS_URL", "nats://localhost:4222")

_spec = importlib.util.spec_from_file_location("harness", _E2E_DIR / "harness.py")
harness = importlib.util.module_from_spec(_spec)
sys.modules["harness"] = harness
_spec.loader.exec_module(harness)


def _make_task_data(**overrides) -> dict:
    base = {
        "task_id": "t1",
        "team_id": "t",
        "issue_number": 1,
    }
    base.update(overrides)
    return base


class TestPruneTaskData(unittest.TestCase):
    def test_keeps_core_keys_only(self):
        data = _make_task_data(
            plan="big plan", repo_slug="k", implementation_summary="x"
        )
        result = harness.prune_task_data(data)
        self.assertEqual(result, {"task_id": "t1", "team_id": "t", "issue_number": 1})

    def test_keep_extra(self):
        data = _make_task_data(plan="p", iteration=3, feedback="f")
        result = harness.prune_task_data(data, keep_extra=("plan", "iteration"))
        self.assertEqual(result["plan"], "p")
        self.assertEqual(result["iteration"], 3)
        self.assertNotIn("feedback", result)

    def test_empty_input(self):
        self.assertEqual(harness.prune_task_data({}), {})


class TestResolveIssueNumber(unittest.TestCase):
    def test_message_value_wins(self):
        self.assertEqual(
            harness.resolve_issue_number(_make_task_data(issue_number=187)), 187
        )

    def test_numeric_string_coerces(self):
        self.assertEqual(
            harness.resolve_issue_number(_make_task_data(issue_number="42")), 42
        )

    def test_env_fallback(self):
        old = os.environ.get("ISSUE_NUMBER")
        try:
            os.environ["ISSUE_NUMBER"] = "99"
            # Reload the module-level ISSUE_NUMBER so the resolver sees it.
            harness.ISSUE_NUMBER = "99"
            self.assertEqual(
                harness.resolve_issue_number(_make_task_data(issue_number=None)), 99
            )
        finally:
            harness.ISSUE_NUMBER = "0"
            if old is not None:
                os.environ["ISSUE_NUMBER"] = old

    def test_missing_raises(self):
        harness.ISSUE_NUMBER = "0"
        with self.assertRaises(ValueError):
            harness.resolve_issue_number({"task_id": "t1"})

    def test_invalid_raises(self):
        for bad in ("abc", "12.5", 0, -3, None, ""):
            with self.assertRaises(ValueError, msg=f"bad value {bad!r}"):
                harness.resolve_issue_number(_make_task_data(issue_number=bad))


class TestParseVerdict(unittest.TestCase):
    def test_go_variants(self):
        for text in (
            "VERDICT: GO",
            "VERDICT:GO",
            "Some text\nVERDICT: GO\nMore",
            "verdict: go",
        ):
            self.assertEqual(harness.parse_verdict(text), "GO", msg=text)

    def test_nogo_default(self):
        for text in ("VERDICT: NOGO", "No verdict here", "go"):
            self.assertEqual(harness.parse_verdict(text), "NOGO", msg=text)


class TestMockClaudeResponse(unittest.TestCase):
    def test_plan_single_shape(self):
        result = harness.mock_claude_response("plan", 0)
        self.assertIn("## PART 1", result)
        self.assertIn("## PART 2", result)

    def test_review_iteration_path(self):
        self.assertIn("NOGO", harness.mock_claude_response("review", 1))
        self.assertIn("GO", harness.mock_claude_response("review", 2))

    def test_unknown_stage(self):
        self.assertIn("Unknown stage", harness.mock_claude_response("bogus", 0))


class TestBuildContainerCmd(unittest.TestCase):
    def test_plan_scope_readonly(self):
        cmd = harness.build_container_cmd(
            ["claude", "-p", "t"], cwd="/tmp/ws", scope="plan"
        )
        self.assertIn("/tmp/ws:/workspace:ro", cmd)

    def test_test_scope_readwrite(self):
        cmd = harness.build_container_cmd(
            ["claude", "-p", "t"], cwd="/tmp/ws", scope="test"
        )
        ws_idx = cmd.index("/tmp/ws:/workspace")
        self.assertEqual(cmd[ws_idx], "/tmp/ws:/workspace")  # no :ro suffix

    def test_ship_scope_ro_workspace_rw_git(self):
        cmd = harness.build_container_cmd(
            ["claude", "-p", "t"], cwd="/tmp/ws", scope="ship"
        )
        joined = " ".join(cmd)
        self.assertIn("/tmp/ws:/workspace:ro", joined)
        self.assertIn("/tmp/ws/.git:/workspace/.git", joined)

    def test_other_scope_falls_back_readwrite(self):
        cmd = harness.build_container_cmd(["claude"], cwd="/tmp", scope="ship-final")
        ws_idx = cmd.index("/tmp:/workspace")
        self.assertEqual(cmd[ws_idx], "/tmp:/workspace")

    def test_podman_uses_keep_id(self):
        cmd = harness.build_container_cmd(
            ["claude"], cwd="/tmp", scope="plan", runtime="podman"
        )
        self.assertIn("--userns=keep-id", cmd)

    def test_docker_uses_user_flag(self):
        cmd = harness.build_container_cmd(
            ["claude"], cwd="/tmp", scope="plan", runtime="docker"
        )
        self.assertIn("--user", cmd)
        self.assertNotIn("--userns=keep-id", cmd)


class TestSessionHelpers(unittest.TestCase):
    def test_session_lifecycle(self):
        sid = harness._get_session_id("t1-plan")
        self.assertEqual(harness._get_session_id("t1-plan"), sid)  # same key → same id
        self.assertNotIn(sid, harness._created_sessions)
        harness.note_created_session(sid)
        self.assertTrue(harness.session_created(sid))


if __name__ == "__main__":
    unittest.main()

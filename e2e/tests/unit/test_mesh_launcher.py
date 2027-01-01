"""Unit tests for the M2 mesh launcher (e2e/mesh-launcher.py) and worker
(e2e/mesh-worker.py).

Covers pure/deterministic pieces: argument parsing, argv/env mapping, seed
payload shape, completion subject, and role/consumer wiring. No subprocess
or NATS is started.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

_E2E_DIR = Path(__file__).resolve().parent.parent.parent

os.environ.setdefault("DRY_RUN", "1")
os.environ.setdefault("NO_GITHUB", "1")
os.environ.setdefault("NATS_URL", "nats://127.0.0.1:1")


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


launcher = _load("mesh_launcher", _E2E_DIR / "mesh-launcher.py")
worker = _load("mesh_worker", _E2E_DIR / "mesh-worker.py")


class TestLauncherArgs(unittest.TestCase):
    def test_required_nats_url(self):
        with self.assertRaises(SystemExit):
            launcher.parse_args([])

    def test_defaults(self):
        args = launcher.parse_args(["--nats-url", "nats://127.0.0.1:4222"])
        self.assertEqual(args.nats_url, "nats://127.0.0.1:4222")
        self.assertIsNone(args.task_id)
        self.assertEqual(args.team_id, "ecosystem")
        self.assertEqual(args.stage_delay_ms, 1500)
        self.assertFalse(args.chaos)
        self.assertFalse(args.dry_run)

    def test_issue_number_flag(self):
        args = launcher.parse_args(["--nats-url", "nats://x", "--issue-number", "42"])
        self.assertEqual(args.issue_number, 42)


class TestIssueNumberResolution(unittest.TestCase):
    def test_flag_wins(self):
        args = launcher.parse_args(["--nats-url", "nats://x", "--issue-number", "187"])
        self.assertEqual(launcher.resolve_issue_number(args), 187)

    def test_missing_raises_system_exit(self):
        old = os.environ.pop("ISSUE_NUMBER", None)
        try:
            args = launcher.parse_args(["--nats-url", "nats://x"])
            with self.assertRaises(SystemExit):
                launcher.resolve_issue_number(args)
        finally:
            if old is not None:
                os.environ["ISSUE_NUMBER"] = old

    def test_env_fallback(self):
        old = os.environ.get("ISSUE_NUMBER")
        try:
            os.environ["ISSUE_NUMBER"] = "77"
            args = launcher.parse_args(["--nats-url", "nats://x"])
            self.assertEqual(launcher.resolve_issue_number(args), 77)
        finally:
            if old is None:
                os.environ.pop("ISSUE_NUMBER", None)
            else:
                os.environ["ISSUE_NUMBER"] = old

    def test_invalid_raises(self):
        import types

        args = types.SimpleNamespace(nats_url="nats://x", issue_number="abc")
        with self.assertRaises(SystemExit):
            launcher.resolve_issue_number(args)

    def test_zero_or_negative_raises(self):
        import types

        args = types.SimpleNamespace(nats_url="nats://x", issue_number=0)
        with self.assertRaises(SystemExit):
            launcher.resolve_issue_number(args)


class TestWorkerMapping(unittest.TestCase):
    def test_argv_shape(self):
        argv = launcher.build_worker_argv("test", "nats://127.0.0.1:4222", 1500)
        self.assertEqual(argv[0], launcher.PYTHON)
        self.assertEqual(argv[2], "--role")
        self.assertEqual(argv[3], "test")
        self.assertEqual(argv[4], "--nats-url")
        self.assertEqual(argv[5], "nats://127.0.0.1:4222")
        self.assertEqual(argv[6], "--stage-delay-ms")
        self.assertEqual(argv[7], "1500")

    def test_env_forces_dry_run_and_no_github(self):
        env = launcher.build_worker_env(
            {"DRY_RUN": "0", "NO_GITHUB": "0"}, "plan", dry_run=True
        )
        self.assertEqual(env["DRY_RUN"], "1")
        self.assertEqual(env["NO_GITHUB"], "1")

    def test_chaos_delay_only_on_test_role(self):
        env = launcher.build_worker_env({}, "test", dry_run=True, chaos_delay_ms=1500)
        self.assertEqual(env["MESH_STAGE_DELAY_MS"], "1500")
        env = launcher.build_worker_env({}, "plan", dry_run=True, chaos_delay_ms=1500)
        self.assertEqual(env["MESH_STAGE_DELAY_MS"], "0")

    def test_seed_payload_shape(self):
        seed = launcher.seed_payload("t1", "ecosystem", 42, "subject", "desc")
        self.assertEqual(seed["task_id"], "t1")
        self.assertEqual(seed["team_id"], "ecosystem")
        self.assertEqual(seed["issue_number"], 42)
        self.assertEqual(seed["subject"], "subject")
        self.assertEqual(seed["description"], "desc")

    def test_completion_subject(self):
        self.assertEqual(
            launcher.completion_subject("ecosystem", "t1"),
            "hi.tasks.ecosystem.t1.completed",
        )


class TestWorkerMappingAndArgs(unittest.TestCase):
    def test_roles_complete(self):
        self.assertEqual(
            sorted(worker.ROLE_STAGES),
            ["implement", "plan", "review", "ship", "test"],
        )

    def test_consumers_cover_exactly_the_role_set(self):
        self.assertEqual(sorted(worker.ROLE_CONSUMERS), sorted(worker.ROLE_STAGES))

    def test_consumer_names_are_unique(self):
        names = set(n for n, _ in worker.ROLE_CONSUMERS.values())
        self.assertEqual(len(names), 5)

    def test_subjects_match_single_harness_filters(self):
        self.assertEqual(worker.ROLE_CONSUMERS["plan"][1], "hi.myrmidon.claude.plan.*")
        self.assertEqual(worker.ROLE_CONSUMERS["test"][1], "hi.myrmidon.claude.test.*")
        self.assertEqual(
            worker.ROLE_CONSUMERS["implement"][1], "hi.myrmidon.claude.implement.*"
        )
        self.assertEqual(
            worker.ROLE_CONSUMERS["review"][1], "hi.myrmidon.claude.review.*"
        )
        self.assertEqual(worker.ROLE_CONSUMERS["ship"][1], "hi.myrmidon.claude.ship.*")

    def test_parse_args_requires_role_and_nats_url(self):
        with self.assertRaises(SystemExit):
            worker.parse_args(["--nats-url", "nats://x"])

    def test_parse_args_role_choices(self):
        with self.assertRaises(SystemExit):
            worker.parse_args(["--role", "bogus", "--nats-url", "nats://x"])

    def test_parse_args_defaults(self):
        args = worker.parse_args(["--role", "plan", "--nats-url", "nats://x"])
        self.assertEqual(args.role, "plan")
        self.assertEqual(args.nats_url, "nats://x")
        self.assertEqual(args.stage_delay_ms, 0)


if __name__ == "__main__":
    unittest.main()

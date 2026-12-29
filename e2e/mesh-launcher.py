#!/usr/bin/env python3
"""Odysseus M2 — single-host multi-process mesh launcher.

Spawns one worker process per role (plan / test / implement / review / ship)
against a local NATS server in DRY_RUN mode, publishes the seed message, waits
for the task.completed event, and — in --chaos mode — kills the test-role
worker mid-stage to prove the ladder recovers (restart = re-run holds across
processes).

This is the Odysseus-side M2 scaffold: it exercises the M2 exit criterion
("killing any worker mid-stage is recovered correctly by the seeder (restart =
re-run holds across processes)") without wiring the Hephaestus mesh-worker
library (deferred to M1 / a separate issue).

Usage:
    DRY_RUN=1 NO_GITHUB=1 python3 e2e/mesh-launcher.py \
        --nats-url nats://127.0.0.1:4222 \
        --issue-number <n>

    # Chaos proof (kills the test-role worker mid-stage):
    DRY_RUN=1 NO_GITHUB=1 python3 e2e/mesh-launcher.py \
        --nats-url nats://127.0.0.1:4222 \
        --issue-number <n> --chaos

Env (inherited, passed through to workers): DRY_RUN, NO_GITHUB, REPO,
WORKING_DIR, MAX_ITERATIONS, CONTAINER_RUNTIME, CONTAINER_IMAGE.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

_E2E_DIR = Path(__file__).resolve().parent
PYTHON = sys.executable
WORKER_PATH = _E2E_DIR / "mesh-worker.py"

ROLES = ["plan", "test", "implement", "review", "ship"]
TASK_STREAMS = "homeric-tasks"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Odysseus M2 mesh launcher — spawn one worker per role.",
    )
    parser.add_argument("--nats-url", required=True, help="NATS server URL.")
    parser.add_argument(
        "--task-id", default=None, help="Task id (default: m2-<ts>-<rand>)."
    )
    parser.add_argument(
        "--team-id", default="ecosystem", help="Team id (default: ecosystem)."
    )
    parser.add_argument(
        "--issue-number",
        type=int,
        default=None,
        help="GitHub issue to solve (required unless ISSUE_NUMBER is set).",
    )
    parser.add_argument(
        "--subject", default="Odysseus M2 mesh dry-run", help="Seed task subject."
    )
    parser.add_argument("--description", default="", help="Seed task description.")
    parser.add_argument(
        "--dry-run", action="store_true", help="Force DRY_RUN=1 in the workers."
    )
    parser.add_argument(
        "--chaos",
        action="store_true",
        help="SIGKILL the test-role worker mid-stage and respawn it.",
    )
    parser.add_argument(
        "--stage-delay-ms",
        type=int,
        default=1500,
        help="In-flight delay (ms) for the test-role worker in chaos mode (default: 1500).",
    )
    parser.add_argument(
        "--kill-after-seconds",
        type=float,
        default=0.6,
        help="Wait this long after seed publish before SIGKILL (default: 0.6).",
    )
    parser.add_argument(
        "--ready-timeout",
        type=float,
        default=30.0,
        help="Max seconds to wait for READY lines (default: 30).",
    )
    parser.add_argument(
        "--completion-timeout",
        type=float,
        default=120.0,
        help="Max seconds to wait for task.completed (default: 120).",
    )
    return parser.parse_args(argv)


def resolve_issue_number(args: argparse.Namespace) -> int:
    """Required at startup, loudly — the workers ack or drop a malformed task."""
    for source in (args.issue_number, os.environ.get("ISSUE_NUMBER") or None):
        if source is None or source == "":
            continue
        try:
            value = int(source)
        except (TypeError, ValueError):
            raise SystemExit(
                "issue_number invalid: provide --issue-number or ISSUE_NUMBER "
                f"with a positive integer, got {source!r}"
            ) from None
        if value > 0:
            return value
    raise SystemExit(
        "issue_number missing: pass --issue-number or set ISSUE_NUMBER "
        "(no default is assumed — issue #187)"
    )


def build_worker_argv(
    role: str,
    nats_url: str,
    stage_delay_ms: int = 0,
) -> list[str]:
    """argv for one worker process."""
    return [
        PYTHON,
        str(WORKER_PATH),
        "--role",
        role,
        "--nats-url",
        nats_url,
        "--stage-delay-ms",
        str(stage_delay_ms),
    ]


def build_worker_env(
    base_env: dict,
    role: str,
    dry_run: bool,
    chaos_delay_ms: int = 0,
) -> dict:
    """Per-worker env: base env + DRY_RUN + chaos delay for the test role only."""
    env = dict(base_env)
    env["DRY_RUN"] = "1" if dry_run else "0"
    env["NO_GITHUB"] = "1"  # the ladder posts no GitHub comments in DRY_RUN
    env["MESH_STAGE_DELAY_MS"] = (
        str(chaos_delay_ms) if (role == "test" and chaos_delay_ms) else "0"
    )
    return env


def seed_payload(
    task_id: str, team_id: str, issue_number: int, subject: str, description: str
) -> dict:
    return {
        "task_id": task_id,
        "team_id": team_id,
        "issue_number": issue_number,
        "subject": subject,
        "description": description,
    }


def completion_subject(team_id: str, task_id: str) -> str:
    return f"hi.tasks.{team_id}.{task_id}.completed"


def default_task_id() -> str:
    return f"m2-{int(time.time())}-{uuid.uuid4().hex[:8]}"


def banner(args: argparse.Namespace, issue_number: int, task_id: str) -> list[str]:
    return [
        "",
        "╔══════════════════════════════════════════════════════╗",
        "║  Odysseus M2 — single-host multi-process mesh        ║",
        "╠══════════════════════════════════════════════════════╣",
        f"║  NATS: {args.nats_url}",
        f"║  Mode: {'DRY-RUN' if args.dry_run else 'LIVE'} | GitHub: DISABLED",
        f"║  Chaos: {'ENABLED (test-role kill)' if args.chaos else 'disabled'}",
        f"║  Roles: {', '.join(ROLES)}",
        f"║  Task: {task_id} (issue #{issue_number})",
        "╚══════════════════════════════════════════════════════╝",
        "",
    ]


# ─── Worker process management ─────────────────────────────────────────────


class WorkerProc:
    """One role's worker process + a background thread draining its stdout."""

    def __init__(self, role: str, argv: list[str], env: dict, on_line=None):
        self.role = role
        self.argv = argv
        self.env = env
        self.on_line = on_line
        self._ready_lines: list[str] = []
        self._ready_lock = threading.Lock()
        self._ready_event = threading.Event()
        self.proc = subprocess.Popen(
            argv,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        self._reader = threading.Thread(target=self._drain, daemon=True)
        self._reader.start()

    def _drain(self) -> None:
        try:
            for line in self.proc.stdout:
                line = line.rstrip("\n")
                with self._ready_lock:
                    self._ready_lines.append(line)
                if line.startswith("READY ") and not self._ready_event.is_set():
                    self._ready_event.set()
                if self.on_line is not None and line.strip():
                    self.on_line(line)
        except (ValueError, OSError):
            # stdout closed or a line is unreadable — drain stops, remaining
            # workers are terminated in the caller's finally.
            pass

    def wait(self, timeout: float | None = None) -> int:
        return self.proc.wait(timeout=timeout)

    def kill(self) -> int:
        self.proc.kill()
        return self.proc.wait(timeout=15)

    def is_ready(self, timeout: float) -> bool:
        return self._ready_event.wait(timeout=timeout)

    def ready_line(self) -> str:
        with self._ready_lock:
            for line in self._ready_lines:
                if line.startswith("READY "):
                    return line
        return ""

    def terminate(self) -> int:
        self.proc.send_signal(signal.SIGTERM)
        try:
            return self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            return self.proc.wait(timeout=15)

    def running(self) -> bool:
        return self.proc.poll() is None


# ─── Launcher orchestration ─────────────────────────────────────────────────


async def _wait_completion(nats_url: str, subject: str, timeout: float) -> dict | None:
    """Ephemeral pull consumer — wait for the task.completed event."""
    import json

    import nats as nats_mod

    nc = await nats_mod.connect(nats_url, drain_timeout=5)
    try:
        js = nc.jetstream()
        sub = await js.pull_subscribe(subject, stream=TASK_STREAMS)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                msgs = await sub.fetch(batch=1, timeout=1)
            except Exception:
                continue
            for msg in msgs:
                try:
                    payload = json.loads(msg.data.decode())
                except Exception:
                    continue
                try:
                    await msg.ack()
                except Exception:
                    # Best-effort ack: the completion is already being read;
                    # an ack failure must not abort the wait.
                    pass
                return payload
        return None
    finally:
        try:
            await nc.drain()
        except nats_mod.errors.DrainTimeoutError:
            # Drain is best-effort (connect configured drain_timeout=5): a
            # slow drain must not abort the caller.
            pass


async def _publish_seed(nats_url: str, seed: dict) -> None:
    import json

    import nats as nats_mod

    nc = await nats_mod.connect(nats_url, drain_timeout=5)
    try:
        js = nc.jetstream()
        payload = json.dumps(seed).encode()
        await js.publish(f"hi.myrmidon.claude.plan.{seed.get('task_id')}", payload)
    finally:
        try:
            await nc.drain()
        except nats_mod.errors.DrainTimeoutError:
            # Drain is best-effort — the seed is already published, so a
            # slow drain must not mask a successful seed.
            pass


def run(args: argparse.Namespace) -> int:
    issue_number = resolve_issue_number(args)
    task_id = args.task_id or default_task_id()

    child_props: dict[str, WorkerProc] = {}

    def on_line(role: str, line: str) -> None:
        # Prefix worker output so the launcher log stays readable.
        if line.startswith("READY "):
            return  # the READY line is a handshake signal, not a log line
        print(f"[{role}] {line}", flush=True)

    for role in ROLES:
        env = build_worker_env(
            os.environ,
            role,
            dry_run=args.dry_run,
            chaos_delay_ms=args.stage_delay_ms if args.chaos and role == "test" else 0,
        )
        worker = WorkerProc(
            role,
            build_worker_argv(
                role,
                args.nats_url,
                args.stage_delay_ms if args.chaos and role == "test" else 0,
            ),
            env,
            on_line=lambda line, _r=role: on_line(_r, line),
        )
        child_props[role] = worker

    try:
        # Wait for every role's READY line.
        not_ready = []
        for role, worker in child_props.items():
            if not worker.is_ready(timeout=args.ready_timeout):
                not_ready.append(role)
            else:
                print(f"[{role}] READY")
        if not_ready:
            print(
                f"FAILED: workers did not become ready: {', '.join(not_ready)}",
                file=sys.stderr,
            )
            return 1

        # Print the banner.
        for line in banner(args, issue_number, task_id):
            print(line)

        # Publish the seed after all workers are READY.
        seed = seed_payload(
            task_id, args.team_id, issue_number, args.subject, args.description
        )
        asyncio.run(_publish_seed(args.nats_url, seed))
        print(f"Seeded plan trigger (task_id={task_id}, issue #{issue_number})")

        kill_evidence = ""

        if args.chaos:
            time.sleep(args.kill_after_seconds)
            test_worker = child_props["test"]
            if test_worker.running():
                print("Chaos: SIGKILLing test-role worker mid-stage...")
                result = test_worker.kill()
                kill_evidence = f"returncode={result}"
                print(f"  killed test-role worker ({kill_evidence})")
                if result != -signal.SIGKILL:
                    print(
                        f"FAILED: expected SIGKILL returncode -9, got {result}",
                        file=sys.stderr,
                    )
                    return 1
                # Respawn a replacement test-role worker (no delay).
                replacement_env = build_worker_env(
                    os.environ, "test", dry_run=args.dry_run, chaos_delay_ms=0
                )
                replacement = WorkerProc(
                    "test",
                    build_worker_argv("test", args.nats_url, 0),
                    replacement_env,
                    on_line=lambda line: on_line("test", line),
                )
                if not replacement.is_ready(timeout=args.ready_timeout):
                    print(
                        "FAILED: replacement test-role worker not ready",
                        file=sys.stderr,
                    )
                    return 1
                print("  replacement test-role worker READY (re-delivery in flight)")
                child_props["test"] = replacement
                time.sleep(0.5)  # keep the kill evidence window in the log
            else:
                print(
                    "FAILED: test-role worker exited before chaos kill", file=sys.stderr
                )
                return 1

        # Wait for the completion event.
        print("Waiting for task.completed ...")
        completed = asyncio.run(
            _wait_completion(
                args.nats_url,
                completion_subject(args.team_id, task_id),
                args.completion_timeout,
            )
        )
        if completed is None:
            print(
                f"FAILED: no task.completed within {args.completion_timeout:.0f}s",
                file=sys.stderr,
            )
            return 1

        print(
            f"Completed: {completed.get('event', '?')} "
            f"(task_id={completed.get('data', {}).get('task_id', '?')})"
        )
        if args.chaos:
            print(f"Chaos evidence: {kill_evidence}")
            print(
                "Chaos: test-role worker killed mid-stage and ladder completed — RESTART = RE-RUN holds"
            )
        return 0

    finally:
        for worker in child_props.values():
            if worker.running():
                worker.terminate()


def main() -> int:
    args = parse_args()
    try:
        return run(args)
    finally:
        # cleanup guard: nothing — workers are terminated in run()'s finally.
        pass


if __name__ == "__main__":
    sys.exit(main())

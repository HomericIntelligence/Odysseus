#!/usr/bin/env python3
"""Odysseus M2 — single-role NATS worker process.

One process per role (plan / test / implement / review / ship). Each process
loads the shared core (e2e/harness.py), subscribes to ONE stage consumer with a
durable ``mesh-worker-<role>`` name, and runs the same stage handlers the
legacy harnesses run — the stage set is identical to claude-myrmidon.py; only
the process layout differs (one process per role instead of one process that
runs all five stages).

The worker is DRY_RUN-able and issue-driven, and is meant to be spawned by
e2e/mesh-launcher.py. It prints a single READY line to stdout once its
consumer is registered, then polls until SIGINT/SIGTERM (installed by
harness.poll_consumers) flips the loop, and drains the NATS connection.

Config is read from the environment at import time (same names as the shared
harnesses): NATS_URL, REPO, WORKING_DIR, MAX_ITERATIONS, ISSUE_NUMBER,
DRY_RUN, NO_GITHUB. One extra knob:

    MESH_STAGE_DELAY_MS — delay every handler invocation by this many
        milliseconds. Used by the launcher's chaos mode to hold the worker
        mid-stage long enough for a SIGKILL to land inside the stage.

Usage:
    python3 e2e/mesh-worker.py --role test --nats-url nats://127.0.0.1:4222
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

_E2E_DIR = Path(__file__).resolve().parent
if str(_E2E_DIR) not in sys.path:
    sys.path.insert(0, str(_E2E_DIR))

import harness  # noqa: E402

ROLE_STAGES = {
    "plan": harness.stage_plan,
    "test": harness.stage_test,
    "implement": harness.stage_implement,
    "review": harness.stage_review,
    "ship": harness.stage_ship,
}

# Consumer name + subject filter per role — the same filters the single-repo
# harness registers (hi.myrmidon.claude.* and per-stage filters), one consumer
# per process.
ROLE_CONSUMERS = {
    "plan": ("mesh-worker-plan", "hi.myrmidon.claude.plan.*"),
    "test": ("mesh-worker-test", "hi.myrmidon.claude.test.*"),
    "implement": ("mesh-worker-implement", "hi.myrmidon.claude.implement.*"),
    "review": ("mesh-worker-review", "hi.myrmidon.claude.review.*"),
    "ship": ("mesh-worker-ship", "hi.myrmidon.claude.ship.*"),
}


def _default_stage_delay_ms() -> int:
    """Read MESH_STAGE_DELAY_MS; fail loudly (not with a raw ValueError) on a
    malformed value."""
    raw = os.environ.get("MESH_STAGE_DELAY_MS", "0")
    try:
        delay = int(raw)
    except ValueError:
        raise SystemExit(
            f"MESH_STAGE_DELAY_MS must be a non-negative integer, got {raw!r}"
        ) from None
    if delay < 0:
        raise SystemExit(
            f"MESH_STAGE_DELAY_MS must be a non-negative integer, got {raw!r}"
        )
    return delay


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Odysseus M2 mesh worker — one process per role.",
    )
    parser.add_argument(
        "--role",
        required=True,
        choices=sorted(ROLE_STAGES),
        help="Single role this process serves (plan/test/implement/review/ship).",
    )
    parser.add_argument(
        "--nats-url",
        required=True,
        help="NATS server URL (e.g. nats://127.0.0.1:4222).",
    )
    parser.add_argument(
        "--stage-delay-ms",
        type=int,
        default=_default_stage_delay_ms(),
        help="Delay every stage handler by this many milliseconds (chaos window; default from MESH_STAGE_DELAY_MS env).",
    )
    return parser.parse_args(argv)


# Capture the core function before binding — the wrapper must call the core,
# never the rebound global (which would recurse).
_core_invoke_claude = harness.invoke_claude


def _legacy_invoke_claude(prompt: str, **kwargs) -> str:
    """Bind the legacy single-repo invocation shape over the shared core.

    The mesh worker is one process per stage of the same pipeline the legacy
    single-repo harness runs — the same binary, mounts, and flags. In DRY_RUN
    none of this is exercised (the mock is used), but live operation keeps the
    harness shape.
    """
    return _core_invoke_claude(
        prompt,
        binary="claude-host",
        permission_mode="dangerousSkip",
        fixed_tools=True,
        standalone=True,
        chmod_readable=True,
        userns_keep_id=True,
        session_tracking=False,
        timeout=1800,
        **kwargs,
    )


async def run_worker(args: argparse.Namespace) -> None:
    import nats as nats_mod

    role = args.role
    delay_ms = args.stage_delay_ms

    # Bind the legacy single-repo shape — the worker replaces the single-repo
    # harness's one process with one process per role.
    harness.invoke_claude = _legacy_invoke_claude

    nc = await nats_mod.connect(args.nats_url, drain_timeout=5)
    js = nc.jetstream()
    harness.log("main", f"[{role}] Connected to NATS at {args.nats_url}")

    await harness.ensure_streams(js)

    consumer_name, subject = ROLE_CONSUMERS[role]
    sub = await js.pull_subscribe(
        subject,
        durable=consumer_name,
        stream=harness.STREAM_NAME,
    )
    harness.log("main", f"[{role}] Subscribed: {consumer_name} → {subject}")

    base_handler = ROLE_STAGES[role]

    async def handler(data: dict, js_stream):
        if delay_ms:
            harness.log(
                "main", f"[{role}] chaos window: delaying {delay_ms}ms mid-stage"
            )
            await asyncio.sleep(delay_ms / 1000)
        return await base_handler(data, js_stream)

    # The READY line is the launcher's readiness signal — print it after the
    # consumer is registered and streams are ensured so the launcher never
    # seeds before the workers can actually consume.
    print(f"READY {role}", flush=True)

    await harness.poll_consumers(
        {consumer_name: (sub, handler)},
        js,
        lambda stage, msg: print(f"{stage}: {msg}", flush=True),
    )

    harness.log("main", "Shutting down")
    try:
        await nc.drain()
    except nats_mod.errors.DrainTimeoutError:
        # Bounded best-effort drain (connect configured drain_timeout=5):
        # a slow drain must not hang shutdown — the launcher SIGKILLs workers
        # that outlive the SIGTERM window anyway. Other unexpected errors
        # propagate — silence hides real failures.
        pass


def main() -> int:
    args = parse_args()
    try:
        asyncio.run(run_worker(args))
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())

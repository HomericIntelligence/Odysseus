#!/usr/bin/env python3
"""Claude Code Myrmidon — Multi-stage NATS worker using Claude CLI.

Single-repo harness. Thin CLI over the shared single-path core (e2e/harness.py):
  1. PLANNER    — reads issue + codebase, produces plan + acceptance criteria
  2. TESTER     — writes validation test script from plan criteria
  3. IMPLEMENTER — writes the deliverable (code, docs, etc.)
  4. REVIEWER   — reviews against fixed criteria, GO/NOGO verdict
  5. SHIPPER    — commits, creates PR, publishes completion

Stages 2-4 loop (max 5 iterations) until reviewer gives GO.
All progress is posted as GitHub issue comments.
All events flow through NATS for observability.

Usage:
    NATS_URL=nats://localhost:4222 python3 e2e/claude-myrmidon.py

Environment:
    NATS_URL        NATS server URL (default: nats://localhost:4222)
    REPO            GitHub repo (default: HomericIntelligence/Odysseus)
    WORKING_DIR     Working directory for claude invocations (default: cwd)
    MAX_ITERATIONS  Max review loop iterations (default: 5)
    ISSUE_NUMBER    Target GitHub issue number used when the task message omits
                    issue_number. If neither the message nor this var supplies a
                    positive integer, the stage fails loudly — no default issue
                    is ever assumed (issue #187).
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import harness  # noqa: E402


# Capture the core function before binding — the wrapper must call the core,
# never the rebound global (which would recurse).
_core_invoke_claude = harness.invoke_claude


def _legacy_invoke_claude(prompt: str, **kwargs) -> str:
    """Bind the legacy single-repo invocation shape over the shared core.

    Fixed tools for every stage, claude-host binary on a standalone mount,
    o+r chmod for the agent user, unconditional keep-id, --dangerously-skip-
    permissions, 30-minute timeout, and no session tracking (each container
    stage is ephemeral and the standalone binary's session store keys by the
    host working directory path, which differs from the container's /workspace).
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


harness.invoke_claude = _legacy_invoke_claude

_STAGE_SUBJECTS = [
    ("claude-planner", "hi.myrmidon.claude.plan.*", harness.stage_plan),
    ("claude-tester", "hi.myrmidon.claude.test.*", harness.stage_test),
    ("claude-implementer", "hi.myrmidon.claude.implement.*", harness.stage_implement),
    ("claude-reviewer", "hi.myrmidon.claude.review.*", harness.stage_review),
    ("claude-shipper", "hi.myrmidon.claude.ship.*", harness.stage_ship),
]


def _banner_lines():
    return [
        "",
        f"{harness.BOLD}╔══════════════════════════════════════════════════════╗{harness.NC}",
        f"{harness.BOLD}║  Claude Myrmidon — Multi-Stage Pipeline Worker       ║{harness.NC}",
        f"{harness.BOLD}╠══════════════════════════════════════════════════════╣{harness.NC}",
        f"{harness.BOLD}║{harness.NC}  NATS: {harness.NATS_URL}",
        f"{harness.BOLD}║{harness.NC}  Mode: {'DRY-RUN' if harness.DRY_RUN else 'LIVE'} | GitHub: {'DISABLED' if harness.NO_GITHUB else 'ENABLED'}",
        f"{harness.BOLD}║{harness.NC}  Container: {harness.CLAUDE_IMAGE} via {harness.CONTAINER_RUNTIME}",
        f"{harness.BOLD}║{harness.NC}  Workspace: {harness.WORKING_DIR} → {harness.CONTAINER_WORKSPACE}",
        f"{harness.BOLD}║{harness.NC}  Stages: plan → test → implement → review → ship",
        f"{harness.BOLD}║{harness.NC}  Max iterations: {harness.MAX_ITERATIONS}",
        f"{harness.BOLD}╚══════════════════════════════════════════════════════╝{harness.NC}",
        "",
    ]


async def main():
    await harness.run_harness(
        _STAGE_SUBJECTS,
        banner=_banner_lines(),
        log_fn=harness.log,
    )


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)

#!/usr/bin/env python3
"""Shared single-path core for the Odysseus e2e harness.

One importable module behind EVERY harness shape:

- ``claude-myrmidon.py``     — single-repo, single-process CLI
- ``claude-myrmidon-multi.py`` — multi-repo, single-process CLI
- ``mesh-worker.py``        — one process per role (M2)

The two harnesses are thin CLIs over this module. The stage handlers below are
the single Odysseus-side execution path: plan → test → implement → review
→ ship, with the review → test loopback, driven by one NATS transport. They
are DRY_RUN-able and issue-driven.

Config is read from the environment at import time. Set env vars BEFORE
importing this module (the harnesses and mesh worker do this). Values that
were malformed at import time are deferred to the lazy validators so a bad
``ISSUE_NUMBER`` never crashes the process at import (issues #187, #325).
"""

from __future__ import annotations

import asyncio
import glob
import json
import os
import resource
import signal
import stat
import subprocess
import uuid
from datetime import datetime, timezone

# ─── Configuration ───────────────────────────────────────────────────────────
NATS_URL = os.environ.get("NATS_URL", "nats://localhost:4222")
REPO = os.environ.get("REPO", "HomericIntelligence/Odysseus")
WORKING_DIR = os.environ.get("WORKING_DIR", os.getcwd())
MAX_ITERATIONS = int(os.environ.get("MAX_ITERATIONS", "5"))
# Raw, un-coerced on purpose: a malformed value must NOT crash the worker at
# import — coercion + validation happen lazily in resolve_issue_number()
# (issues #187, #325).
ISSUE_NUMBER = os.environ.get("ISSUE_NUMBER", "")  # "" = read from task payload
DRY_RUN = os.environ.get("DRY_RUN", "0") == "1"
NO_GITHUB = os.environ.get("NO_GITHUB", "0") == "1"

# Container configuration — claude CLI always runs inside the achaean-claude vessel
CLAUDE_IMAGE = os.environ.get("CLAUDE_IMAGE", "achaean-claude:latest")
CONTAINER_WORKSPACE = "/workspace"
CONTAINER_RUNTIME = os.environ.get("CONTAINER_RUNTIME", "podman")

STREAM_NAME = "homeric-myrmidon"
LOG_SUBJECT = "hi.logs.myrmidon.claude"

# The multi-repo harness sets this True at import time so stages resume the
# same session across iterations (the single-repo path and the mesh worker
# leave it False — no --resume, matching the legacy single harness).
SESSION_TRACKING = os.environ.get("SESSION_TRACKING", "0") == "1"

# ─── ANSI Colors ─────────────────────────────────────────────────────────────
BOLD = "\033[1m"
DIM = "\033[2m"
GREEN = "\033[0;32m"
YELLOW = "\033[1;33m"
RED = "\033[0;31m"
CYAN = "\033[0;36m"
BLUE = "\033[0;34m"
MAGENTA = "\033[0;35m"
NC = "\033[0m"

STAGE_COLORS = {
    "plan": CYAN,
    "test": YELLOW,
    "implement": GREEN,
    "review": MAGENTA,
    "ship": BLUE,
    "ship-final": BLUE,
}

# Allowed tools per scope. plan/review are read-only; test/implement write;
# ship is bash-only (git + gh from the host-side wrapper).
COMMAND_REQUIRED = "Read,Glob,Grep,Bash"
COMMAND_WRITER = "Bash,Read,Write,Edit,Glob,Grep"
SCOPE_TOOLS = {
    "plan": COMMAND_REQUIRED,
    "review": COMMAND_REQUIRED,
    "test": COMMAND_WRITER,
    "implement": COMMAND_WRITER,
    "ship": "Bash",
}


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%FT%TZ")


def log(stage: str, msg: str) -> None:
    color = STAGE_COLORS.get(stage, NC)
    ts = datetime.now(timezone.utc).strftime("%H:%M:%S")
    print(f"{DIM}{ts}{NC} {color}{BOLD}[{stage.upper()}]{NC} {msg}", flush=True)


def log_memory(stage: str) -> None:
    """Log current RSS memory usage."""
    rss_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss_mb = rss_kb / 1024
    log(stage, f"Memory: {rss_mb:.1f} MB RSS")


# ─── Core Keys (for message pruning) ─────────────────────────────────────────
_CORE_KEYS = {"task_id", "team_id", "subject", "description", "issue_number"}


def prune_task_data(task_data: dict, keep_extra: tuple = ()) -> dict:
    """Strip accumulated stage outputs, keeping only core identity + specified extras."""
    allowed = _CORE_KEYS | set(keep_extra)
    return {k: v for k, v in task_data.items() if k in allowed}


def resolve_issue_number(task_data: dict) -> int:
    """Resolve the target GitHub issue number, failing loudly when absent.

    Resolution order: the task message's ``issue_number`` field, then the
    ``ISSUE_NUMBER`` env var. There is NO silent default — a missing or invalid
    value raises ValueError so a malformed task never targets an unrelated
    issue (see issue #187, POLA).
    """
    for source in (task_data.get("issue_number"), ISSUE_NUMBER or None):
        if source is None or source == "":
            continue
        try:
            value = int(source)
        except (TypeError, ValueError):
            raise ValueError(
                f"issue_number is not a valid integer: {source!r}"
            ) from None
        if value > 0:
            return value
    raise ValueError(
        "issue_number missing: provide it in the task message or set the "
        "ISSUE_NUMBER environment variable (no default is assumed)"
    )


def parse_verdict(result: str) -> str:
    """Parse the reviewer's verdict. Returns "GO" or "NOGO" (the safe default)."""
    if "VERDICT: GO" in result.upper() or "VERDICT:GO" in result.upper():
        return "GO"
    return "NOGO"


# ─── Session ID Management ───────────────────────────────────────────────────
# Keyed by the full string (e.g. "{task_id}-{stage}" or
# "{task_id}-{repo_slug}-{stage}"); the single-repo path leaves sessions
# untracked.
_session_ids: dict[str, str] = {}
_created_sessions: set[str] = set()  # session ids that have actually been started


def _get_session_id(key: str) -> str:
    """Get or create a deterministic session ID for a key."""
    if key not in _session_ids:
        _session_ids[key] = str(uuid.uuid4())
    return _session_ids[key]


def note_created_session(session_id: str) -> None:
    _created_sessions.add(session_id)


def session_created(session_id: str) -> bool:
    return session_id in _created_sessions


# ─── Mock Responses for Dry-Run ──────────────────────────────────────────────


def mock_claude_response(stage: str, iteration: int = 0, repo_slug: str = "") -> str:
    """Return canned responses for dry-run mode (single-repo shape)."""
    if stage == "plan":
        if repo_slug:
            return (
                f"## PART 1 — Plan\n### Repo: {repo_slug}\n"
                f"- Apply the issue's goal to the {repo_slug} repo.\n\n"
                "## PART 2 — Acceptance Criteria\n"
                f"### {repo_slug} Criteria\n1. The repo satisfies its portion of the issue goal\n"
                "2. Changes follow existing repo conventions"
            )
        return """# Implementation Plan

## PART 1 — Plan

### ADR-007: Symlinks Over Submodules

**Context:** The Odysseus meta-repo uses git submodules defined in .gitmodules,
but several paths are symlinks to local directories instead of real gitlinks.

**Decision:** Document why symlinks were chosen over standard submodule checkouts.

**Consequences:**
- CI/CD must handle symlink resolution
- Onboarding requires understanding the symlink layout
- Disaster recovery needs symlink recreation steps

## PART 2 — Acceptance Criteria

1. File exists at docs/adr/007-symlinks-over-submodules.md
2. Status field is "Accepted"
3. Context section explains the symlink vs submodule situation
4. Decision section documents the rationale
5. Consequences section covers CI/CD, onboarding, disaster recovery
6. Format matches existing ADRs (001-006)
7. Factually accurate submodule count and paths"""

    elif stage == "test":
        return """#!/usr/bin/env bash
set -euo pipefail
echo "DRY-RUN: all acceptance criteria checks pass"
exit 0"""

    elif stage == "implement":
        return "No-op: docs/adr/007-symlinks-over-submodules.md would be written here.\nSummary: [dry-run] File creation skipped."

    elif stage == "review":
        if iteration <= 1:
            return """Review of docs/adr/007-symlinks-over-submodules.md:

1. PASS: File exists at correct path
2. PASS: Status field present
3. FAIL: Context section missing detail on symlink count
4. PASS: Decision section documents rationale
5. PASS: Consequences cover CI/CD, onboarding, recovery
6. PASS: Format matches existing ADRs
7. FAIL: Submodule count not verified

VERDICT: NOGO

Remaining concerns:
1. Context section should specify exact number of symlinked paths
2. Submodule count needs verification against .gitmodules"""
        else:
            return """Review of docs/adr/007-symlinks-over-submodules.md:

1. PASS: File exists at correct path
2. PASS: Status field present
3. PASS: Context section explains symlink situation with counts
4. PASS: Decision section documents rationale
5. PASS: Consequences cover CI/CD, onboarding, recovery
6. PASS: Format matches existing ADRs
7. PASS: Factually accurate

VERDICT: GO

All acceptance criteria pass. All previous concerns resolved."""

    elif stage == "ship":
        return "No-op: PR would be created here\nhttps://github.com/HomericIntelligence/Odysseus/pull/dry-run"

    return f"[DRY-RUN] Unknown stage: {stage}"


# ─── Claude CLI Invocation ───────────────────────────────────────────────────


def build_container_cmd(
    claude_args: list[str],
    cwd: str,
    scope: str = "implement",
    runtime: str | None = None,
    standalone: bool = False,
    chmod_readable: bool = False,
    userns_keep_id: bool | None = None,
) -> list[str]:
    """Build a container run command with security-scoped volume mappings.

    Two harness shapes share this function:

    - scoped (multi harness): plain mounts, no standalone binary
    - legacy single harness: standalone host binary mount + o+r chmod + keep-id

    Scopes:
        plan/review  — workspace read-only
        test/implement — workspace read-write
        ship — workspace read-only, .git read-write
    """
    home = os.path.expanduser("~")
    runtime = runtime or CONTAINER_RUNTIME

    if chmod_readable:
        # Podman rootless maps the host user to root in the container namespace,
        # making o+r required for the agent user (uid=1000 in container) to read creds.
        for _path in glob.glob(f"{home}/.claude/**", recursive=True) + [
            f"{home}/.claude.json"
        ]:
            try:
                _st = os.stat(_path)
                if not (_st.st_mode & stat.S_IROTH):
                    os.chmod(_path, _st.st_mode | stat.S_IROTH)
            except OSError:
                # File may already be gone; the adjustment is best-effort.
                pass

    # Common mounts: claude session data + gh CLI config.
    # Issue #180: pass ANTHROPIC_API_KEY by name only (no `=value`) so podman
    # reads the value from this process's env and injects it into the container
    # without the value ever appearing on the command line.
    common_mounts = [
        "-v",
        f"{home}/.claude:{home}/.claude",
        "-v",
        f"{home}/.config/gh:{home}/.config/gh:ro",
        "-e",
        "ANTHROPIC_API_KEY",  # name-only: never on cmdline
        "-e",
        f"HOME={home}",
    ]
    if os.path.exists(f"{home}/.claude.json"):
        common_mounts += ["-v", f"{home}/.claude.json:{home}/.claude.json"]

    if scope in ("plan", "review"):
        volume_mounts = ["-v", f"{cwd}:{CONTAINER_WORKSPACE}:ro"]
    elif scope in ("test", "implement"):
        volume_mounts = ["-v", f"{cwd}:{CONTAINER_WORKSPACE}"]
    elif scope == "ship":
        volume_mounts = [
            "-v",
            f"{cwd}:{CONTAINER_WORKSPACE}:ro",
            "-v",
            f"{cwd}/.git:{CONTAINER_WORKSPACE}/.git",
        ]
    else:
        # Fallback: read-write
        volume_mounts = ["-v", f"{cwd}:{CONTAINER_WORKSPACE}"]

    if userns_keep_id is None:
        # Prefer keep-id for podman (1:1 mapping); --user otherwise.
        userns = (
            ["--userns=keep-id"]
            if runtime == "podman"
            else ["--user", f"{os.getuid()}:{os.getgid()}"]
        )
    elif userns_keep_id:
        userns = ["--userns=keep-id"]
    else:
        userns = ["--user", f"{os.getuid()}:{os.getgid()}"]

    standalone_mount = []
    if standalone:
        home = os.path.expanduser("~")
        standalone_path = os.path.join(home, ".local/share/claude/versions/2.1.120")
        if not os.path.exists(standalone_path):
            versions = sorted(
                glob.glob(os.path.join(home, ".local/share/claude/versions/*"))
            )
            standalone_path = versions[-1] if versions else ""
        if standalone_path:
            standalone_mount = [
                "-v",
                f"{standalone_path}:/usr/local/bin/claude-host:ro",
            ]

    cmd = [
        runtime,
        "run",
        "--rm",
        *userns,
        "--network",
        os.environ.get("CONTAINER_NETWORK", "odysseus_homeric-mesh"),
        *volume_mounts,
        *common_mounts,
        *standalone_mount,
        "-w",
        CONTAINER_WORKSPACE,
        CLAUDE_IMAGE,
    ]
    cmd.extend(claude_args)
    return cmd


def invoke_claude(
    prompt: str,
    cwd: str = WORKING_DIR,
    scope: str = "implement",
    stage: str = "",
    iteration: int = 0,
    task_id: str = "",
    repo_slug: str = "",
    timeout: int = 1800,
    runtime: str | None = None,
    binary: str = "claude",
    standalone: bool = False,
    chmod_readable: bool = False,
    userns_keep_id: bool | None = None,
    session_tracking: bool | None = None,
    permission_mode: str = "acceptEdits",
    fixed_tools: bool = False,
    mock_fn=None,
) -> str:
    """Invoke the Claude CLI inside the achaean-claude container.

    Two harness shapes share this function:

    - scoped (multi harness): ``binary="claude"``, ``permission_mode="acceptEdits"``,
      scope-aware mounts + ``SCOPE_TOOLS``, session resume on created sessions.
    - legacy single harness: ``binary="claude-host"``,
      ``permission_mode="dangerousSkip"``, fixed tools, standalone mount,
      chmod_readable, unconditional keep-id, no session tracking.
    """
    if DRY_RUN:
        log("claude", f"[DRY-RUN] Skipping claude -p ({len(prompt)} chars)")
        mock = mock_fn if mock_fn is not None else mock_claude_response
        return mock(stage=stage, iteration=iteration, repo_slug=repo_slug)

    tracking = session_tracking if session_tracking is not None else SESSION_TRACKING

    claude_args = [binary, "-p", prompt]
    if permission_mode == "dangerousSkip":
        tools = (
            COMMAND_WRITER if fixed_tools else SCOPE_TOOLS.get(scope, COMMAND_WRITER)
        )
        claude_args += ["--dangerously-skip-permissions", "--allowedTools", tools]
    else:
        claude_args += [
            "--permission-mode",
            permission_mode,
            "--allowedTools",
            SCOPE_TOOLS.get(scope, COMMAND_WRITER),
        ]

    if tracking and task_id:
        session_key = (
            f"{task_id}-{repo_slug}-{stage}" if repo_slug else f"{task_id}-{stage}"
        )
        session_id = _get_session_id(session_key)
        is_resume = session_created(session_id)

        if is_resume:
            log(
                "claude",
                f"Resuming session {session_id[:8]}... scope={scope} ({len(prompt)} chars)",
            )
            claude_args.extend(["--resume", session_id])
        else:
            log("claude", f"Starting new session scope={scope} ({len(prompt)} chars)")
            claude_args.extend(["--session-id", session_id])
            note_created_session(session_id)
    else:
        log("claude", f"Starting new session scope={scope} ({len(prompt)} chars)")

    cmd = build_container_cmd(
        claude_args,
        cwd=cwd,
        scope=scope,
        runtime=runtime,
        standalone=standalone,
        chmod_readable=chmod_readable,
        userns_keep_id=userns_keep_id,
    )

    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
        )
        output = result.stdout.strip()
        if result.returncode != 0:
            log("claude", f"{RED}Exit code {result.returncode}{NC}")
            if result.stderr:
                log("claude", f"stderr: {result.stderr[:500]}")
        if not output:
            log("claude", f"{YELLOW}Empty output — check stderr above{NC}")
            return "ERROR: Claude returned empty output"
        return output
    except subprocess.TimeoutExpired:
        log("claude", f"{RED}Timed out after {timeout}s{NC}")
        return f"ERROR: Claude invocation timed out after {timeout} seconds"
    except FileNotFoundError:
        log("claude", f"{RED}{runtime or CONTAINER_RUNTIME} not found in PATH{NC}")
        return f"ERROR: {runtime or CONTAINER_RUNTIME} not found"


# ─── GitHub Issue Comments ────────────────────────────────────────────────────
_comment_ids: dict[str, int] = {}  # key: "stage-iteration" → GitHub comment ID
_comment_ids_loaded: set[int] = set()  # issue numbers already scanned


def _comment_key(stage: str, iteration: int) -> str:
    return f"{stage}-{iteration}"


def _load_existing_comment_ids(issue_number: int):
    """Fetch existing issue comments and populate _comment_ids for deduplication.

    Parses each comment body for '## Stage: STAGE (iteration N)' headers.
    Called lazily on first post_issue_comment per issue. Survives process restarts.
    """
    if issue_number in _comment_ids_loaded:
        return
    _comment_ids_loaded.add(issue_number)

    try:
        result = subprocess.run(
            [
                "gh",
                "api",
                "--paginate",
                f"repos/{REPO}/issues/{issue_number}/comments",
                "--jq",
                r'.[] | "\(.id)\t\(.body[0:80])"',
            ],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
        )
        if result.returncode != 0:
            log(
                "github",
                f"{YELLOW}Failed to load existing comments: {result.stderr[:200]}{NC}",
            )
            return

        import re

        pattern = re.compile(r"## Stage: (\w+)(?:\s+\(iteration (\d+)\))?")
        for line in result.stdout.strip().splitlines():
            parts = line.split("\t", 1)
            if len(parts) < 2:
                continue
            comment_id_str, body_prefix = parts
            if not comment_id_str.isdigit():
                continue
            m = pattern.search(body_prefix)
            if m:
                stage_name = m.group(1).lower()
                iteration_num = int(m.group(2)) if m.group(2) else 0
                key = _comment_key(stage_name, iteration_num)
                _comment_ids[key] = int(comment_id_str)

        if _comment_ids:
            log(
                "github",
                f"Loaded {len(_comment_ids)} existing comment(s) for issue #{issue_number}",
            )
    except Exception as e:
        log("github", f"{YELLOW}Could not load existing comments: {e}{NC}")


def post_issue_comment(issue_number: int, stage: str, iteration: int, content: str):
    """Post or update a comment on the GitHub issue. Same stage+iteration edits in place."""
    if content.startswith("ERROR:") or not content.strip():
        log(stage, f"{YELLOW}Skipping empty/error comment{NC}")
        return
    if NO_GITHUB:
        log(
            stage,
            f"[NO_GITHUB] Would post to issue #{issue_number} ({len(content)} chars)",
        )
        return

    _load_existing_comment_ids(issue_number)

    header = f"## Stage: {stage.upper()}"
    if iteration > 0:
        header += f" (iteration {iteration})"

    body = f"{header}\n\n{content}\n\n---\n*Updated by claude-myrmidon at {now_iso()}*"

    key = _comment_key(stage, iteration)
    try:
        if key in _comment_ids:
            # Edit existing comment
            comment_id = _comment_ids[key]
            subprocess.run(
                [
                    "gh",
                    "api",
                    "-X",
                    "PATCH",
                    f"repos/{REPO}/issues/comments/{comment_id}",
                    "-f",
                    f"body={body}",
                ],
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=30,
            )
            log(stage, f"Updated comment {comment_id} on issue #{issue_number}")
        else:
            # Create new comment and save ID
            result = subprocess.run(
                [
                    "gh",
                    "issue",
                    "comment",
                    str(issue_number),
                    "--repo",
                    REPO,
                    "--body",
                    body,
                ],
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=30,
            )
            # Extract comment ID from the URL in output
            if result.stdout.strip():
                # Fetch the latest comment to get its ID (the URL line is
                # informational only)
                comments_json = subprocess.run(
                    [
                        "gh",
                        "api",
                        f"repos/{REPO}/issues/{issue_number}/comments",
                        "--jq",
                        ".[-1].id",
                    ],
                    capture_output=True,
                    text=True,
                    stdin=subprocess.DEVNULL,
                    timeout=15,
                )
                if comments_json.stdout.strip().isdigit():
                    _comment_ids[key] = int(comments_json.stdout.strip())
            log(stage, f"Posted comment to issue #{issue_number}")
    except Exception as e:
        log(stage, f"{RED}Failed to post comment: {e}{NC}")


# ─── NATS Helpers ────────────────────────────────────────────────────────────
async def publish_json(js, subject: str, data: dict):
    """Publish a JSON message to a NATS JetStream subject."""
    payload = json.dumps(data).encode()
    log("nats", f"Publishing to {subject} ({len(payload)} bytes)")
    ack = await js.publish(subject, payload)
    log("nats", f"Published to {subject} (seq={ack.seq})")


async def publish_log(
    js,
    stage: str,
    message: str,
    task_id: str = "",
    team_id: str = "",
    repo_slug: str = "",
    subject: str = LOG_SUBJECT,
    service: str = "claude-myrmidon",
):
    """Publish a structured log entry.

    subject/service let a thin CLI (the multi-repo pipeline) keep its legacy
    log subject and service label instead of publishing as the single-repo
    harness.
    """
    await publish_json(
        js,
        subject,
        {
            "level": "info",
            "service": service,
            "stage": stage,
            "message": message,
            "task_id": task_id,
            "team_id": team_id,
            "timestamp": now_iso(),
            **({"repo": repo_slug} if repo_slug else {}),
        },
    )


async def ensure_streams(js) -> None:
    """Ensure the harness streams exist with retention policies.

    Reconciles existing streams (update in place) rather than failing on a
    stream created by another owner with different retention (e.g. Agamemnon).
    """
    stream_configs = [
        ("homeric-myrmidon", ["hi.myrmidon.>"], 3600, 50 * 1024 * 1024),
        ("homeric-tasks", ["hi.tasks.>"], 86400, 10 * 1024 * 1024),
        ("homeric-logs", ["hi.logs.>"], 3600, 20 * 1024 * 1024),
    ]
    for stream_name, subjects, max_age, max_bytes in stream_configs:
        try:
            existing = await js.find_stream_name_by_subject(subjects[0])
            # Stream already serves this subject — reconcile config via update,
            # not add (add_stream errors 10058 when the name exists with a
            # different retention config).
            await js.update_stream(
                name=existing, subjects=subjects, max_age=max_age, max_bytes=max_bytes
            )
            log("main", f"Updated stream {existing}")
        except Exception:
            await js.add_stream(
                name=stream_name,
                subjects=subjects,
                max_age=max_age,
                max_bytes=max_bytes,
            )
            log("main", f"Created stream {stream_name}")


# ─── Stage Handlers (single-repo path) ────────────────────────────────────────


async def stage_plan(task_data: dict, js) -> dict:
    """Stage 1: Plan the task and define acceptance criteria."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    subject = task_data.get("subject", "unknown task")
    description = task_data.get("description", "")
    issue_number = resolve_issue_number(task_data)

    log("plan", f"Planning task: {subject}")
    log_memory("plan")
    await publish_log(js, "plan", f"Starting plan for: {subject}", task_id, team_id)

    prompt = f"""You are a planning agent for the HomericIntelligence ecosystem.

Task: {subject}
GitHub Issue: #{issue_number} on {REPO}

Task description (read carefully — this defines what to implement):
{description}

Instructions:
1. Read the GitHub issue: run `gh issue view {issue_number} --repo {REPO}`
2. Explore the repository to understand the current state relevant to this task
3. Produce a structured implementation plan

Produce a structured plan with TWO parts:

PART 1 — Implementation Plan:
List every file to create or modify, the exact changes needed, and the order of operations.

PART 2 — Acceptance Criteria (the fixed rubric for review):
Number each criterion. Be specific and testable. These will NOT change between iterations.

Output ONLY the plan as markdown. No preamble."""

    result = invoke_claude(
        prompt, scope="plan", stage="plan", iteration=0, task_id=task_id
    )
    post_issue_comment(issue_number, "plan", 0, result)

    # Publish next stage
    next_data = {
        **prune_task_data(task_data),
        "plan": result,
        "iteration": 1,
        "feedback": "",
        "concerns": "",
    }
    await publish_json(js, f"hi.myrmidon.claude.test.{task_id}", next_data)
    await publish_log(
        js, "plan", "Plan complete, dispatching to tester", task_id, team_id
    )
    log_memory("plan")

    return next_data


async def stage_test(task_data: dict, js) -> dict:
    """Stage 2: Write validation tests based on plan criteria."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    plan = task_data.get("plan", "")
    iteration = task_data.get("iteration", 1)
    feedback = task_data.get("feedback", "")
    issue_number = resolve_issue_number(task_data)

    log("test", f"Writing tests (iteration {iteration})")
    log_memory("test")
    await publish_log(
        js, "test", f"Writing tests iteration {iteration}", task_id, team_id
    )

    feedback_section = ""
    if feedback:
        feedback_section = f"""
Previous review feedback to incorporate into tests:
{feedback}
"""

    prompt = f"""You are a test agent for the HomericIntelligence ecosystem.

Based on this plan and acceptance criteria:
{plan}
{feedback_section}
Write a bash validation script that verifies each acceptance criterion from the plan.

The script should:
- Print PASS or FAIL for each check with a description
- Exit 0 if ALL checks pass, exit 1 if any fail
- Use simple bash (grep, test, find, etc.) — no special dependencies
- Be specific to the actual files and changes described in the plan

Output ONLY the bash script. No explanation. Start with #!/usr/bin/env bash."""

    result = invoke_claude(
        prompt, scope="test", stage="test", iteration=iteration, task_id=task_id
    )
    post_issue_comment(issue_number, "test", iteration, f"```bash\n{result}\n```")

    # Save test script
    if not DRY_RUN:
        test_path = os.path.join(WORKING_DIR, "e2e", f"test-task-{task_id[:8]}.sh")
        with open(test_path, "w") as f:
            f.write(result)
        os.chmod(test_path, 0o700)
        log("test", f"Wrote test script to {test_path}")
    else:
        log("test", f"[DRY-RUN] Would write test script ({len(result)} chars)")

    # Publish next stage
    next_data = {
        **prune_task_data(
            task_data, keep_extra=("plan", "iteration", "feedback", "concerns")
        ),
        "test_script": result,
    }
    await publish_json(js, f"hi.myrmidon.claude.implement.{task_id}", next_data)
    await publish_log(
        js, "test", "Tests written, dispatching to implementer", task_id, team_id
    )
    log_memory("test")

    return next_data


async def stage_implement(task_data: dict, js) -> dict:
    """Stage 3: Implement the deliverable."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    plan = task_data.get("plan", "")
    test_script = task_data.get("test_script", "")
    iteration = task_data.get("iteration", 1)
    feedback = task_data.get("feedback", "")
    concerns = task_data.get("concerns", "")
    issue_number = resolve_issue_number(task_data)

    log("implement", f"Implementing (iteration {iteration})")
    log_memory("implement")
    await publish_log(
        js, "implement", f"Implementing iteration {iteration}", task_id, team_id
    )

    feedback_section = ""
    if feedback and iteration > 1:
        feedback_section = f"""
CRITICAL — Previous review feedback (MUST address ALL items):
{feedback}

Outstanding concerns from reviewer:
{concerns}
"""

    prompt = f"""You are an implementation agent for the HomericIntelligence ecosystem.

Implement the task described in this plan:

{plan}

The following test script must pass against your output:
{test_script}
{feedback_section}
Instructions:
1. Read any relevant existing files referenced in the plan
2. Make all the changes described in the plan
3. Run the test script e2e/test-task-{task_id[:8]}.sh to verify your work passes
4. Fix anything that fails before finishing

Output a brief summary of what you changed (3-5 lines). All files should already be written."""

    result = invoke_claude(
        prompt,
        scope="implement",
        stage="implement",
        iteration=iteration,
        task_id=task_id,
    )
    post_issue_comment(issue_number, "implement", iteration, result)

    # Publish next stage — drop feedback/concerns (implementer already used them)
    next_data = {
        **prune_task_data(task_data, keep_extra=("plan", "test_script", "iteration")),
        "implementation_summary": result,
    }
    await publish_json(js, f"hi.myrmidon.claude.review.{task_id}", next_data)
    await publish_log(
        js,
        "implement",
        "Implementation done, dispatching to reviewer",
        task_id,
        team_id,
    )
    log_memory("implement")

    return next_data


async def stage_review(task_data: dict, js) -> dict:
    """Stage 4: Review the implementation. GO or NOGO."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    plan = task_data.get("plan", "")
    test_script = task_data.get("test_script", "")
    iteration = task_data.get("iteration", 1)
    previous_concerns = task_data.get("concerns", "")
    issue_number = resolve_issue_number(task_data)

    log("review", f"Reviewing (iteration {iteration})")
    log_memory("review")
    await publish_log(
        js, "review", f"Reviewing iteration {iteration}", task_id, team_id
    )

    previous_section = ""
    if previous_concerns and iteration > 1:
        previous_section = f"""
CRITICAL — Previous review concerns that MUST be resolved:
{previous_concerns}

Grade ONLY on whether previous concerns are fixed + any new CRITICAL issues.
Do NOT introduce new minor concerns that weren't in previous reviews.
Do NOT shift the goalposts.
"""

    prompt = f"""You are a strict code reviewer for the HomericIntelligence ecosystem.

Review the implementation against:

1. The plan and acceptance criteria:
{plan}

2. The test script (run it: bash e2e/test-task-{task_id[:8]}.sh):
{test_script}
{previous_section}
For EACH acceptance criterion from the plan, output:
- PASS: <criterion> — <brief explanation>
- FAIL: <criterion> — <what's wrong and how to fix>

Then output your verdict on a line by itself:
VERDICT: GO
or
VERDICT: NOGO

If NOGO, list ONLY the remaining unresolved concerns as a numbered list.

IMPORTANT:
- Only output GO when EVERY acceptance criterion passes.
- Do not lower the bar between iterations.
- Run the test script and include its output."""

    result = invoke_claude(
        prompt, scope="review", stage="review", iteration=iteration, task_id=task_id
    )
    post_issue_comment(issue_number, "review", iteration, result)

    # Parse verdict
    verdict = parse_verdict(result)

    log("review", f"Verdict: {GREEN if verdict == 'GO' else RED}{verdict}{NC}")
    await publish_log(
        js, "review", f"Verdict: {verdict} (iteration {iteration})", task_id, team_id
    )

    if verdict == "GO":
        # Ship it — only core keys needed
        ship_data = prune_task_data(task_data)
        await publish_json(js, f"hi.myrmidon.claude.ship.{task_id}", ship_data)
        log_memory("review")
        return ship_data
    else:
        # Extract concerns for next iteration
        concerns_text = result.split("VERDICT:")[-1] if "VERDICT:" in result else result
        next_iteration = iteration + 1

        if next_iteration > MAX_ITERATIONS:
            log(
                "review",
                f"{RED}Max iterations ({MAX_ITERATIONS}) reached. Escalating.{NC}",
            )
            post_issue_comment(
                issue_number,
                "review",
                iteration,
                f"**Max iterations ({MAX_ITERATIONS}) reached without GO.** Escalating to human review.\n\nLast concerns:\n{concerns_text}",
            )
            await publish_log(
                js, "review", "Max iterations reached, escalating", task_id, team_id
            )
            log_memory("review")
            return task_data

        # Loop back to tester — carry plan (fixed contract) + new feedback
        next_data = {
            **prune_task_data(task_data, keep_extra=("plan",)),
            "iteration": next_iteration,
            "feedback": result,
            "concerns": concerns_text,
        }
        log("review", f"NOGO — looping back to tester (iteration {next_iteration})")
        await publish_json(js, f"hi.myrmidon.claude.test.{task_id}", next_data)
        log_memory("review")
        return next_data


async def stage_ship(task_data: dict, js) -> dict:
    """Stage 5: Commit, create PR, publish completion."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    subject = task_data.get("subject", "implement task")
    issue_number = resolve_issue_number(task_data)

    log("ship", "Shipping approved implementation")
    log_memory("ship")
    await publish_log(js, "ship", "Shipping implementation", task_id, team_id)

    prompt = f"""You are a shipping agent for the HomericIntelligence ecosystem.

The implementation for this task has been reviewed and approved:
Task: {subject}
GitHub Issue: #{issue_number} on {REPO}

Steps:
1. Run: git status — to see what files were changed
2. Create a new branch based on the task (use a short kebab-case name derived from the subject)
3. Stage ALL changed/new files: git add <files>
4. Commit with a conventional commit message that includes "Closes #{issue_number}" in the body
5. Push: git push -u origin <branch>
6. Create PR: gh pr create --repo {REPO} --title "{subject}" --body "Closes #{issue_number}

Implemented by the claude-myrmidon pipeline (plan → test → implement → review → ship).

Co-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>"
7. Enable auto-merge: gh pr merge --auto --rebase <PR number>

Output the PR URL."""

    result = invoke_claude(
        prompt, scope="ship", stage="ship", iteration=0, task_id=task_id
    )
    post_issue_comment(issue_number, "ship", 0, f"**Shipped!**\n\n{result}")

    # Publish completion
    await publish_json(
        js,
        f"hi.tasks.{team_id}.{task_id}.completed",
        {
            "event": "task.completed",
            "data": {
                "team_id": team_id,
                "task_id": task_id,
                "result": result,
                "status": "completed",
            },
            "timestamp": now_iso(),
        },
    )
    await publish_log(js, "ship", f"Task completed: {result}", task_id, team_id)

    log("ship", f"{GREEN}Task complete!{NC} {result}")
    log_memory("ship")
    return task_data


# ─── Worker Loop ──────────────────────────────────────────────────────────────


async def poll_consumers(consumers, js, log_fn=log, on_error=None):
    """Poll each consumer, invoke its handler, ack. Ctrl+C drains cleanly.

    consumers: {name: (sub, handler)} — handler called with (data, js).
    """
    running = True

    def signal_handler(sig, frame):
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    while running:
        for consumer_name, (sub, handler) in consumers.items():
            try:
                msgs = await sub.fetch(batch=1, timeout=1)
                for msg in msgs:
                    data = json.loads(msg.data.decode())
                    log_fn(
                        "main",
                        f"Received on {consumer_name}: task_id={data.get('task_id', '?')}",
                    )
                    try:
                        await handler(data, js)
                    except Exception as e:
                        log_fn(
                            "main", f"{RED}Handler error in {consumer_name}: {e}{NC}"
                        )
                        if on_error is not None:
                            on_error(consumer_name, e)
                    await msg.ack()
            except Exception:
                pass  # Timeout or no messages — normal

        await asyncio.sleep(0.1)

    log_fn("main", "Shutting down")


async def connect_and_ensure(nats_url: str):
    """Open a NATS connection, ensure the harness streams, return (nc, js)."""
    import nats as nats_mod

    nc = await nats_mod.connect(nats_url, drain_timeout=5)
    js = nc.jetstream()
    log("main", f"Connected to NATS at {nats_url}")
    await ensure_streams(js)
    return nc, js


async def run_harness(
    stage_subjects, seed=None, banner=None, log_fn=log, on_error=None
):
    """Connect, ensure streams, register consumers, publish the seed trigger, poll.

    stage_subjects: iterable of (consumer_name, filter_subject, handler).
    seed: {"task_id", "team_id", "issue_number", ...} to publish at startup, or None.
    banner: list of lines printed after consumers register (before poll).
    """
    nc, js = await connect_and_ensure(NATS_URL)
    consumers = {}
    for consumer_name, filter_subject, handler in stage_subjects:
        try:
            sub = await js.pull_subscribe(
                filter_subject,
                durable=consumer_name,
                stream=STREAM_NAME,
            )
            consumers[consumer_name] = (sub, handler)
            log_fn("main", f"Subscribed: {consumer_name} → {filter_subject}")
        except Exception as e:
            log_fn("main", f"{YELLOW}Consumer {consumer_name}: {e}{NC}")

    if banner:
        print("\n".join(banner))

    if seed is not None:
        seed_task_id = seed.get("task_id")
        await publish_json(js, f"hi.myrmidon.claude.plan.{seed_task_id}", seed)
        log_fn(
            "main",
            f"Seeded plan trigger for issue #{seed.get('issue_number', '?')} (task_id={seed_task_id})",
        )

    await poll_consumers(consumers, js, log_fn, on_error)

    log_fn("main", "Shutting down")
    try:
        import nats as nats_mod

        await nc.drain()
    except nats_mod.errors.DrainTimeoutError:
        # Bounded best-effort drain (connect configured drain_timeout=5):
        # a slow drain must not hang shutdown — the launcher SIGKILLs
        # workers past the SIGTERM window. Other unexpected errors propagate
        # — silence hides real failures.
        pass

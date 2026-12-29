#!/usr/bin/env python3
"""Claude Code Myrmidon — Multi-repo NATS pipeline for cross-repo issue resolution.

Multi-repo harness. Thin CLI over the shared single-path core (e2e/harness.py),
keeping the multi-repo fan-out shape:

  1 PLANNER       → reads all repos, produces unified plan with per-repo sections
  4 LOOP WORKERS  → parallel [test → implement → review] loops (max 5 iterations each)
  4 REPO SHIPPERS → each creates a PR in its submodule's upstream repo
  1 ODYSSEUS SHIP → final PR: justfile delegation recipes + submodule pin updates (Closes #N)

The shared core provides the NATS transport, container invocation, stage
machinery, DRY_RUN mocks, and the worker loop. This harness keeps the multi-repo
registry, the issue-driven goal resolution, the fan-out subject grammar
(``hi.myrmidon.claude.{stage}.{repo_slug}.{task_id}``), and the final ship.

Usage:
    NATS_URL=nats://localhost:4222 python3 e2e/claude-myrmidon-multi.py

Environment:
    NATS_URL      NATS server URL (default: nats://localhost:4222)
    REPO          GitHub repo (default: HomericIntelligence/Odysseus)
    WORKING_DIR   Working directory for claude invocations (default: cwd)
    MAX_ITERATIONS Max review loop iterations per repo (default: 5)
    DRY_RUN       Set to 1 for canned responses (no Claude API calls)
    NO_GITHUB     Set to 1 to skip GitHub issue comments
    ISSUE_NUMBER  GitHub issue number to solve (no default — required, loud)
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

# ─── Ensure Odysseus root is importable for the shared core ─────────────────
_E2E_DIR = Path(__file__).resolve().parent
if str(_E2E_DIR) not in sys.path:
    sys.path.insert(0, str(_E2E_DIR))

# Ensure hephaestus is importable from Odysseus root (status quo; inert in this
# worktree where the shared/Hephaestus submodule is not initialized).
_HEPHAESTUS_ROOT = Path(__file__).resolve().parent.parent / "shared" / "Hephaestus"
if str(_HEPHAESTUS_ROOT) not in sys.path:
    sys.path.insert(0, str(_HEPHAESTUS_ROOT))

import harness  # noqa: E402

# ─── Configuration ──────────────────────────────────────────────────────────
# Raw, un-coerced on purpose: coercion + validation happen lazily in
# resolve_issue_number() (issues #187, #325 — no import-time crashes).
ISSUE_NUMBER = os.environ.get("ISSUE_NUMBER", "")

# Cap concurrent HEAVY Claude agent invocations (each does clone -> pixi install
# (a ~0.5-1 GB conda/pypi SAT solve) -> C++ build). On the 16 GB / 8-core `hermes`
# WSL host, fanning all 16 repos out at once exhausted RAM + 16 GB swap and hung
# the VM (see AGENTS.md "Resource limits & concurrency"). Default 3 keeps peak at
# ~3 x 3 GB with headroom; override with HERMES_MAX_CONCURRENT_AGENTS.
MAX_CONCURRENT_HEAVY = int(os.environ.get("HERMES_MAX_CONCURRENT_AGENTS", "3"))

# Legacy log subject for this harness — the shared core publishes to the
# single-repo subject by default; this CLI keeps its own subject + service label.
LOG_SUBJECT = "hi.logs.myrmidon.claude-multi"
LOG_SERVICE = "claude-myrmidon-multi"
CLAUDE_IMAGE = harness.CLAUDE_IMAGE
CONTAINER_WORKSPACE = harness.CONTAINER_WORKSPACE
CONTAINER_RUNTIME = os.environ.get("CONTAINER_RUNTIME", "podman")


# ─── Issue-driven task goal ─────────────────────────────────────────────────
# The harness is issue-generic: the work to perform is defined entirely by the
# GitHub issue body, not hardcoded per-task. These are populated once at startup
# from `gh issue view`. A short slug derived from the title is used for branch
# names, commit scopes, and test-script filenames so nothing is task-specific.
TASK_TITLE = ""
TASK_GOAL = ""
TASK_SLUG = "issue"


def _load_task_goal(issue_number: int) -> None:
    """Fetch the issue title + body once; derive TASK_TITLE/TASK_GOAL/TASK_SLUG."""
    global TASK_TITLE, TASK_GOAL, TASK_SLUG
    try:
        out = subprocess.run(
            [
                "gh",
                "issue",
                "view",
                str(issue_number),
                "--repo",
                harness.REPO,
                "--json",
                "title,body",
            ],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
        )
        data = json.loads(out.stdout)
        TASK_TITLE = data.get("title", "") or f"Issue #{issue_number}"
        TASK_GOAL = data.get("body", "") or ""
    except Exception as e:
        TASK_TITLE = f"Issue #{issue_number}"
        TASK_GOAL = ""
        print(f"WARN: could not load issue #{issue_number}: {e}", file=sys.stderr)
    # Branch/commit/file-safe slug from the title (first ~4 words).
    import re as _re

    words = _re.sub(r"[^a-z0-9 ]", "", TASK_TITLE.lower()).split()
    TASK_SLUG = "-".join(words[:4]) or f"issue-{issue_number}"


# ─── Repo Registry ──────────────────────────────────────────────────────────
REPOS: dict[str, dict] = {
    # Infrastructure
    "achaean-fleet": {
        "path": "infrastructure/AchaeanFleet",
        "github_repo": "HomericIntelligence/AchaeanFleet",
        "description": "OCI image build recipes (build-vessel)",
    },
    "argus": {
        "path": "infrastructure/Argus",
        "github_repo": "HomericIntelligence/Argus",
        "description": "Observability stack (Prometheus/Grafana)",
    },
    "hermes": {
        "path": "infrastructure/Hermes",
        "github_repo": "HomericIntelligence/Hermes",
        "description": "NATS event bridge (FastAPI webhook → JetStream)",
    },
    # Control plane
    "agamemnon": {
        "path": "control/Agamemnon",
        "github_repo": "HomericIntelligence/Agamemnon",
        "description": "Orchestration REST API (C++20, port 8080)",
    },
    "nestor": {
        "path": "control/Nestor",
        "github_repo": "HomericIntelligence/Nestor",
        "description": "Research + ideation service (C++20, port 8081)",
    },
    # Provisioning
    "telemachy": {
        "path": "provisioning/Telemachy",
        "github_repo": "HomericIntelligence/Telemachy",
        "description": "Declarative workflow runner (Telemachy)",
    },
    "keystone": {
        "path": "provisioning/Keystone",
        "github_repo": "HomericIntelligence/Keystone",
        "description": "C++20 MessageBus + ThreadPool library (HMAS transport)",
    },
    "myrmidons": {
        "path": "provisioning/Myrmidons",
        "github_repo": "HomericIntelligence/Myrmidons",
        "description": "Declarative agent fleet manifests (YAML → Agamemnon)",
    },
    # CI/CD
    "proteus": {
        "path": "ci-cd/Proteus",
        "github_repo": "HomericIntelligence/Proteus",
        "description": "CI/CD pipeline trigger recipes",
    },
    # Research
    "odyssey": {
        "path": "research/Odyssey",
        "github_repo": "HomericIntelligence/Odyssey",
        "description": "Mojo ML training framework (standalone, no mesh integration)",
    },
    "scylla": {
        "path": "research/Scylla",
        "github_repo": "HomericIntelligence/Scylla",
        "description": "Agent evaluation and benchmarking framework",
    },
    # Testing
    "charybdis": {
        "path": "testing/Charybdis",
        "github_repo": "HomericIntelligence/Charybdis",
        "description": "Chaos and resilience testing via Agamemnon /v1/chaos/*",
    },
    # Shared
    "mnemosyne": {
        "path": "shared/Mnemosyne",
        "github_repo": "HomericIntelligence/Mnemosyne",
        "description": "Skills marketplace and knowledge registry",
    },
    "hephaestus": {
        "path": "shared/Hephaestus",
        "github_repo": "HomericIntelligence/Hephaestus",
        "description": "Shared tooling, linting, and CI helpers",
    },
}

# Optional repo scoping for piloting/staged rollout: REPOS_FILTER="keystone" or
# "keystone,scylla" limits the run to those slugs (consumers, fan-out, fan-in all
# follow the filtered set). Empty = all repos.
_repos_filter = [
    s.strip() for s in os.environ.get("REPOS_FILTER", "").split(",") if s.strip()
]
if _repos_filter:
    REPOS = {k: v for k, v in REPOS.items() if k in _repos_filter}


# ─── Session Helpers ─────────────────────────────────────────────────────────
# Both helpers have no production caller in this module — session keying happens
# inside harness.invoke_claude via session_tracking=True, and container commands
# are built by the core's build_container_cmd. Kept as thin, explicit bindings so
# the unit tests (which alias them) still exercise the same shapes the CLI used
# to call directly.
def _get_session_id(task_id: str, repo_slug: str, stage: str) -> str:
    """Deterministic session ID per task+repo+stage (shared across stages)."""
    return harness._get_session_id(f"{task_id}-{repo_slug}-{stage}")


def _build_container_cmd_scoped(
    claude_args: list[str],
    cwd: str,
    scope: str,
    repo_subpath: str = "",
) -> list[str]:
    """Build a scope-aware container command. repo_subpath is a deprecated no-op."""
    return harness.build_container_cmd(
        claude_args, cwd=cwd, scope=scope, runtime=CONTAINER_RUNTIME
    )


# ─── Claude CLI Invocation ─────────────────────────────────────────────────


def _scoped_cli(prompt: str, **kwargs) -> str:
    """Invoke with session resume enabled — this harness's exact legacy shape."""
    return harness.invoke_claude(
        prompt,
        session_tracking=True,
        mock_fn=mock_claude_response,
        timeout=600,
        runtime=CONTAINER_RUNTIME,
        **kwargs,
    )


# ─── Concurrency throttle for heavy invocations ────────────────────────────

_HEAVY_SEMAPHORE: "asyncio.Semaphore | None" = None


def _heavy_semaphore() -> "asyncio.Semaphore":
    global _HEAVY_SEMAPHORE
    if _HEAVY_SEMAPHORE is None:
        _HEAVY_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENT_HEAVY)
    return _HEAVY_SEMAPHORE


async def bounded_invoke_claude(*args, **kwargs) -> str:
    """Run a HEAVY ``invoke_claude`` under the global concurrency cap."""
    async with _heavy_semaphore():
        return await asyncio.to_thread(_scoped_cli, *args, **kwargs)


# ─── Mock Responses for Dry-Run ────────────────────────────────────────────


def mock_claude_response(stage: str, repo_slug: str, iteration: int) -> str:
    if stage == "plan":
        sections = []
        for slug, info in REPOS.items():
            sections.append(f"""### Repo: {slug}
- Apply the issue's goal to `{info["path"]}` ({info["description"]}).""")
        criteria = []
        for slug in REPOS:
            criteria.append(f"""### {slug} Criteria
1. The repo satisfies its portion of the issue goal
2. Changes follow existing repo conventions""")
        return f"""## PART 1 — Plan
{chr(10).join(sections)}

## PART 2 — Acceptance Criteria
{chr(10).join(criteria)}"""

    elif stage == "test":
        return f"""#!/usr/bin/env bash
set -euo pipefail
echo "DRY-RUN: all checks pass for {repo_slug}"
exit 0"""

    elif stage == "implement":
        return f"[DRY-RUN] Implementation complete for {repo_slug}. Recipes added."

    elif stage == "review":
        if iteration <= 1:
            return f"""1. PASS: {repo_slug} change present
2. FAIL: a criterion not yet met

VERDICT: NOGO

Remaining concerns:
1. Address the outstanding acceptance criterion"""
        else:
            return f"""1. PASS: {repo_slug} change present
2. PASS: all criteria met

VERDICT: GO

All acceptance criteria pass."""

    elif stage == "ship":
        return f"[DRY-RUN] PR created for {repo_slug}\nhttps://github.com/{REPOS.get(repo_slug, {}).get('github_repo', harness.REPO)}/pull/dry-run"

    elif stage == "ship-final":
        return f"[DRY-RUN] Final Odysseus PR created\nhttps://github.com/{harness.REPO}/pull/dry-run-final"

    return f"[DRY-RUN] Unknown stage: {stage}"


# ─── GitHub Issue Comments ──────────────────────────────────────────────────


def post_issue_comment(
    issue_number: int, stage: str, iteration: int, content: str, repo_slug: str = ""
):
    if content.startswith("ERROR:") or not content.strip():
        return
    if harness.NO_GITHUB:
        prefix = f"[{repo_slug}] " if repo_slug else ""
        harness.log(
            stage,
            f"[NO_GITHUB] {prefix}Would post to issue #{issue_number} ({len(content)} chars)",
        )
        return

    header = f"## Stage: {stage.upper()}"
    if repo_slug:
        header += f" [{repo_slug}]"
    if iteration > 0:
        header += f" (iteration {iteration})"

    body = f"{header}\n\n{content}\n\n---\n*Updated by claude-myrmidon-multi at {harness.now_iso()}*"

    try:
        subprocess.run(
            [
                "gh",
                "issue",
                "comment",
                str(issue_number),
                "--repo",
                harness.REPO,
                "--body",
                body,
            ],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
        )
        harness.log(stage, f"Posted comment to issue #{issue_number}")
    except Exception as e:
        harness.log(stage, f"{harness.RED}Failed to post comment: {e}{harness.NC}")


# ─── Fan-In Coordination ───────────────────────────────────────────────────
_repo_go_verdicts: dict[str, set[str]] = {}  # task_id → set of repo slugs with GO
_repo_pr_urls: dict[str, dict[str, str]] = {}  # task_id → {repo_slug: pr_url}
_expected_repos: dict[str, set[str]] = {}  # task_id → set of repos that need work


# ─── Markdown Section Extraction ───────────────────────────────────────────


def _extract_section(text: str, header: str) -> str:
    """Extract a markdown section starting at header, ending at next ### or ## header."""
    lines = text.split("\n")
    capturing = False
    result_lines = []
    for line in lines:
        if line.strip().startswith(header):
            capturing = True
            continue
        if capturing:
            if line.strip().startswith("### ") or line.strip().startswith("## "):
                break
            result_lines.append(line)
    return "\n".join(result_lines).strip()


async def _publish_log(
    js, stage: str, message: str, task_id: str, team_id: str, repo_slug: str = ""
):
    await harness.publish_log(
        js,
        stage,
        message,
        task_id,
        team_id,
        repo_slug,
        subject=LOG_SUBJECT,
        service=LOG_SERVICE,
    )


# ─── Stage Handlers ────────────────────────────────────────────────────────


async def stage_plan(task_data: dict, js) -> dict:
    """Stage 1: Unified plan across all repos."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    issue_number = harness.resolve_issue_number(task_data)

    harness.log("plan", f"Planning multi-repo task for issue #{issue_number}")
    harness.log_memory("plan")
    await _publish_log(js, "plan", "Starting multi-repo plan", task_id, team_id)

    # Build repo context for the prompt
    repo_context = "\n".join(
        f"- **{slug}**: `{info['path']}` — {info['description']} (upstream: {info['github_repo']})"
        for slug, info in REPOS.items()
    )

    repo_headers = "\n".join(
        f"### Repo: {slug}\n(Per-repo plan for this repo.)" for slug in REPOS
    )
    criteria_headers = "\n".join(
        f"### {slug} Criteria\n1. (numbered criteria)" for slug in REPOS
    )

    prompt = f"""You are a planning agent for the HomericIntelligence ecosystem.

GitHub Issue: #{issue_number} on {harness.REPO}
Title: {TASK_TITLE}

The issue defines the work to perform. Here is its full body — treat it as the
authoritative specification of WHAT to do:

<issue>
{TASK_GOAL}
</issue>

Instructions:
1. Re-read the issue if needed: `gh issue view {issue_number} --repo {harness.REPO}`
2. For each repo below, read its directory to understand its current state as it
   relates to the issue's goal:

{repo_context}

3. Decompose the issue's goal into concrete, per-repo work. Only include a repo
   if the issue's goal actually requires changes there.

Produce a plan with EXACTLY this structure (use these repo slugs as headers):

## PART 1 — Plan
{repo_headers}

## PART 2 — Acceptance Criteria
{criteria_headers}

Use EXACTLY the repo slugs shown above as section headers. If a repo needs no
work for this issue, write "No changes required." under it. Output ONLY the plan."""

    result = await bounded_invoke_claude(
        prompt, scope="plan", stage="plan", iteration=0, task_id=task_id
    )
    post_issue_comment(issue_number, "plan", 0, result)

    # Extract per-repo plans and active repos
    active_repos = []
    for repo_slug in REPOS:
        repo_plan = _extract_section(result, f"### Repo: {repo_slug}")
        if repo_plan and "no changes required" not in repo_plan.lower():
            active_repos.append(repo_slug)
    if not active_repos:
        active_repos = list(REPOS)  # fall back to all if the plan was unparseable
    _expected_repos[task_id] = set(active_repos)
    harness.log("plan", f"Active repos for this issue: {', '.join(active_repos)}")

    # Fan-out: publish one message per ACTIVE repo
    for repo_slug in active_repos:
        repo_plan = _extract_section(result, f"### Repo: {repo_slug}")
        repo_criteria = _extract_section(result, f"### {repo_slug} Criteria")

        next_data = {
            **harness.prune_task_data(task_data),
            "plan": result,
            "repo_plan": repo_plan,
            "repo_criteria": repo_criteria,
            "repo_slug": repo_slug,
            "repo_path": REPOS[repo_slug]["path"],
            "repo_github": REPOS[repo_slug]["github_repo"],
            "iteration": 1,
            "feedback": "",
            "concerns": "",
        }
        await harness.publish_json(
            js, f"hi.myrmidon.claude.test.{repo_slug}.{task_id}", next_data
        )
        harness.log("plan", f"Dispatched to tester for {repo_slug}")

    await _publish_log(
        js,
        "plan",
        f"Plan complete, dispatched to {len(active_repos)} repo testers",
        task_id,
        team_id,
    )
    harness.log_memory("plan")
    return task_data


async def stage_test(task_data: dict, js) -> dict:
    """Stage 2: Write validation test script for one repo."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    repo_slug = task_data.get("repo_slug", "unknown")
    repo_plan = task_data.get("repo_plan", "")
    repo_criteria = task_data.get("repo_criteria", "")
    iteration = task_data.get("iteration", 1)
    feedback = task_data.get("feedback", "")
    issue_number = harness.resolve_issue_number(task_data)

    harness.log("test", f"[{repo_slug}] Writing tests (iteration {iteration})")
    harness.log_memory("test")
    await _publish_log(
        js, "test", f"Writing tests iteration {iteration}", task_id, team_id, repo_slug
    )

    feedback_section = ""
    if feedback:
        feedback_section = f"\nPrevious review feedback to address:\n{feedback}\n"

    prompt = f"""You are a test agent for the HomericIntelligence ecosystem.

Overall goal (from issue #{issue_number} — "{TASK_TITLE}"):
<issue>
{TASK_GOAL}
</issue>

Repo: {repo_slug} (path: {task_data.get("repo_path", "")})

Plan for this repo:
{repo_plan}

Acceptance criteria:
{repo_criteria}
{feedback_section}
Write a bash validation script that verifies this repo's portion of the issue
goal is satisfied — assert each acceptance criterion above against the actual
files in {task_data.get("repo_path", "")} (and the Odysseus root where relevant).

The script should:
- Print PASS or FAIL for each check with a description
- Exit 0 if ALL pass, exit 1 if any fail
- Use simple bash (grep, test, etc.)

Output ONLY the bash script. Start with #!/usr/bin/env bash."""

    result = await bounded_invoke_claude(
        prompt,
        scope="test",
        stage="test",
        iteration=iteration,
        task_id=task_id,
        repo_slug=repo_slug,
    )
    post_issue_comment(
        issue_number, "test", iteration, f"```bash\n{result}\n```", repo_slug=repo_slug
    )

    # Save test script
    if not harness.DRY_RUN:
        test_path = os.path.join(
            harness.WORKING_DIR, "e2e", f"test-{TASK_SLUG}-{repo_slug}.sh"
        )
        with open(test_path, "w") as f:
            f.write(result)
        os.chmod(test_path, 0o700)
        harness.log("test", f"[{repo_slug}] Wrote test script to {test_path}")

    next_data = {
        **harness.prune_task_data(
            task_data,
            keep_extra=(
                "plan",
                "repo_plan",
                "repo_criteria",
                "repo_slug",
                "repo_path",
                "repo_github",
                "iteration",
                "feedback",
                "concerns",
            ),
        ),
        "test_script": result,
    }
    await harness.publish_json(
        js, f"hi.myrmidon.claude.implement.{repo_slug}.{task_id}", next_data
    )
    await _publish_log(
        js,
        "test",
        "Tests written, dispatching to implementer",
        task_id,
        team_id,
        repo_slug,
    )
    harness.log_memory("test")
    return next_data


async def stage_implement(task_data: dict, js) -> dict:
    """Stage 3: Implement the deliverable for one repo."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    repo_slug = task_data.get("repo_slug", "unknown")
    repo_plan = task_data.get("repo_plan", "")
    test_script = task_data.get("test_script", "")
    iteration = task_data.get("iteration", 1)
    feedback = task_data.get("feedback", "")
    concerns = task_data.get("concerns", "")
    issue_number = harness.resolve_issue_number(task_data)
    repo_path = task_data.get("repo_path", "")

    harness.log("implement", f"[{repo_slug}] Implementing (iteration {iteration})")
    harness.log_memory("implement")
    await _publish_log(
        js,
        "implement",
        f"Implementing iteration {iteration}",
        task_id,
        team_id,
        repo_slug,
    )

    feedback_section = ""
    if feedback and iteration > 1:
        feedback_section = f"""
CRITICAL — Previous review feedback (MUST address ALL items):
{feedback}

Outstanding concerns:
{concerns}
"""

    prompt = f"""You are an implementation agent for the HomericIntelligence ecosystem.

Overall goal (from issue #{issue_number} — "{TASK_TITLE}"):
<issue>
{TASK_GOAL}
</issue>

Repo: {repo_slug} (submodule path: {repo_path})

Plan:
{repo_plan}

Test script that must pass:
{test_script}
{feedback_section}
Instructions:
1. Read {repo_path}/ to understand the current state relevant to the goal.
2. Make the changes this repo needs to satisfy the plan and the issue goal.
   Follow existing conventions in the repo; do not introduce unrelated changes.
3. Run the test script at e2e/test-{TASK_SLUG}-{repo_slug}.sh to verify.

Output a brief summary of what you did (3-5 lines). Files should already be written."""

    result = await bounded_invoke_claude(
        prompt,
        scope="implement",
        stage="implement",
        iteration=iteration,
        task_id=task_id,
        repo_slug=repo_slug,
    )
    post_issue_comment(
        issue_number, "implement", iteration, result, repo_slug=repo_slug
    )

    next_data = {
        **harness.prune_task_data(
            task_data,
            keep_extra=(
                "plan",
                "repo_plan",
                "repo_criteria",
                "repo_slug",
                "repo_path",
                "repo_github",
                "iteration",
                "test_script",
            ),
        ),
        "implementation_summary": result,
    }
    await harness.publish_json(
        js, f"hi.myrmidon.claude.review.{repo_slug}.{task_id}", next_data
    )
    await _publish_log(
        js,
        "implement",
        "Implementation done, dispatching to reviewer",
        task_id,
        team_id,
        repo_slug,
    )
    harness.log_memory("implement")
    return next_data


async def stage_review(task_data: dict, js) -> dict:
    """Stage 4: Review implementation. GO or NOGO."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    repo_slug = task_data.get("repo_slug", "unknown")
    repo_criteria = task_data.get("repo_criteria", "")
    test_script = task_data.get("test_script", "")
    iteration = task_data.get("iteration", 1)
    issue_number = harness.resolve_issue_number(task_data)
    previous_concerns = task_data.get("concerns", "")

    harness.log("review", f"[{repo_slug}] Reviewing (iteration {iteration})")
    harness.log_memory("review")
    await _publish_log(
        js, "review", f"Reviewing iteration {iteration}", task_id, team_id, repo_slug
    )

    previous_section = ""
    if previous_concerns and iteration > 1:
        previous_section = f"""
CRITICAL — Previous concerns that MUST be resolved:
{previous_concerns}

Grade ONLY on whether previous concerns are fixed + any new CRITICAL issues.
Do NOT introduce new minor concerns. Do NOT shift the goalposts.
"""

    prompt = f"""You are a strict code reviewer for the HomericIntelligence ecosystem.

Overall goal (from issue #{issue_number} — "{TASK_TITLE}"):
<issue>
{TASK_GOAL}
</issue>

Review this repo's changes for {repo_slug} against:

1. Acceptance criteria:
{repo_criteria}

2. Test script (run it: bash e2e/test-{TASK_SLUG}-{repo_slug}.sh):
{test_script}

3. The issue goal above and existing conventions in the repo
{previous_section}
For EACH acceptance criterion, output:
- PASS: <criterion> — <explanation>
- FAIL: <criterion> — <what's wrong>

Then on a line by itself:
VERDICT: GO
or
VERDICT: NOGO

If NOGO, list ONLY remaining unresolved concerns.

IMPORTANT:
- Only GO when EVERY criterion passes.
- Run the test script and include output."""

    result = await bounded_invoke_claude(
        prompt,
        scope="review",
        stage="review",
        iteration=iteration,
        task_id=task_id,
        repo_slug=repo_slug,
    )
    post_issue_comment(issue_number, "review", iteration, result, repo_slug=repo_slug)

    verdict = harness.parse_verdict(result)

    harness.log(
        "review",
        f"[{repo_slug}] Verdict: {harness.GREEN if verdict == 'GO' else harness.RED}{verdict}{harness.NC}",
    )
    await _publish_log(
        js,
        "review",
        f"Verdict: {verdict} (iteration {iteration})",
        task_id,
        team_id,
        repo_slug,
    )

    if verdict == "GO":
        # Dispatch to per-repo shipper
        ship_data = {
            **harness.prune_task_data(
                task_data,
                keep_extra=(
                    "repo_slug",
                    "repo_path",
                    "repo_github",
                ),
            )
        }
        await harness.publish_json(
            js, f"hi.myrmidon.claude.ship.{repo_slug}.{task_id}", ship_data
        )
        harness.log_memory("review")
        return ship_data
    else:
        # NOGO — loop back to tester
        concerns_text = result.split("VERDICT:")[-1] if "VERDICT:" in result else result
        next_iteration = iteration + 1

        if next_iteration > harness.MAX_ITERATIONS:
            harness.log(
                "review",
                f"[{repo_slug}] {harness.RED}Max iterations ({harness.MAX_ITERATIONS}) reached. Escalating.{harness.NC}",
            )
            post_issue_comment(
                issue_number,
                "review",
                iteration,
                f"**[{repo_slug}] Max iterations reached.** Escalating.\n\n{concerns_text}",
                repo_slug=repo_slug,
            )
            await _publish_log(
                js,
                "review",
                "Max iterations reached, escalating",
                task_id,
                team_id,
                repo_slug,
            )
            harness.log_memory("review")
            return task_data

        next_data = {
            **harness.prune_task_data(
                task_data,
                keep_extra=(
                    "plan",
                    "repo_plan",
                    "repo_criteria",
                    "repo_slug",
                    "repo_path",
                    "repo_github",
                ),
            ),
            "iteration": next_iteration,
            "feedback": result,
            "concerns": concerns_text,
        }
        harness.log(
            "review",
            f"[{repo_slug}] NOGO — looping back to tester (iteration {next_iteration})",
        )
        await harness.publish_json(
            js, f"hi.myrmidon.claude.test.{repo_slug}.{task_id}", next_data
        )
        harness.log_memory("review")
        return next_data


async def stage_ship_repo(task_data: dict, js) -> dict:
    """Stage 5a: Create PR in the submodule's upstream repo."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    repo_slug = task_data.get("repo_slug", "unknown")
    repo_github = task_data.get("repo_github", "")
    repo_path = task_data.get("repo_path", "")
    issue_number = harness.resolve_issue_number(task_data)

    harness.log("ship", f"[{repo_slug}] Creating PR in {repo_github}")
    harness.log_memory("ship")
    await _publish_log(js, "ship", f"Shipping {repo_slug}", task_id, team_id, repo_slug)

    branch = f"feat/{TASK_SLUG}"
    prompt = f"""You are a shipping agent for the HomericIntelligence ecosystem.

The changes for {repo_slug} (for issue #{issue_number} — "{TASK_TITLE}") have been
reviewed and approved. Open a PR in this repo's upstream.

Steps:
1. cd into the submodule: cd {repo_path}
2. git fetch origin main
3. git checkout -b {branch} origin/main
4. Stage the changes you made for this issue: git add -A (only the files this
   issue's work touched — do not stage unrelated changes)
5. Commit with a message whose subject summarizes THIS issue's change for this
   repo, with body:

   Part of HomericIntelligence/Odysseus#{issue_number}

   Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
6. Push: git push -u origin {branch}
7. Create PR: gh pr create --repo {repo_github} \\
     --title "<concise title describing this repo's change for the issue>" \\
     --body "Part of HomericIntelligence/Odysseus#{issue_number}

<short description of what changed and why, per the issue goal>

Generated with [Claude Code](https://claude.com/claude-code)"

Output the PR URL."""

    result = await bounded_invoke_claude(
        prompt, scope="ship", stage="ship", task_id=task_id, repo_slug=repo_slug
    )
    post_issue_comment(
        issue_number,
        "ship",
        0,
        f"**[{repo_slug}] Shipped!**\n\n{result}",
        repo_slug=repo_slug,
    )

    # Track completion for fan-in
    _repo_go_verdicts.setdefault(task_id, set()).add(repo_slug)
    _repo_pr_urls.setdefault(task_id, {})[repo_slug] = result

    await _publish_log(
        js, "ship", f"{repo_slug} PR created: {result}", task_id, team_id, repo_slug
    )

    # Check fan-in: all repos shipped?
    expected = _expected_repos.get(task_id, set(REPOS.keys()))
    if _repo_go_verdicts.get(task_id, set()) >= expected:
        harness.log(
            "ship",
            f"{harness.GREEN}All {len(expected)} repo PRs created! Dispatching final Odysseus ship.{harness.NC}",
        )
        final_data = {
            **harness.prune_task_data(task_data),
            "repo_pr_urls": _repo_pr_urls.get(task_id, {}),
        }
        await harness.publish_json(
            js, f"hi.myrmidon.claude.ship-final.{task_id}", final_data
        )
    else:
        done = len(_repo_go_verdicts.get(task_id, set()))
        harness.log(
            "ship",
            f"[{repo_slug}] {done}/{len(expected)} repos shipped, waiting for others...",
        )

    harness.log_memory("ship")
    return task_data


async def stage_ship_odysseus(task_data: dict, js) -> dict:
    """Stage 5b: Final Odysseus PR — justfile delegation recipes + submodule pin updates."""
    task_id = task_data.get("task_id", "unknown")
    team_id = task_data.get("team_id", "unknown")
    issue_number = harness.resolve_issue_number(task_data)
    repo_pr_urls = task_data.get("repo_pr_urls", {})

    harness.log("ship-final", "Creating final Odysseus PR")
    harness.log_memory("ship-final")
    await _publish_log(js, "ship-final", "Creating Odysseus PR", task_id, team_id)

    pr_links = "\n".join(f"- **{slug}**: {url}" for slug, url in repo_pr_urls.items())
    shipped_paths = "\n".join(
        f"   git -C {REPOS[slug]['path']} fetch origin && git -C {REPOS[slug]['path']} checkout origin/main"
        for slug in repo_pr_urls
        if slug in REPOS
    )
    stage_paths = " ".join(
        REPOS[slug]["path"] for slug in repo_pr_urls if slug in REPOS
    )
    branch = f"feat/{TASK_SLUG}-odysseus"

    prompt = f"""You are the final shipping agent for the HomericIntelligence ecosystem.

Issue #{issue_number} — "{TASK_TITLE}". The per-repo PRs are done; now create the
final Odysseus meta-repo PR, including any Odysseus-root changes the issue calls
for (e.g. README/badge-table edits) plus submodule pin bumps for the shipped repos.

<issue>
{TASK_GOAL}
</issue>

Per-repo PRs already created:
{pr_links}

Steps:
1. git fetch origin main
2. git checkout -b {branch} origin/main
3. Make any Odysseus-root changes the issue requires (do this per the issue body).
4. Bump submodule pins for the repos that shipped:
{shipped_paths}
5. Stage: git add -A {stage_paths} (plus any Odysseus-root files you changed)
6. Commit with a subject summarizing the issue's Odysseus-level change, body:

   Closes #{issue_number}

   Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
7. Push: git push -u origin {branch}
8. Create PR: gh pr create --repo {harness.REPO} \\
     --title "<concise title for the Odysseus-level change>" \\
     --body "Closes #{issue_number}

<summary of the meta-repo change + the per-repo PRs below>
{pr_links}

Generated with [Claude Code](https://claude.com/claude-code)"

Output the PR URL."""

    result = await bounded_invoke_claude(
        prompt, scope="ship", stage="ship-final", task_id=task_id, repo_slug="odysseus"
    )
    post_issue_comment(
        issue_number, "ship-final", 0, f"**Odysseus shipped!**\n\n{result}"
    )

    # Publish completion
    await harness.publish_json(
        js,
        f"hi.tasks.{team_id}.{task_id}.completed",
        {
            "event": "task.completed",
            "data": {
                "team_id": team_id,
                "task_id": task_id,
                "result": result,
                "status": "completed",
                "repo_prs": repo_pr_urls,
            },
            "timestamp": harness.now_iso(),
        },
    )
    await _publish_log(js, "ship-final", f"Task complete: {result}", task_id, team_id)

    harness.log(
        "ship-final", f"{harness.GREEN}All done! Odysseus PR: {result}{harness.NC}"
    )
    harness.log_memory("ship-final")
    return task_data


# ─── Consumer Registration ──────────────────────────────────────────────────


def _build_consumers():
    """1 planner + 4x(test+impl+review) consumers + 1 ship-final."""
    stage_subjects: list[tuple[str, str, object]] = [
        ("claude-multi-planner", "hi.myrmidon.claude.plan.*", stage_plan),
    ]
    for repo_slug in REPOS:
        stage_subjects.extend(
            [
                (
                    f"claude-multi-tester-{repo_slug}",
                    f"hi.myrmidon.claude.test.{repo_slug}.*",
                    stage_test,
                ),
                (
                    f"claude-multi-impl-{repo_slug}",
                    f"hi.myrmidon.claude.implement.{repo_slug}.*",
                    stage_implement,
                ),
                (
                    f"claude-multi-reviewer-{repo_slug}",
                    f"hi.myrmidon.claude.review.{repo_slug}.*",
                    stage_review,
                ),
                (
                    f"claude-multi-shipper-{repo_slug}",
                    f"hi.myrmidon.claude.ship.{repo_slug}.*",
                    stage_ship_repo,
                ),
            ]
        )
    stage_subjects.append(
        (
            "claude-multi-shipper-odysseus",
            "hi.myrmidon.claude.ship-final.*",
            stage_ship_odysseus,
        ),
    )
    return stage_subjects


async def main():
    # Resolve the issue number eagerly — fail loudly when the task is
    # unresolvable (no silent default, issue #187).
    seed_issue_number = harness.resolve_issue_number({"issue_number": ISSUE_NUMBER})
    _load_task_goal(seed_issue_number)

    stage_subjects = _build_consumers()

    banner = [
        "",
        f"{harness.BOLD}{'=' * 60}{harness.NC}",
        f"{harness.BOLD}  Claude Myrmidon Multi — Multi-Repo Pipeline{harness.NC}",
        f"{harness.BOLD}{'=' * 60}{harness.NC}",
        f"  NATS: {harness.NATS_URL}",
        f"  Mode: {'DRY-RUN' if harness.DRY_RUN else 'LIVE'} | GitHub: {'DISABLED' if harness.NO_GITHUB else 'ENABLED'}",
        f"  Container: {CLAUDE_IMAGE} via {CONTAINER_RUNTIME}",
        f"  Repos: {', '.join(REPOS.keys())}",
        f"  Issue: #{seed_issue_number} | Max iterations: {harness.MAX_ITERATIONS}",
        f"  Stages: plan -> {len(REPOS)}x[test->impl->review] -> {len(REPOS)}x ship -> ship-final",
        f"  Consumers: {len(stage_subjects)}",
        f"{harness.BOLD}{'=' * 60}{harness.NC}",
        "",
    ]

    seed = None
    if os.environ.get("SEED", "1") == "1":
        seed_task_id = os.environ.get("TASK_ID", f"badge-{seed_issue_number}")
        seed_team_id = os.environ.get("TEAM_ID", "ecosystem")
        seed = {
            "task_id": seed_task_id,
            "team_id": seed_team_id,
            "issue_number": seed_issue_number,
        }

    await harness.run_harness(
        stage_subjects,
        seed=seed,
        banner=banner,
        log_fn=harness.log,
    )


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)

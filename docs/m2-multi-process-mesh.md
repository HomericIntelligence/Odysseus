# M2 — Single-Host Multi-Process Mesh Harness

Scope: the Odysseus e2e mesh harness, one process per role, against local NATS in
DRY_RUN. This is the M2 slice of ADR-020 (mesh distributed loop) and the story
carved out of `workflows/m2-single-host-multiprocess.yaml`. The Hephaestus
`hephaestus-mesh-worker` library is explicitly deferred to a separate M1 issue —
this doc describes what the Odysseus-side proof covers and what it does not.

## What ships

| Piece | File | Role |
|-------|------|------|
| Shared core | `e2e/harness.py` | One importable harness both CLIs depend on: config, logging, `invoke_claude`, `build_container_cmd`, stage handlers (plan → test → implement → review → ship), `ensure_streams`, `publish_json`/`publish_log`, `poll_consumers`, `run_harness`. |
| Single CLI | `e2e/claude-myrmidon.py` | Thin legacy-shape binding over the shared core (one process, all five stages, legacy flags). |
| Multi CLI | `e2e/claude-myrmidon-multi.py` | Thin scoped-shape binding over the shared core (multi-repo fan-out, `_scoped_cli`). |
| Mesh worker | `e2e/mesh-worker.py` | One process per role (plan / test / implement / review / ship). Subscribes one durable consumer per role (`mesh-worker-<role>`) and runs the shared stage handlers. |
| Mesh launcher | `e2e/mesh-launcher.py` | Spawns one process per role, waits for READY lines, publishes the seed trigger, waits for `hi.tasks.{team_id}.{task_id}.completed`, and — in `--chaos` mode — SIGKILLs the test-role worker mid-stage and respawns it. |
| Hermetic test | `e2e/test-m2-mesh.sh` | Temp NATS server, no live bus. Asserts the DRY_RUN ladder completes and the chaos case recovers. |

## Invariants

- **One process per role.** The launcher never collapses all roles into one
  process. Teardown is SIGTERM → SIGKILL per worker in the launcher's `finally`.
- **Durable consumers.** The worker registers `mesh-worker-<role>` as a durable
  pull consumer per role. Restarts re-deliver; at-least-once, never double-
  dispatch an in-flight lease.
- **No live bus in tests.** The hermetic test spins up a temp `nats-server` on a
  free port with an isolated store directory. Never point it at `localhost:4222`.
- **Seed after READY.** The launcher publishes the seed only after every worker
  prints its READY line to stdout. Consumers cannot drop the trigger before the
  ladder can consume it.
- **Same stage handlers.** The mesh worker runs the exact same stage handlers as
  the single-repo harness. Only the process layout differs (one process per
  stage instead of one process running five stages).
- **Honest boundary.** This is a harness-level proof. It does not wire the
  Hephaestus mesh-worker library (`[mesh]` extra + `hephaestus-mesh-worker`) —
  that stays with M1. It does not add label seeders or Argus log panels (out of
  scope for M2 per the workflow doc). Argus panels for `hi.logs.myrmidon.*` are
  not built here.

## Chaos case

`--chaos` gives the test-role worker a `MESH_STAGE_DELAY_MS=1500` in-flight
window. After the launcher waits ~0.6s post-seed, it SIGKILLs the test-role
worker (`returncode=-9`), respawns a replacement, and asserts:

1. The return code matches the expected SIGKILL.
2. The ladder still completes after the respawn.
3. The test-role worker is the only role killed (plan / test / implement /
   review / ship keeps consuming and emitting the completion event).

This is the M2 exit criterion from the milestone workflow: **killing any worker
mid-stage is recovered correctly by the seeder (restart = re-run holds across
processes).** Evidence in the hermetic test: `returncode=-9` + the
`RESTART = RE-RUN holds` line + the `Completed: task.completed` line.

## Run

Requires `nats-server` on PATH and `python3`. Hermetic test launches its own
temp server — never the live bus.

```bash
# Ladder only (DRY_RUN, no chaos):
bash e2e/test-m2-mesh.sh ladder
# or: just e2e-mesh-dry-run

# Chaos case only (SIGKILL mid-stage + respawn + recover):
bash e2e/test-m2-mesh.sh chaos
# or: just e2e-mesh-chaos

# Both (default):
bash e2e/test-m2-mesh.sh
```

Direct invocation (temp or local bus):

```bash
DRY_RUN=1 NO_GITHUB=1 python3 e2e/mesh-launcher.py \
    --nats-url nats://127.0.0.1:4222 \
    --issue-number <n> --task-id <task> --team-id ecosystem \
    --dry-run --completion-timeout 90

DRY_RUN=1 NO_GITHUB=1 python3 e2e/mesh-launcher.py \
    --nats-url nats://127.0.0.1:4222 \
    --issue-number <n> --chaos --stage-delay-ms 1500 \
    --kill-after-seconds 0.6
```

`--chaos` requires the `test` role to stay in-flight long enough for the kill;
`--stage-delay-ms` controls the window (1500ms default) and `--kill-after-seconds`
controls when the SIGKILL lands (0.6s default).

## Out of scope (explicit)

- Hephaestus `hephaestus-mesh-worker` library (`[mesh]` extra) — M1, separate issue.
- Argus panels for `hi.logs.myrmidon.*` — out of scope for M2.
- Label seeders, durable watch for in-flight leases, multi-host supervision — later
  milestones (M3+).
- Live dispatch against real repos — no live-dispatch runs in this proof.

# ADR 027: GitHub-Triggered Software Factory Contract

**Status:** Proposed

---

## Context

The mesh needs a long-lived software factory that turns a GitHub issue into
merged, verified delivery: research, research review, planning, plan review,
implementation, independent review, CI validation, and drive-green merge. The
legacy harnesses in `e2e/` prototype plan/test/implement/review/ship, but they
lack durable restart-safe state, research and plan-review stages, true
drive-green completion, and safe rework routing. Fleet already projects
Agamemnon resources and GitHub state, but no durable GitHub-triggered controller
exists.

Agamemnon is the sole orchestration authority; GitHub holds durable issues,
plans, reviews, pull requests, checks, and merge receipts. Keystone is event
transport only and is not a second scheduler. Hephaestus and the Myrmidons
execute stages. Nestor owns research content. Proteus produces CI/CD execution
evidence. Fleet projects state and sends explicit controls through Agamemnon
APIs. This ADR defines the contract these components implement; it does not
claim the components already conform.

Cross-repository changes must land through each submodule's own repository and
pull request process. This ADR does not authorize submodule pin bumps.

## Decision

### Ownership and authority

- Agamemnon owns task graph state, stage transitions, claims, generations,
  attempts, retry budgets, escalation, merge authorization, and admission.
- GitHub owns durable issue, plan, review, PR, check, and merge receipt
  records. Agamemnon projections are derived from GitHub readback.
- Workers submit `WorkRequest` records to Agamemnon admission. Workers never
  publish directly into another role's admitted work queue.
- Only Agamemnon publishes admitted role tasks to the mesh.
- Odysseus Fleet projects state and issues explicit control commands through
  Agamemnon APIs. The browser never mutates pipeline state directly.
- Argus/Grafana provides operational metrics and logs. Langfuse is deferred
  until Fleet and Argus cannot answer a required model-level question.

### Intake contract

- A repository must be on the factory allowlist.
- Work starts only when the issue is **assigned to the configured factory
  identity** and carries an eligible state label.
- `state:needs-research` replaces the earlier proposed `factory:ready` label.
- `state:needs-plan` admits planning directly and is the explicit
  research-bypass entry point for an issue that already has sufficient
  research.
- GitHub webhooks are the low-latency trigger. Polling reconciliation recovers
  lost, duplicate, or out-of-order events. Every handler is idempotent, and
  admission is deduplicated on the durable task identity.

### Label vocabulary and transitions

Exactly one authoritative `state:*` label is present on an issue. `attention:`
labels are orthogonal and never replace the stage label.

| Label | Meaning | Mesh action |
|---|---|---|
| `state:needs-research` | Research is requested | Admit a researcher |
| `state:research-no-go` | Independent research review rejected the current brief | Admit research rework with the findings |
| `state:research-go` | Research brief approved at a recorded digest | Admit a planner using that exact brief |
| `state:needs-plan` | Planning requested directly, or replanning required | Admit a planner; research is bypassed |
| `state:plan-no-go` | Independent plan review rejected the current plan | Admit plan rework with the findings |
| `state:plan-go` | Plan approved at a recorded digest | Admit an implementer |
| `state:implementation-no-go` | Implementation review rejected the current head | Admit implementation rework with the findings |
| `state:implementation-go` | Implementation review and required validation gates passed | Admit drive-green/merge-wait work |
| `state:skip` | Existing terminal skip behavior | No new work |

When Agamemnon admits rework or the next stage, it consumes the verdict label
and advances to the work-request state:

```text
research-no-go       -> needs-research  when research rework is admitted
research-go          -> needs-plan      when planning is admitted
plan-no-go           -> needs-plan      when plan rework is admitted
plan-go              -> plan-go         while implementation and review run
implementation-no-go -> plan-go         when implementation rework is admitted
```

`implementation-no-go -> plan-go` is valid because the approved plan remains
approved while its implementation is repaired. The original GO/NO-GO verdict,
artifact digest, reviewer, findings, and transition remain in durable history;
the label does not stay frozen for the dashboard to show what happened.

### Routing safety

- Route from the exact current state. Backward rework edges exist, so a global
  "highest rank wins" classifier is unsafe.
- Bind admission to the current artifact digest or PR head SHA.
- Give every verdict a durable identity and admit each verdict/stage/attempt
  combination once.
- Reject zero, duplicate, unknown, or malformed `state:*` labels.
- Never route `plan-go` or `implementation-go` back into planning merely
  because both are "past" planning.

### Verdicts, reviewer independence, and invalidation

- Research and plan approvals bind to immutable artifact digests. Implementation
  approval binds to the exact PR head SHA.
- Authors cannot produce independent approval for their own artifact or PR.
- A push, rebase, or base merge creates a new head and invalidates the prior
  implementation approval.
- Upstream defects route by finding type:
  - implementation defect -> `state:implementation-no-go` -> implementation pool
  - plan defect -> `state:plan-no-go` -> planning pool
  - requirements defect -> `state:research-no-go` -> research pool
- A worker cannot choose an upstream transition arbitrarily. Agamemnon
  validates the finding type and invalidates every downstream approval affected
  by it.
- CI and independent review run in parallel. CI and review are evidence gates;
  CI is not a separate canonical state-machine stage. A CI or review change
  produces a new head that requires fresh validation and fresh independent
  review.

### WorkRequest contract

A worker submits a `WorkRequest` to Agamemnon admission with at least:

- stable request/idempotency ID;
- repository, issue, and parent task;
- parent attempt and generation;
- requesting agent, role, session, and worker;
- request type: `rework`, `split`, `clarification`, `escalation`, or `child`;
- requested stage and role;
- affected artifact digest or PR head;
- review/findings reference for rework;
- clarification ID for an answer-dependent request;
- scope and requested budget;
- causation and correlation IDs for Fleet tracing.

Agamemnon rejects a request when the worker claim has expired, its generation
is stale, the artifact has changed, the request exceeds its role authority, an
equivalent request is already active, or the request exceeds its budget. A
retry with the same request ID returns the existing result instead of creating
another job.

Admission flow:

```text
Worker
  | WorkRequest
  v
Agamemnon admission
  | validate claim, role, generation, scope, evidence, budget, dedupe
  | persist request, transition, and outbox record
  v
Keystone role-addressed task queue
  |
  v
Available worker claims the job
```

Reviewer rework case: the implementation reviewer submits a NO-GO with
structured findings bound to the reviewed PR head. Agamemnon verifies reviewer
independence and that the head is current, records the verdict and label
durably, creates exactly one implementation-rework request, publishes it after
durable admission, and a different worker claims it with a new lease and
generation. That worker receives a fresh agent context, the approved plan,
review findings, and the existing branch/worktree. It pushes fixes to the same
PR where practical. The new head receives fresh independent review and fresh
required checks. Repeated failures consume the attempt budget and escalate to
`needs-human`; they do not loop forever.

### Clarification contract

- Any researcher, planner, implementer, or reviewer can return
  `clarification_needed` instead of a verdict or completion.
- Clarification uses the orthogonal label `attention:clarification`, not
  `state:needs-clarification`, so the saved stage label stays known.
- The request contains one stable question ID, the blocking decision, concise
  context and evidence, the artifact/head and stage it concerns, options with a
  recommended default where permitted, and exactly which dependent work pauses.
- Agamemnon validates the active claim and question scope, persists one pending
  question, pauses the dependent task or DAG branch, releases the worker claim
  and execution capacity, retains worktree and artifacts safely, adds
  `attention:clarification`, and publishes the question to the GitHub issue and
  Fleet.
- Internally Agamemnon records: execution `paused`, `waiting_on: human`,
  `resume_stage`, `question_id`, and `question_scope_revision` (a digest).
- Unrelated ready tasks continue. A paused task has no active agent and must
  not appear stale, failed, or unhealthy merely because no heartbeat is
  expected.
- Answers arrive through an authorized GitHub response or the Fleet control
  API and must reference the original question ID. Agamemnon verifies that the
  question is pending, the responder is authorized, the answer matches the
  question scope, the issue remains assigned to the factory and eligible for
  execution, and no newer question superseded it.
- Silence, timeouts, and unrelated issue comments never constitute answers or
  approval.
- Repeated worker requests while a question is pending reuse the existing
  question. Repeated answers are idempotent.
- After a durable answer: clarification-only resumes the saved stage with the
  same artifact and a fresh worker claim; a requirements change invalidates
  affected research/plan approvals and routes to the earliest affected stage;
  an answer that supersedes a prior decision marks the old question superseded
  so a late answer cannot authorize the wrong scope; an ineligible issue stays
  paused.

### Durability, leases, and generations

- Every durable admission or transition is written before dispatch or external
  mutation.
- Label projection uses one combined add/remove operation and verifies
  readback before mesh admission. A crash between label write and dispatch is
  reconciled by the outbox without duplicate labels, jobs, or claims.
- Delivery is at-least-once; every handler is idempotent. Leases and
  generations fence stale workers. A stale generation or expired claim is
  rejected.
- Attempt/remediation budgets are explicit. The initial default is three
  content-remediation rounds per stage, followed by `needs-human`. Transient
  infrastructure retries use a separate bounded backoff policy.

### Long-lived workers, fresh context

Worker supervisors are long-lived: they subscribe to role queues, hold leases,
generations, heartbeats, and capacity, and recover after process or host
restart. Agent context is fresh per task attempt and per review round, and
after every new PR head. A persistent implementation context is allowed only
within one remediation attempt where useful.

### Low-risk merge policy and drive-green

- Autonomous merge is allowed only for deterministic low-risk changes.
- Deterministic repository policy denies autonomous merge when work touches
  accepted ADRs or ADR acceptance, `.github/workflows/`, submodule pins or
  cross-submodule atomic changes, canonical NATS/Nomad configuration,
  credentials or secret-bearing configuration, or any repository-defined
  protected path.
- A model may escalate a seemingly low-risk change. It must not downgrade a
  deterministic high-risk classification.
- Immediately before merge, Agamemnon evaluates current-head required checks,
  unresolved review threads, rulesets, classic branch protection, merge queue
  ownership, signatures, and auto-merge ownership. Green CI never substitutes
  for independent review; review never substitutes for CI.
- Completion means verified merged delivery: authorized merge or queue
  admission, merged SHA readback, required post-merge validation, and issue
  closure. "PR created" or "agent finished" is not completion.

### Fleet projection

Fleet extends its existing React/Vite/SSE and Agamemnon polling projection. It
does not introduce another task database or scheduler. Task cards and detail
views show separate dimensions:

```text
Stage: Implementation review
GitHub gate: implementation-no-go
Mesh: Rework queued, attempt 3
Agent: implementation-worker-7, generation 12
Attention: Waiting for clarification Q-42
Freshness: Current
```

Useful real-time events include verdict recorded, rework requested and
admitted, queue publication confirmed, worker claimed/released, clarification
asked/answered/superseded, stage paused/resumed, new PR head and invalidated
approval, and retry budget exhausted.

- Keep workflow stage, assignment/claim, agent activity, worker health, review
  gate, CI state, merge state, and evidence freshness as separate fields.
- An active issue agent requires a canonical claimed session and recent
  observed model/tool activity. Assignment or an idle conversation is not
  active.
- A heartbeat proves liveness, not progress. Missing or stale evidence displays
  Unknown or Stale, never healthy.
- Pause, resume, retry, and cancel controls call Agamemnon. Reconnect does not
  replay writes.
- Secrets, raw private prompts, credentials, and protected workspace paths
  never enter GitHub metadata or browser events.

## Consequences

**Positive:**

- One declared state machine gives GitHub, Agamemnon, and Fleet a consistent
  contract and lets Fleet derive its board from Agamemnon's route table.
- Durable-before-dispatch admission, idempotency keys, and outbox reconciliation
  prevent duplicate agents, PRs, labels, and claims across retries and restarts.
- Fresh reviewer contexts and digest/head-bound verdicts prevent self-review and
  stale approvals.
- Clarification pause/resume frees worker capacity without losing the saved
  stage or blocking unrelated work.
- Deterministic low-risk policy bounds autonomous merge.

**Negative:**

- Cross-repository implementation lands through Agamemnon, Hephaestus, Nestor,
  and Odysseus repositories, which adds coordination cost. Mitigation: land the
  contract as this ADR and implement in small, dependency-ordered slices with
  the pure transition logic and tests first.
- Label projection and mesh admission cannot be atomic together. Mitigation:
  durable outbox records and readback reconciliation.
- Rework edges make rank-based routing unsafe and require exact-state routing
  with duplicate-label rejection.

**Neutral:**

- Consuming a GO/NO-GO verdict advances the `state:*` label to the next
  work-request state; the verdict remains in durable history and Fleet.
- CI is an evidence lane inside review and merge-wait, not a new canonical
  `state:*` stage.

## References

- [ADR-013](013-hmas-mesh-wire-contracts.md) — role-addressed subjects and
  task-fact contracts.
- [ADR-014](014-runnable-evidence-for-metric-claims.md) — runnable evidence
  policy.
- [ADR-021](021-fleet-execution-and-web-interface.md) — Fleet execution and web
  interface boundaries.
- [ADR-026](026-observed-interactive-attention.md) — observed interactive
  attention projection.
- [docs/architecture.md](../architecture.md) — current component ownership and
  proposed pipeline.
- [docs/homeric-fleet-plan.md](../homeric-fleet-plan.md) — durable orchestration
  and integration gates.

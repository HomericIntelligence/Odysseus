# ADR 026: Observed Interactive Sessions in the Fleet Attention View

**Status:** Proposed

---

## Context

An operator can have interactive Claude Code, Codex, and OpenCode sessions on a
laptop and on several Slurm clusters. These sessions already exist and can run
inside tmux allocations. They need one attention view that answers what is
running, what needs input, and what is stale. The existing sessions must not be
migrated merely to make them visible.

[ADR-021](021-fleet-execution-and-web-interface.md) proposes managed interactive
Codex conversations with Agamemnon admission, canonical ownership, Hephaestus
execution, private attachments, and Odysseus presentation. That managed lane
must retain its controls. An unmanaged interactive session has no task claim,
workspace lease, execution generation, or orchestration owner. Treating its
observations as managed Fleet records would create false ownership and unsafe
control authority.

Odysseus already consumes bounded Core NATS observations and presents live Fleet
state. A second dashboard, state database, scheduler, or task queue would
duplicate those responsibilities. Core observations are not durable history,
however, and a disconnected browser cannot infer missed transitions or process
liveness.

Cross-cluster compute-node reachability, deployed harness capabilities, NATS
role authorization, and remote private attachment still require runtime
verification. Proposed [ADR-024](024-one-homeric-nats-application-account.md)
requires explicit role authorization; a broad wildcard permission is not an
authorization design.

## Decision

Add an **observed interactive lane** to the Odysseus Fleet application. Keep it
separate from Agamemnon-admitted Fleet resources and from the active managed
agent count.

### Ownership and authority

- Odysseus owns the versioned observation projection, bounded Attention view,
  grouping, ordering, notifications, staleness, and coverage-gap presentation.
- Hephaestus owns harness observation adapters and their read-only provider
  reconciliation. Athena does not distribute a runtime adapter without a
  separate accepted change to its plugin-only distribution boundary.
- Agamemnon retains all admission, assignment, task, and managed command
  authority. An observed session cannot claim work or enable a managed command.
- Argus retains long-term observability history. Odysseus keeps only a bounded
  disposable presentation projection.
- Browser attachment and provider control are separate later decisions. They
  require authenticated private channels, current identity and freshness
  checks, explicit operator approval, stable command identities, and uncertain
  outcome reconciliation. Observation never authorizes input or execution.

### Observation contract

Publish full-state interactive observations on Core NATS under:

```text
hi.fleet.observations.interactive.v1.{cluster}.{account_tier}.{harness}.{session_token}
```

The payload uses `interactive.schema = hi/fleet-interactive/v1`. The transport
subject is authoritative for cluster, account tier, harness, and session token;
the payload must match it. The envelope also carries event identity, observation
time, native session and agent identities, node and optional Slurm job identity,
adapter instance, session epoch, positive sequence, provider activity and state,
and source health. The native session identifier is not placed in the subject.

Every observation is a complete sanitized state snapshot for one native session
and agent. Emit a heartbeat at least every 30 seconds. A session epoch changes
when the adapter cannot continue the old sequence domain. Reject stale epochs,
duplicates, and old sequence numbers. Expose sequence gaps and bounded replay
windows; do not claim exact-once delivery or unbounded replay protection.

Writers validate every known field. Readers tolerate additive unknown optional
fields but reject invalid known fields and unsupported schema versions. A
meaning, type, unit, identity, or required-field change requires a new schema
version. A subject version alone does not version the payload.

The summary is optional, bounded, and explicitly labelled as redacted event or
heuristic metadata. Prompts, model output, tool arguments and results, terminal
bytes, diffs, credentials, permission answers, and raw transcripts are not valid
observation fields and must not enter NATS, Argus, SSE snapshots, or browser
storage.

### State and reconnect semantics

The projection derives `blocked_question`, `waiting_input`, `stuck`, `error`,
`working`, `idle`, `done`, `offline`, or `unknown` separately from source health
and freshness. A normal provider turn stop is idle, not session termination. An idle turn can
carry an optional `completed`, `failed`, `cancelled`, or `interrupted` outcome.
A failed outcome maps to error attention and an interrupted outcome maps to
waiting-input attention; other outcomes are valid only with idle activity.
Stuck is a heuristic with visible non-progress evidence, not provider truth.

After three missing heartbeat intervals, mark the last state stale. Missing
heartbeats never prove offline. Offline requires an explicit session-end event
or corroborated termination of the Slurm allocation identified by `slurmJobId`.
A `slurm_job_end` observation without that identity is invalid. Disconnect, stale,
gap, and unknown remain visible. Reconnect uses fresh full-state heartbeats and
read-only provider
reconciliation; it does not replay writes or invent missed history.

The initial transport remains Core NATS. Do not add SQLite, a JetStream key-value
store, a durable work consumer, or a second canonical state store. Add retained
history only through Argus or a separately reviewed observation-retention
design.

### Deployment boundary

Prefer authenticated allocation-local Keystone forwarding when compute nodes
cannot reach the hub directly. Login-node operations remain transient; this
proposal does not authorize a permanent login-node daemon. Multi-cluster
publication requires deployed TLS, explicit per-role subject authorization, and
publish-to-receive verification. A proposal or local fixture does not establish
those controls.

Native Claude Code and Codex hooks and the OpenCode V2 event/API surface are the
preferred observation sources after deployed-version probes. Read-only log or
tmux capture is a labelled compatibility fallback. tmux attach never creates a
replacement session or establishes execution authority.

### Managed Fleet convergence

A managed Codex conversation continues to use canonical Agamemnon resources,
Hephaestus ownership, and private controls. An unmanaged observed session cannot
be promoted by a label or browser action. Promotion, if implemented later,
requires a new admitted session and an explicit identity handoff; the two lanes
must not share ownership silently.

## Consequences

**Positive:**

- Existing sessions become visible without migration or false task ownership.
- One Odysseus view supports managed work and unmanaged attention without
  duplicating the dashboard or scheduler.
- Full-state heartbeats make laptop reconnect useful without durable replay.
- Explicit identity, freshness, redaction, and source-health boundaries reduce
  cross-account confusion and unsafe control claims.
- Provider adapters can evolve behind one versioned observation contract.

**Negative:**

- Core observation loss can omit transitions; the view must retain gaps and
  stale indicators rather than provide exact history.
- Native harness hooks require deployed-version and trust-policy validation.
- Cross-cluster rollout depends on NATS authorization and allocation attachment
  work outside this proposal.
- Observed and managed sessions require deliberate UI separation so operators
  do not mistake observation for admission or control.
- Browser attachment and native replies remain unavailable until their separate
  security and provider contracts pass review.

**Neutral:**

- The Attention projection uses the existing Odysseus SSE snapshot mechanism.
- The existing broad observation subscriber can receive the new subject when its
  credentials permit it; an attention-only subscriber can use the narrower
  interactive prefix.
- Existing observation-history cache schema remains unchanged. Observed
  attention state is memory-only until fresh observations reconcile it.
- No canonical NATS configuration or provider repository is changed by this ADR.

## References

- [ADR-005](005-nats-subject-schema.md) — accepted base NATS subject schema;
  this proposal adds a separate observation contract without editing it.
- [ADR-021](021-fleet-execution-and-web-interface.md) — proposed managed Fleet
  execution, interactive Codex, and private attachment architecture.
- [ADR-024](024-one-homeric-nats-application-account.md) — proposed NATS
  application account and explicit per-role authorization.
- [NATS subject reference](../nats-subjects.md) — wire subject and payload
  compatibility rules.
- [Fleet implementation plan](../homeric-fleet-plan.md) — managed execution and
  acceptance gates that remain independent of observed-session visibility.

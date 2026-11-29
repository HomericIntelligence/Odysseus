# NATS Subject Schema

Central reference for the HomericIntelligence NATS event bus. See [ADR 005](adr/005-nats-subject-schema.md) for decision context.

## Subject Patterns

| Pattern | Published By | Consumed By | Description |
|---|---|---|---|
| `hi.agents.{host}.{name}.created` | Hermes | Argus, Telemachy | Agent registered |
| `hi.agents.{host}.{name}.updated` | Hermes | Argus | Agent state changed |
| `hi.agents.{host}.{name}.deleted` | Hermes | Argus, Telemachy | Agent removed |
| `hi.tasks.{team_id}.{task_id}.updated` | Hermes | Keystone, Argus | Task status changed |
| `hi.tasks.{team_id}.{task_id}.completed` | Hermes | Keystone, Argus | Task completed |
| `hi.tasks.{team_id}.{task_id}.failed` | Hermes | Keystone, Argus | Task failed |
| `hi.fleet.observations.interactive.v1.{cluster}.{account_tier}.{harness}.{session_token}` | Hephaestus observation adapters (Proposed ADR-026) | Odysseus Attention projection | Sanitized unmanaged interactive-session state; never work delivery |

## Message Payload Schema

All NATS messages follow a standard envelope structure:

```json
{
  "event": "task.completed",
  "data": { /* event-specific fields */ },
  "timestamp": "2026-04-23T15:30:00Z"
}
```

The `timestamp` field is ISO-8601 formatted UTC. The `data` object contains event-specific fields; **note that `status` is nested inside `data`, not at the top level**.

Pipeline dispatch packets (`hi.myrmidon.pipeline.*`) are governed by the versioned JSON Schema [`configs/schemas/dispatch-envelope.hi-v1.schema.json`](../configs/schemas/dispatch-envelope.hi-v1.schema.json) (`hi/v1`, per ADR-013 §3 and ADR-020 §6).

### Observed interactive attention (Proposed ADR-026)

The interactive observation contract is presentation-only. It does not create a
Fleet session, task claim, workspace lease, execution generation, or command
authority. It uses Core NATS, not a JetStream work consumer or durable store.

The transport subject is authoritative for `cluster`, `account_tier`, `harness`,
and `session_token`; the corresponding payload fields must match exactly.
Subject tokens use bounded lowercase DNS-style identities, except the session
token, which can also contain underscore. The native session ID stays in the
payload. `account_tier` is `root`, `admin`, or `user`.

A direct NATS payload has this shape:

```json
{
  "source": "hephaestus",
  "target": "odysseus",
  "eventId": "01JCEXAMPLE000000000000000",
  "operation": "snapshot",
  "observedAt": "2026-11-26T14:03:11.000Z",
  "sessionId": "native-session-123",
  "agentId": "main",
  "host": "cn042",
  "interactive": {
    "schema": "hi/fleet-interactive/v1",
    "cluster": "cluster-a",
    "accountTier": "admin",
    "unixUser": "service-admin",
    "harness": "claude-code",
    "harnessVersion": "2.1.4",
    "sessionToken": "session-token-1",
    "node": "cn042",
    "slurmJobId": "88421",
    "adapterInstanceId": "adapter-instance-1",
    "sessionEpoch": "adapter-epoch-1",
    "sequence": 42,
    "activity": "waiting_approval",
    "since": "2026-11-26T14:02:40.000Z",
    "progressAt": "2026-11-26T14:02:40.000Z",
    "summary": "Permission requested",
    "summaryKind": "redacted-event",
    "sourceState": "permission_prompt",
    "sourceHealth": "connected"
  }
}
```

`sequence` is positive and scoped to session, agent, and session epoch. Each
message contains the complete current sanitized state for that agent, including
heartbeats. Send a heartbeat at least every 30 seconds. Change `sessionEpoch`
when an adapter cannot preserve the old sequence domain. Readers reject old
epochs, duplicates, and non-increasing sequences and expose sequence gaps.
Three missed heartbeat intervals make state stale, not offline. Offline requires
`sourceState = session_end` or `sourceState = slurm_job_end` corroborated by the
terminated Slurm allocation identified in `slurmJobId`. A Slurm termination
observation without that allocation identity is invalid.

`activity` uses the Fleet observation activity vocabulary. An optional `outcome`
is `completed`, `failed`, `cancelled`, or `interrupted` and is valid only with
`activity: idle`. Failed outcomes require error attention; interrupted outcomes
require user attention. `sourceState` retains a bounded provider event name.
`progressAt`, `repeatedToolCount`, and
`errorRepeatCount` are optional non-progress evidence. `sourceHealth` is
`connected`, `degraded`, or `disconnected`. `summaryKind` is `none`,
`redacted-event`, or `redacted-heuristic`; `summary` is bounded text. A redacted
kind requires a summary; `none` prohibits one. Raw prompts, model output, tool
data, transcripts, terminal bytes, diffs,
credentials, and approval answers are prohibited.

Writers validate every known field. Readers ignore additive unknown optional
fields but reject invalid known fields, subject mismatches, and unsupported
`interactive.schema` versions. Changed field meaning, type, unit, identity, or
requiredness needs a new payload and subject version. The existing history cache
schema `hi/odysseus/observation-history/v1` is separate and does not persist this
projection.

For a trusted stdio frame, wrap the same object as
`{"type":"observation","subject":"<full-subject>","observation":{...}}`.
The stdio subject is required for interactive observations because no NATS
transport subject exists. Each writer still needs a private frame-aware pipe.

### Event-Specific Data Fields

**task.created**
```json
{
  "event": "task.created",
  "data": {
    "task_id": "task-uuid",
    "team_id": "team-id",
    "title": "Task title",
    "description": "Task description",
    "status": "backlog",
    "assigned_to": null
  },
  "timestamp": "2026-04-23T15:30:00Z"
}
```

**task.updated**
```json
{
  "event": "task.updated",
  "data": {
    "task_id": "task-uuid",
    "team_id": "team-id",
    "status": "in_progress",
    "assigned_to": "agent-id",
    "changes": ["status", "assigned_to"]
  },
  "timestamp": "2026-04-23T15:30:00Z"
}
```

**task.completed**
```json
{
  "event": "task.completed",
  "data": {
    "task_id": "task-uuid",
    "team_id": "team-id",
    "status": "completed",
    "result": "Task completed successfully",
    "completed_at": "2026-04-23T15:35:00Z"
  },
  "timestamp": "2026-04-23T15:35:00Z"
}
```

**task.failed**
```json
{
  "event": "task.failed",
  "data": {
    "task_id": "task-uuid",
    "team_id": "team-id",
    "status": "failed",
    "error": "Task execution failed",
    "error_code": "EXECUTION_ERROR",
    "failed_at": "2026-04-23T15:35:00Z"
  },
  "timestamp": "2026-04-23T15:35:00Z"
}
```

**agent.created**
```json
{
  "event": "agent.created",
  "data": {
    "host": "hostname",
    "name": "agent-name",
    "type": "agent-type",
    "capabilities": ["cap1", "cap2"]
  },
  "timestamp": "2026-04-23T15:30:00Z"
}
```

**agent.removed**
```json
{
  "event": "agent.removed",
  "data": {
    "host": "hostname",
    "name": "agent-name",
    "removed_at": "2026-04-23T15:35:00Z"
  },
  "timestamp": "2026-04-23T15:35:00Z"
}
```

## JetStream Streams

| Stream | Subjects | Created By |
|---|---|---|
| `homeric-agents` | `hi.agents.>` | Hermes (on startup) |
| `homeric-tasks` | `hi.tasks.>` | Hermes (on startup) |

## Durable Consumers

| Consumer Name | Stream | Service | Purpose |
|---|---|---|---|
| `keystone-dag` | `homeric-tasks` | Keystone | DAG advancement on task completion |

## Subscription Examples

```python
# Subscribe to all task events (wildcard)
await js.subscribe("hi.tasks.>", durable="my-consumer", cb=handler)

# Subscribe to events for a specific team
await js.subscribe("hi.tasks.team-42.>", cb=handler)

# Subscribe to only completions across all teams
await js.subscribe("hi.tasks.*.*.completed", cb=handler)

# Core telemetry only: no durable consumer and no work ACK.
await nats.subscribe("hi.fleet.observations.interactive.v1.>", cb=handler)
```

The combined Odysseus observer currently subscribes to
`hi.fleet.observations.>`, which includes the interactive prefix when authorized.
An attention-only observer can use the narrower subscription above. Deployment
must grant explicit publisher and subscriber role permissions; wildcard
subscription syntax alone grants no authorization.

## Task Status Lifecycle

All tasks follow a canonical lifecycle with eight possible statuses:

| Status | Category | Description | NATS Event |
|---|---|---|---|
| `backlog` | Initial | Task created but not yet scheduled | task.created |
| `pending` | Active | Task scheduled and awaiting assignment | (task.updated) |
| `in_progress` | Active | Task assigned and execution underway | (task.updated) |
| `review` | Active | Task execution complete, awaiting human review | (task.updated) |
| `completed` | Terminal (success) | Task completed successfully | **task.completed** |
| `failed` | Terminal (failure) | Task execution failed | **task.failed** |
| `error` | Terminal (system error) | Task encountered unrecoverable system error | (task.failed) |
| `cancelled` | Terminal (manual) | Task manually cancelled before completion | (task.updated) |

**Transition Rules:**
- Initial state: `backlog`
- Active states flow: `backlog` → `pending` → `in_progress` → (`review`) → terminal
- Terminal states are final: no transitions out
- Only `completed` and `failed` trigger dedicated NATS events; other transitions use `task.updated`

**Canonical Source of Truth:**
This lifecycle is the authoritative specification for the HomericIntelligence ecosystem. Keystone, Telemachy, Agamemnon, and Hermes must conform to these statuses and transition rules. Keystone advances DAGs when tasks reach terminal states (`completed`, `failed`, `error`, `cancelled`).

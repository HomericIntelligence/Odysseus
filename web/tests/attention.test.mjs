import { test } from "node:test";
import assert from "node:assert/strict";
import { FleetView } from "../server/view.mjs";
import { activeAgentCount } from "../src/selectors.ts";
import {
  interactiveObservation,
  interactiveSubject as subject,
  observedAt,
} from "./attention-fixture.mjs";

const now = Date.parse(observedAt);

function viewAt(start = now) {
  let current = start;
  return {
    view: new FleetView({ now: () => current }),
    advance(milliseconds) {
      current += milliseconds;
    },
  };
}

test("interactive observations form a separate attention projection without managed ownership", () => {
  const view = new FleetView({ now: () => now });

  assert.equal(view.observe(interactiveObservation(), subject), true);

  const snapshot = view.snapshot();
  assert.deepEqual(snapshot.items, []);
  assert.equal(activeAgentCount(snapshot.items, now), 0);
  assert.equal(snapshot.attention.sessions.length, 1);
  assert.equal(snapshot.attention.sessions[0].sessionId, "session-123");
  assert.equal(
    snapshot.attention.sessions[0].attentionState,
    "blocked_question",
  );
  assert.equal(snapshot.attention.sessions[0].managed, false);
  assert.equal(snapshot.attention.sessions[0].freshness, "fresh");
});

test("attention states preserve turn completion, explicit session end, and source health", () => {
  const { view } = viewAt();
  const cases = [
    ["waiting_approval", "permission_prompt", "blocked_question"],
    ["waiting_input", "idle_prompt", "waiting_input"],
    ["interrupted", "interrupt", "waiting_input"],
    ["failed", "tool_error", "error"],
    ["model_working", "stop", "working"],
    ["tool_running", "pre_tool_use", "working"],
    ["succeeded", "stop", "idle"],
    ["idle", "notification", "idle"],
    ["succeeded", "session_end", "done"],
    ["disconnected", "session_end", "offline"],
    ["disconnected", "slurm_job_end", "offline"],
  ];

  for (const [index, [activity, sourceState, expected]] of cases.entries()) {
    assert.equal(
      view.observe(
        interactiveObservation({
          eventId: `${activity}-${sourceState}`,
          interactive: { activity, sourceState, sequence: index + 1 },
        }),
        subject,
      ),
      true,
      `${activity}/${sourceState}`,
    );
    const session = view.snapshot().attention.sessions[0];
    assert.equal(session.attentionState, expected);
    assert.equal(session.managed, false);
  }
});

test("idle turn outcomes preserve failure and interruption attention", () => {
  const { view } = viewAt();
  const cases = [
    ["failed", "error"],
    ["interrupted", "waiting_input"],
    ["completed", "idle"],
    ["cancelled", "idle"],
  ];

  for (const [index, [outcome, expected]] of cases.entries()) {
    assert.equal(
      view.observe(
        interactiveObservation({
          eventId: `outcome-${outcome}`,
          interactive: {
            activity: "idle",
            outcome,
            sourceState: "post_model_request",
            sequence: index + 1,
          },
        }),
        subject,
      ),
      true,
      outcome,
    );
    const session = view.snapshot().attention.sessions[0];
    assert.equal(session.activity, "idle");
    assert.equal(session.outcome, outcome);
    assert.equal(session.attentionState, expected);
  }
});

test("outcomes reject unsupported values and non-idle activity", () => {
  const { view } = viewAt();
  for (const [index, interactive] of [
    { activity: "idle", outcome: "error" },
    { activity: "model_working", outcome: "failed" },
  ].entries()) {
    assert.equal(
      view.observe(
        interactiveObservation({
          eventId: `invalid-outcome-${index}`,
          interactive: { ...interactive, sequence: index + 1 },
        }),
        subject,
      ),
      false,
    );
  }
  assert.equal(view.snapshot().attention.sessions.length, 0);
  assert.equal(view.snapshot().attention.invalid, 2);
});

test("missing heartbeats become stale but never imply offline", () => {
  const { view, advance } = viewAt();
  view.observe(
    interactiveObservation({ interactive: { activity: "model_working" } }),
    subject,
  );

  advance(90000);
  assert.equal(view.snapshot().attention.sessions[0].freshness, "fresh");
  advance(1);
  const session = view.snapshot().attention.sessions[0];
  assert.equal(session.freshness, "stale");
  assert.equal(session.attentionState, "working");
  assert.notEqual(session.attentionState, "offline");
});

test("sequence and epoch ordering reject replay without rejecting a new adapter epoch", () => {
  const view = new FleetView({ now: () => now });
  const event = (sequence, sessionEpoch, eventId, summary) =>
    interactiveObservation({
      eventId,
      interactive: { sequence, sessionEpoch, summary },
    });

  assert.equal(
    view.observe(event(8, "epoch-1", "event-8", "new"), subject),
    true,
  );
  assert.equal(
    view.observe(event(7, "epoch-1", "event-7", "old"), subject),
    false,
  );
  assert.equal(
    view.observe(event(8, "epoch-1", "event-8", "duplicate"), subject),
    false,
  );
  assert.equal(
    view.observe(event(1, "epoch-2", "event-1-new", "restarted"), subject),
    true,
  );
  assert.equal(
    view.observe(event(9, "epoch-1", "event-9", "late old epoch"), subject),
    false,
  );

  const session = view.snapshot().attention.sessions[0];
  assert.equal(session.summary, "restarted");
  assert.equal(session.sequence, 1);
  assert.equal(session.sessionEpoch, "epoch-2");
  assert.equal(view.snapshot().attention.gaps, 0);
});

test("a sequence gap is visible and the next contiguous heartbeat restores continuity", () => {
  const view = new FleetView({ now: () => now });
  view.observe(interactiveObservation(), subject);
  view.observe(
    interactiveObservation({
      eventId: "event-3",
      interactive: { sequence: 3 },
    }),
    subject,
  );
  assert.equal(view.snapshot().attention.sessions[0].continuity, "gap");
  assert.equal(view.snapshot().attention.gaps, 1);

  view.observe(
    interactiveObservation({
      eventId: "event-4",
      interactive: { sequence: 4 },
    }),
    subject,
  );
  assert.equal(view.snapshot().attention.sessions[0].continuity, "ok");
  assert.equal(view.snapshot().attention.gaps, 1);
});

test("session, agent, and adapter identities cannot collapse parallel agents", () => {
  const view = new FleetView({ now: () => now });
  view.observe(interactiveObservation(), subject);
  view.observe(
    interactiveObservation({
      eventId: "subagent-1",
      agentId: "researcher",
      interactive: { agentId: "researcher", sequence: 2 },
    }),
    subject,
  );

  const otherSubject = subject.replace("session-token-1", "session-token-2");
  view.observe(
    interactiveObservation({
      eventId: "session-2",
      sessionId: "session-456",
      interactive: { sessionToken: "session-token-2" },
    }),
    otherSubject,
  );

  const sessions = view.snapshot().attention.sessions;
  assert.equal(sessions.length, 3);
  assert.deepEqual(
    new Set(sessions.map((session) => session.id)),
    new Set([
      "cluster-a/admin/claude-code/session-token-1/main",
      "cluster-a/admin/claude-code/session-token-1/researcher",
      "cluster-a/admin/claude-code/session-token-2/main",
    ]),
  );
});

test("stuck detection requires fresh progress evidence or repeated non-progress", () => {
  const { view, advance } = viewAt();
  view.observe(
    interactiveObservation({
      interactive: {
        activity: "model_working",
        progressAt: "2026-11-26T13:50:00.000Z",
      },
    }),
    subject,
  );
  assert.equal(view.snapshot().attention.sessions[0].attentionState, "stuck");
  assert.match(view.snapshot().attention.sessions[0].stuckReason, /progress/);

  advance(90001);
  assert.equal(view.snapshot().attention.sessions[0].attentionState, "working");
  assert.equal(view.snapshot().attention.sessions[0].freshness, "stale");
});

test("the wire boundary validates identity, tolerates additive fields, and drops private payloads", () => {
  const view = new FleetView({ now: () => now });
  const accepted = interactiveObservation({
    interactive: {
      futureField: { tolerated: true },
      prompt: "must not reach the snapshot",
    },
  });
  assert.equal(view.observe(accepted, subject), true);
  const serialized = JSON.stringify(view.snapshot().attention);
  assert.equal(serialized.includes("must not reach the snapshot"), false);
  assert.equal(serialized.includes("futureField"), false);

  const invalidCases = [
    [
      interactiveObservation({ eventId: "wrong-subject" }),
      subject.replace("admin", "user"),
    ],
    [
      interactiveObservation({
        eventId: "bad-schema",
        interactive: { schema: "v2" },
      }),
      subject,
    ],
    [
      interactiveObservation({
        eventId: "bad-sequence",
        interactive: { sequence: 0 },
      }),
      subject,
    ],
    [
      interactiveObservation({
        eventId: "bad-summary",
        interactive: { summaryKind: "raw-prompt" },
      }),
      subject,
    ],
    [
      interactiveObservation({
        eventId: "bad-harness",
        interactive: { harness: "codex" },
      }),
      subject,
    ],
  ];
  for (const [input, inputSubject] of invalidCases)
    assert.equal(view.observe(input, inputSubject), false);

  assert.equal(view.snapshot().attention.sessions.length, 1);
  assert.equal(view.snapshot().attention.invalid, invalidCases.length);
});

test("full heartbeats replace optional state and adapter changes require a new epoch", () => {
  const view = new FleetView({ now: () => now });
  view.observe(
    interactiveObservation({
      interactive: {
        activity: "model_working",
        repeatedToolCount: 3,
        progressAt: "2026-11-26T14:03:10.000Z",
      },
    }),
    subject,
  );
  assert.equal(view.snapshot().attention.sessions[0].attentionState, "stuck");

  assert.equal(
    view.observe(
      interactiveObservation({
        eventId: "adapter-conflict",
        interactive: { sequence: 2, adapterInstanceId: "adapter-2" },
      }),
      subject,
    ),
    false,
  );
  assert.equal(view.snapshot().attention.invalid, 1);

  assert.equal(
    view.observe(
      interactiveObservation({
        eventId: "next-epoch",
        interactive: {
          adapterInstanceId: "adapter-2",
          sessionEpoch: "epoch-2",
          sequence: 1,
          activity: "model_working",
          summary: undefined,
          summaryKind: "none",
        },
      }),
      subject,
    ),
    true,
  );
  const session = view.snapshot().attention.sessions[0];
  assert.equal(session.attentionState, "working");
  assert.equal(session.summary, undefined);
  assert.equal(session.progressAt, undefined);
  assert.equal(session.repeatedToolCount, undefined);
});

test("heartbeat age, terminal state, and replay bounds expose coverage honestly", () => {
  let clock = now;
  const view = new FleetView({ now: () => clock });
  view.observe(interactiveObservation(), subject);
  clock = Date.parse(observedAt) + 120000;
  assert.equal(
    view.observe(
      interactiveObservation({
        eventId: "delayed",
        interactive: { sessionEpoch: "epoch-delayed", sequence: 1 },
      }),
      subject,
    ),
    true,
  );
  assert.equal(view.snapshot().attention.sessions[0].freshness, "stale");

  view.observe(
    interactiveObservation({
      eventId: "terminal",
      interactive: {
        sessionEpoch: "epoch-delayed",
        sequence: 2,
        activity: "succeeded",
        sourceState: "session_end",
        sourceHealth: "disconnected",
      },
    }),
    subject,
  );
  assert.equal(view.snapshot().attention.sessions[0].attentionState, "done");
  assert.equal(view.snapshot().attention.sessions[0].freshness, "stale");
});

test("wire identities reject subject wildcards and future progress evidence", () => {
  const view = new FleetView({ now: () => now });
  assert.equal(
    view.observe(
      interactiveObservation({ interactive: { sessionToken: "session>*" } }),
      "hi.fleet.observations.interactive.v1.cluster-a.admin.claude-code.session>*",
    ),
    false,
  );
  assert.equal(
    view.observe(
      interactiveObservation({
        interactive: { progressAt: "2026-11-26T14:04:00.000Z" },
      }),
      subject,
    ),
    false,
  );
  assert.equal(
    view.observe(
      interactiveObservation({
        interactive: { sessionToken: "Session-Token" },
      }),
      "hi.fleet.observations.interactive.v1.cluster-a.admin.claude-code.Session-Token",
    ),
    false,
  );
  assert.equal(view.snapshot().attention.sessions.length, 0);
  assert.equal(view.snapshot().attention.invalid, 3);
});

test("the projection and retired-source replay window are bounded", () => {
  const view = new FleetView({ now: () => now, attentionSessionLimit: 2 });
  const observeSession = (number, sequence = 1) => {
    const sessionToken = `session-token-${number}`;
    return view.observe(
      interactiveObservation({
        eventId: `event-${number}-${sequence}`,
        sessionId: `session-${number}`,
        interactive: { sessionToken, sequence },
      }),
      subject.replace("session-token-1", sessionToken),
    );
  };
  assert.equal(observeSession(1), true);
  assert.equal(observeSession(2), true);
  assert.equal(observeSession(3), true);
  const attention = view.snapshot().attention;
  assert.equal(attention.sessions.length, 2);
  assert.equal(attention.dropped, 1);
  assert.equal(attention.replayWindow.sessions, 2);
  assert.equal(attention.replayWindow.sources, 4);
  assert.equal(
    view.observe(
      interactiveObservation({
        eventId: "late-old-sequence",
        sessionId: "session-1",
        interactive: { sessionToken: "session-token-1", sequence: 1 },
      }),
      subject,
    ),
    false,
  );
  assert.equal(observeSession(1, 2), true);
  assert.equal(view.snapshot().attention.dropped, 2);
});

test("a retired epoch cannot return under a different adapter identity", () => {
  const view = new FleetView({ now: () => now });
  const event = (sessionEpoch, adapterInstanceId, sequence, eventId) =>
    interactiveObservation({
      eventId,
      interactive: { sessionEpoch, adapterInstanceId, sequence },
    });

  assert.equal(
    view.observe(event("epoch-1", "adapter-1", 8, "e1"), subject),
    true,
  );
  assert.equal(
    view.observe(event("epoch-2", "adapter-2", 1, "e2"), subject),
    true,
  );
  assert.equal(
    view.observe(event("epoch-1", "adapter-3", 9, "replay"), subject),
    false,
  );
  assert.equal(view.snapshot().attention.sessions[0].sessionEpoch, "epoch-2");
  assert.equal(
    view.observe(event("epoch-2", "adapter-2", 2, "e3"), subject),
    true,
  );
});

test("eviction preserves epoch retirement and same-epoch adapter binding", () => {
  const view = new FleetView({ now: () => now, attentionSessionLimit: 1 });
  const event = (
    sessionToken,
    sessionEpoch,
    adapterInstanceId,
    sequence,
    eventId,
  ) =>
    interactiveObservation({
      eventId,
      sessionId: sessionToken,
      interactive: { sessionToken, sessionEpoch, adapterInstanceId, sequence },
    });
  const subjectFor = (sessionToken) =>
    subject.replace("session-token-1", sessionToken);

  assert.equal(
    view.observe(
      event("session-token-1", "epoch-1", "adapter-1", 1, "first"),
      subject,
    ),
    true,
  );
  assert.equal(
    view.observe(
      event("session-token-2", "epoch-1", "adapter-1", 1, "evict"),
      subjectFor("session-token-2"),
    ),
    true,
  );
  assert.equal(
    view.observe(
      event("session-token-1", "epoch-2", "adapter-2", 1, "return"),
      subject,
    ),
    true,
  );
  assert.equal(
    view.observe(
      event("session-token-1", "epoch-1", "adapter-1", 2, "old-source"),
      subject,
    ),
    false,
  );
  assert.equal(view.snapshot().attention.sessions[0].sessionEpoch, "epoch-2");

  const conflict = new FleetView({ now: () => now, attentionSessionLimit: 1 });
  assert.equal(
    conflict.observe(
      event("session-token-1", "epoch-1", "adapter-1", 1, "conflict-first"),
      subject,
    ),
    true,
  );
  assert.equal(
    conflict.observe(
      event("session-token-2", "epoch-1", "adapter-1", 1, "conflict-evict"),
      subjectFor("session-token-2"),
    ),
    true,
  );
  assert.equal(
    conflict.observe(
      event("session-token-1", "epoch-1", "adapter-2", 2, "conflict-return"),
      subject,
    ),
    false,
  );
  assert.equal(conflict.snapshot().attention.invalid, 1);
});

test("source health is scoped across clusters and safe for prototype-named adapters", () => {
  const view = new FleetView({ now: () => now });
  const otherSubject = subject.replace("cluster-a", "cluster-b");
  view.observe(
    interactiveObservation({
      interactive: {
        adapterInstanceId: "constructor",
        sourceHealth: "connected",
      },
    }),
    subject,
  );
  view.observe(
    interactiveObservation({
      eventId: "other-cluster",
      interactive: {
        cluster: "cluster-b",
        adapterInstanceId: "constructor",
        sourceHealth: "degraded",
      },
    }),
    otherSubject,
  );

  const sources = view.snapshot().attention.sources;
  assert.equal(Object.keys(sources).length, 2);
  assert.deepEqual(
    Object.values(sources)
      .map((source) => source.sourceHealth)
      .sort(),
    ["connected", "degraded"],
  );
});

test("timestamps are UTC ISO evidence and Slurm offline requires an allocation identity", () => {
  const view = new FleetView({ now: () => now });
  const invalid = [
    interactiveObservation({ observedAt: "11/26/2026" }),
    interactiveObservation({
      eventId: "offset-time",
      observedAt: "2026-11-26T14:03:11+00:00",
    }),
    interactiveObservation({
      eventId: "progress-after-snapshot",
      interactive: { progressAt: "2026-11-26T14:03:12.000Z" },
    }),
    interactiveObservation({
      eventId: "uncorroborated-slurm-end",
      interactive: { sourceState: "slurm_job_end", slurmJobId: undefined },
    }),
  ];
  for (const input of invalid)
    assert.equal(view.observe(input, subject), false);
  assert.equal(view.snapshot().attention.invalid, invalid.length);
  assert.equal(view.snapshot().attention.sessions.length, 0);

  assert.equal(
    view.observe(
      interactiveObservation({
        eventId: "corroborated-slurm-end",
        interactive: {
          sourceState: "slurm_job_end",
          activity: "disconnected",
          slurmJobId: "88421",
        },
      }),
      subject,
    ),
    true,
  );
  assert.equal(view.snapshot().attention.sessions[0].attentionState, "offline");
});

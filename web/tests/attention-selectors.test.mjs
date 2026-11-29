import test from "node:test";
import assert from "node:assert/strict";
import {
  attentionTransitions,
  groupAttentionSessions,
} from "../src/attention.ts";

const session = (overrides = {}) => ({
  id: "cluster-a/admin/claude-code/session-token/main",
  managed: false,
  sessionId: "session-123",
  agentId: "main",
  cluster: "cluster-a",
  accountTier: "admin",
  unixUser: "service-admin",
  harness: "claude-code",
  harnessVersion: "2.1.4",
  sessionToken: "session-token",
  node: "cn042",
  adapterInstanceId: "adapter-1",
  sessionEpoch: "epoch-1",
  sequence: 1,
  activity: "model_working",
  since: "2026-11-26T14:02:40.000Z",
  observedAt: "2026-11-26T14:03:11.000Z",
  receivedAt: "2026-11-26T14:03:11.100Z",
  summary: "Working",
  summaryKind: "redacted-event",
  sourceState: "model_turn",
  sourceHealth: "connected",
  freshness: "fresh",
  continuity: "unknown",
  attentionState: "working",
  ...overrides,
});
const projection = (sessions, gaps = 0) => ({
  schema: "hi/fleet-attention-view/v1",
  sessions,
  sources: {},
  gaps,
  invalid: 0,
  dropped: 0,
});

test("Attention groups clusters and tiers by priority then oldest state transition", () => {
  const groups = groupAttentionSessions([
    session({
      id: "working",
      cluster: "cluster-b",
      attentionState: "working",
      since: "2026-11-26T14:00:00.000Z",
    }),
    session({
      id: "new-block",
      attentionState: "blocked_question",
      since: "2026-11-26T14:03:00.000Z",
    }),
    session({
      id: "old-wait",
      attentionState: "waiting_input",
      since: "2026-11-26T14:01:00.000Z",
    }),
    session({
      id: "old-block",
      attentionState: "blocked_question",
      since: "2026-11-26T13:59:00.000Z",
    }),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.cluster, group.needsAttention]),
    [
      ["cluster-a", 3],
      ["cluster-b", 0],
    ],
  );
  assert.deepEqual(
    groups[0].tiers[0].sessions.map((entry) => entry.id),
    ["old-block", "new-block", "old-wait"],
  );
  assert.equal(groups[0].tiers[0].accountTier, "admin");
});

test("notification transitions require a fresh contiguous needs-me change", () => {
  const before = session();
  const after = session({
    sequence: 2,
    activity: "waiting_approval",
    attentionState: "blocked_question",
    since: "2026-11-26T14:03:12.000Z",
    observedAt: "2026-11-26T14:03:12.000Z",
    receivedAt: "2026-11-26T14:03:12.100Z",
    continuity: "ok",
    summary: "Permission requested",
  });
  assert.deepEqual(attentionTransitions(undefined, projection([after])), []);
  assert.deepEqual(
    attentionTransitions(projection([]), projection([after])),
    [],
  );
  assert.deepEqual(
    attentionTransitions(projection([before]), projection([after])).map(
      (entry) => entry.id,
    ),
    [after.id],
  );
});

test("notification transitions suppress replay gaps reconnects and baselines", () => {
  const before = session();
  const valid = session({
    sequence: 2,
    activity: "waiting_input",
    attentionState: "waiting_input",
    since: "2026-11-26T14:03:12.000Z",
    observedAt: "2026-11-26T14:03:12.000Z",
    continuity: "ok",
  });
  const cases = {
    duplicate: [valid, valid],
    repeatedSequence: [before, { ...valid, sequence: 1 }],
    sequenceGap: [before, { ...valid, sequence: 3, continuity: "gap" }],
    epochBaseline: [{ ...before }, { ...valid, sessionEpoch: "epoch-2" }],
    adapterBaseline: [
      { ...before },
      { ...valid, adapterInstanceId: "adapter-2" },
    ],
    previousStale: [{ ...before, freshness: "stale" }, valid],
    currentStale: [{ ...before }, { ...valid, freshness: "stale" }],
    disconnected: [{ ...before, sourceHealth: "disconnected" }, valid],
    unchangedTransitionTime: [{ ...before }, { ...valid, since: before.since }],
    alreadyWaiting: [{ ...before, attentionState: "waiting_input" }, valid],
  };
  for (const [name, [previous, current]] of Object.entries(cases))
    assert.deepEqual(
      attentionTransitions(projection([previous]), projection([current])),
      [],
      name,
    );
  assert.deepEqual(
    attentionTransitions(projection([before], 0), projection([valid], 1)),
    [],
    "projection gap",
  );
  assert.deepEqual(
    attentionTransitions(projection([before]), projection([valid]), false),
    [],
    "disconnected stream",
  );
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { FleetView } from "../server/view.mjs";
import {
  FACTORY_CONTROL_ACTIONS,
  FACTORY_STATES,
  createFactoryControlService,
  parseFactoryControlInput,
  pollFactoryTasks,
  projectFactoryCollection,
} from "../server/factory.mjs";
import {
  deriveFactoryCards,
  factoryAvailableActions,
  factoryBlockers,
  factoryFreshness,
  factoryGates,
  factoryStage,
} from "../src/factory.ts";

const credential = "factory-fixture-credential";

function factoryTask(overrides = {}) {
  return {
    id: "factory-1",
    repository: "HomericIntelligence/Odysseus",
    issue: 27,
    state: "state:needs-research",
    generation: 2,
    attempt: 1,
    artifact: "sha256:research-1",
    artifacts: {
      researchDigest: "sha256:research-1",
      planDigest: "",
      headSha: "",
    },
    approvals: { research: false, plan: false, implementation: false },
    paused: false,
    pendingAdmission: false,
    claim: {
      generation: 2,
      role: "research",
      state: "state:needs-research",
      at: "2026-12-29T00:00:00Z",
    },
    pendingQuestion: null,
    verdicts: [],
    escalations: [],
    outbox: [
      {
        id: "adm-1",
        generation: 2,
        role: "research",
        state: "state:needs-research",
        status: "pending",
        createdAt: "2026-12-29T00:00:00Z",
      },
    ],
    transitions: [
      {
        from: null,
        to: "state:needs-research",
        reason: "created",
        at: "2026-12-29T00:00:00Z",
      },
    ],
    labelProjection: {
      state: "state:needs-research",
      clarification: false,
      status: "applied",
      attempts: 1,
      updatedAt: "2026-12-29T00:00:00Z",
    },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
    ...overrides,
  };
}

test("factory polling authenticates only to the configured service and projects sanitized tasks", async () => {
  const calls = [];
  const view = new FleetView();
  const now = Date.parse("2026-12-29T00:00:00Z");
  const raw = factoryTask({
    requests: { evil: "do-not-leak" },
    _github_issue: "99",
    privateField: "hidden-value",
  });
  const result = await pollFactoryTasks({
    view,
    url: "http://127.0.0.1:8080",
    apiKey: credential,
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return new Response(JSON.stringify({ tasks: [raw], total: 1 }));
    },
  });
  assert.equal(result, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/v1/factory/tasks");
  assert.equal(calls[0].url.search, "?limit=200");
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${credential}`);
  assert.equal(calls[0].options.headers.Accept, "application/json");
  assert.equal(calls[0].options.redirect, "error");
  const snapshot = view.snapshot();
  assert.equal(snapshot.sources.factory.status, "connected");
  assert.equal(snapshot.factoryTasks.length, 1);
  assert.equal(snapshot.factoryTasks[0].state, "state:needs-research");
  assert.equal(snapshot.factoryTasks[0].claim.role, "research");
  assert.equal(snapshot.factoryTruncated, false);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(credential), false);
  assert.equal(serialized.includes("do-not-leak"), false);
  assert.equal(serialized.includes("hidden-value"), false);
  assert.equal(serialized.includes("_github_issue"), false);
  assert.ok(now > 0);
});

test("factory polling failure keeps prior tasks and never forwards error bodies or credentials", async () => {
  const view = new FleetView();
  view.setFactoryTasks([factoryTask()]);
  const result = await pollFactoryTasks({
    view,
    url: "http://127.0.0.1:8080",
    apiKey: credential,
    fetchImpl: async () =>
      new Response("sensitive-upstream-error", { status: 503 }),
  });
  assert.equal(result, false);
  const snapshot = view.snapshot();
  assert.equal(snapshot.sources.factory.status, "unavailable");
  assert.equal(snapshot.factoryTasks.length, 1);
  assert.equal(snapshot.factoryTasks[0].id, "factory-1");
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("sensitive-upstream-error"), false);
  assert.equal(serialized.includes(credential), false);
});

test("factory polling reports not configured without calling upstream", async () => {
  const view = new FleetView();
  let called = false;
  const result = await pollFactoryTasks({
    view,
    url: "",
    apiKey: "",
    fetchImpl: async () => {
      called = true;
      return new Response("{}");
    },
  });
  assert.equal(result, false);
  assert.equal(called, false);
  assert.equal(view.snapshot().sources.factory.status, "not_configured");
});

for (const [name, response] of [
  ["missing tasks", {}],
  ["invalid total", { tasks: [], total: "1" }],
  ["total smaller than tasks", { tasks: [factoryTask()], total: 0 }],
  ["duplicate task id", { tasks: [factoryTask(), factoryTask()], total: 2 }],
  [
    "unknown state label",
    { tasks: [factoryTask({ state: "state:bogus" })], total: 1 },
  ],
  [
    "incomplete approvals",
    { tasks: [factoryTask({ approvals: { research: true } })], total: 1 },
  ],
  [
    "invalid repository",
    { tasks: [factoryTask({ repository: "not a repo" })], total: 1 },
  ],
  ["non-positive issue", { tasks: [factoryTask({ issue: 0 })], total: 1 }],
  ["non-boolean paused", { tasks: [factoryTask({ paused: "no" })], total: 1 }],
]) {
  test(`factory polling rejects ${name} before replacing any task collection`, async () => {
    const view = new FleetView();
    view.setFactoryTasks([factoryTask({ id: "old-task" })]);
    const previous = view.snapshot().factoryTasks;
    const result = await pollFactoryTasks({
      view,
      url: "http://127.0.0.1:8080",
      apiKey: credential,
      fetchImpl: async () => new Response(JSON.stringify(response)),
    });
    assert.equal(result, false);
    assert.deepEqual(view.snapshot().factoryTasks, previous);
    assert.equal(view.snapshot().sources.factory.status, "unavailable");
  });
}

test("factory polling marks truncated pages explicitly", async () => {
  const view = new FleetView();
  const result = await pollFactoryTasks({
    view,
    url: "http://127.0.0.1:8080",
    apiKey: credential,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tasks: [factoryTask()],
          total: 250,
        }),
      ),
  });
  assert.equal(result, true);
  assert.equal(view.snapshot().factoryTruncated, true);
  assert.equal(view.snapshot().factoryTasks.length, 1);
});

test("factory collection sanitizer bounds question text and strips unknown fields", () => {
  const projected = projectFactoryCollection({
    tasks: [
      factoryTask({
        paused: true,
        pendingQuestion: {
          questionId: "Q-1",
          scopeRevision: "rev-1",
          question: `line one\u0000\n${"x".repeat(500)}`,
          options: ["a", "b"],
          askedAt: "2026-12-29T00:00:00Z",
          savedState: "state:needs-research",
        },
        requests: { secret: "hidden" },
      }),
    ],
    total: 1,
  });
  const question = projected.tasks[0].pendingQuestion;
  assert.equal(question.question.includes("\n"), false);
  assert.equal(question.question.length, 320);
  assert.deepEqual(question.options, ["a", "b"]);
  assert.equal(JSON.stringify(projected).includes("hidden"), false);
  assert.ok(FACTORY_STATES.includes(projected.tasks[0].state));
});

test("factory task projection derives separate stage, gates, mesh, agent and blockers", () => {
  const now = Date.parse("2026-12-29T00:02:00Z");
  const resource = {
    id: "session-1",
    taskId: "factory-1",
    agentId: "researcher-3",
    workerId: "worker-7",
    sessionId: "session-1",
    activity: "model_working",
    host: "hermes",
    lastActivityAt: "2026-12-29T00:01:55Z",
  };
  const [card] = deriveFactoryCards(
    [factoryTask()],
    [resource],
    { status: "connected", observedAt: "2026-12-29T00:01:59Z" },
    now,
  );
  assert.equal(card.stage, "Research");
  assert.deepEqual(card.gates, {
    research: "Pending",
    plan: "Pending",
    implementation: "Pending",
  });
  assert.match(card.mesh, /Outbox pending \(research\)/);
  assert.deepEqual(card.agent, {
    agentId: "researcher-3",
    workerId: "worker-7",
    sessionId: "session-1",
    activity: "model_working",
    host: "hermes",
  });
  assert.deepEqual(card.blockers, ["Mesh dispatch pending (1 outbox)"]);
  assert.equal(card.freshness, "Current");
});

test("factory gates reflect invalidation instead of stale historical approvals", () => {
  const requirementsRework = factoryTask({
    state: "state:research-no-go",
    attempt: 2,
    approvals: { research: false, plan: false, implementation: false },
    claim: null,
    pendingAdmission: true,
    outbox: [],
    verdicts: [
      { kind: "research-go", artifact: "sha256:research-1" },
      { kind: "plan-go", artifact: "sha256:plan-1" },
      {
        kind: "implementation-no-go",
        artifact: "abc123",
        scope: "implementation",
      },
      { kind: "research-no-go", artifact: "abc123", scope: "requirements" },
    ],
  });
  assert.deepEqual(factoryGates(requirementsRework), {
    research: "NO-GO",
    plan: "Pending",
    implementation: "NO-GO",
  });
  assert.equal(factoryStage(requirementsRework), "Research review rejected");
  assert.ok(
    factoryBlockers(requirementsRework).includes(
      "Admission pending (research-no-go)",
    ),
  );

  const implementationRework = factoryTask({
    state: "state:plan-go",
    attempt: 2,
    approvals: { research: true, plan: true, implementation: false },
    claim: { generation: 5, role: "implementation", state: "state:plan-go" },
    pendingAdmission: false,
    outbox: [],
    verdicts: [
      { kind: "research-go" },
      { kind: "plan-go" },
      { kind: "implementation-no-go", scope: "implementation" },
    ],
  });
  assert.deepEqual(factoryGates(implementationRework), {
    research: "GO",
    plan: "GO",
    implementation: "NO-GO",
  });
  assert.equal(factoryStage(implementationRework), "Implementation rework");
});

test("factory clarification pause, escalations, label projection and budget become explicit blockers", () => {
  const paused = factoryTask({
    paused: true,
    pendingAdmission: false,
    claim: null,
    pendingQuestion: {
      questionId: "Q-42",
      scopeRevision: "rev-2",
      question: "Which repository should receive the change?",
      options: ["Odysseus", "Agamemnon"],
      savedState: "state:needs-research",
      askedAt: "2026-12-29T00:00:00Z",
    },
    escalations: [
      { requestId: "esc-1", reason: "needs human decision", generation: 2 },
    ],
    labelProjection: { status: "pending", attempts: 2 },
    attempt: 4,
  });
  const [card] = deriveFactoryCards([paused], [], undefined, Date.now());
  assert.equal(card.mesh, "Paused · claim released");
  assert.match(card.attention, /Waiting for clarification Q-42/);
  assert.equal(card.freshness, "Unknown");
  for (const expected of [
    "Waiting for clarification Q-42",
    "Label projection pending",
    "Escalation recorded: needs human decision",
    "Attempt 4 exceeds the default 3-round budget",
  ])
    assert.ok(card.blockers.includes(expected), expected);
  assert.equal(
    card.blockers.some((blocker) =>
      blocker.startsWith("Mesh dispatch pending"),
    ),
    false,
  );
});

test("factory projection accepts state:needs-human and preserves remediation evidence", () => {
  assert.ok(FACTORY_STATES.includes("state:needs-human"));
  const raw = factoryTask({
    state: "state:needs-human",
    claim: null,
    pendingAdmission: false,
    outbox: [],
    verdicts: [
      {
        verdictId: "verdict-1",
        kind: "research-no-go",
        stage: "research",
        role: "research",
        generation: 5,
        attempt: 1,
        state: "state:research-no-go",
        routedState: "state:needs-human",
      },
    ],
    escalations: [
      {
        reason: "remediation_budget_exhausted",
        stage: "research",
        generation: 5,
      },
    ],
    remediation: {
      budget: 3,
      used: { research: 4, plan: 0, implementation: 0 },
    },
  });
  const collection = projectFactoryCollection({ tasks: [raw], total: 1 });
  const task = collection.tasks[0];
  assert.equal(task.state, "state:needs-human");
  assert.equal(task.verdicts[0].routedState, "state:needs-human");
  assert.equal(task.verdicts[0].verdictId, "verdict-1");
  assert.equal(task.verdicts[0].stage, "research");
  assert.equal(task.verdicts[0].generation, 5);
  assert.equal(task.escalations[0].stage, "research");
  assert.deepEqual(task.remediation, {
    budget: 3,
    used: { research: 4, plan: 0, implementation: 0 },
  });
  const [card] = deriveFactoryCards([task], [], undefined, Date.now());
  assert.equal(card.stage, "Needs human");
  assert.ok(card.blockers.includes("Needs human decision"));
  assert.equal(
    card.blockers.some((blocker) =>
      blocker.startsWith("No active claim or admission"),
    ),
    false,
  );
});

test("factory projection shows verified merged delivery from the merge receipt", () => {
  const merged = factoryTask({
    state: "state:implementation-go",
    claim: null,
    pendingAdmission: false,
    outbox: [],
    approvals: { research: true, plan: true, implementation: true },
    completed: true,
    completedAt: "2026-12-29T00:05:00Z",
    mergeReceipt: {
      mergedSha: "abcdef1234567890",
      prHead: "123456abcdef7890",
      prNumber: 42,
      generation: 6,
      workerId: "worker-green",
      gate: {
        requiredChecks: ["lint", "unit-tests"],
        requiredSignatures: true,
        signatureValid: true,
        unresolvedReviewThreads: 0,
        requiresMergeQueue: true,
        mergeQueueUsed: true,
        autoMergeEnabled: true,
        autoMergeActor: "factory-bot",
        requiredApprovingReviews: 1,
        approvingReviews: 1,
      },
      recordedAt: "2026-12-29T00:05:00Z",
    },
  });
  const task = projectFactoryCollection({ tasks: [merged], total: 1 }).tasks[0];
  assert.equal(task.completed, true);
  assert.equal(task.mergeReceipt.mergedSha, "abcdef1234567890");
  assert.equal(task.mergeReceipt.prNumber, 42);
  assert.deepEqual(task.mergeReceipt.gate.requiredChecks, [
    "lint",
    "unit-tests",
  ]);
  assert.equal(task.mergeReceipt.gate.mergeQueueUsed, true);
  const now = Date.parse("2026-12-29T00:05:01Z");
  const [card] = deriveFactoryCards(
    [task],
    [],
    { status: "connected", observedAt: "2026-12-29T00:05:00Z" },
    now,
  );
  assert.equal(card.stage, "Merged (abcdef123456)");
  assert.equal(card.mesh, "Completed · merged receipt recorded");
  assert.equal(card.attention, "None");
  assert.equal(
    card.blockers.some((blocker) =>
      blocker.startsWith("No active claim or admission"),
    ),
    false,
  );
});

test("factory projection rejects malformed merge receipt and remediation evidence", () => {
  assert.throws(
    () =>
      projectFactoryCollection({
        tasks: [factoryTask({ mergeReceipt: { mergedSha: "abc" } })],
        total: 1,
      }),
    /Invalid factory merge receipt/,
  );
  assert.throws(
    () =>
      projectFactoryCollection({
        tasks: [
          factoryTask({
            mergeReceipt: {
              mergedSha: "abcdef1234567890",
              prHead: "123456abcdef7890",
              generation: 6,
              gate: { requiredChecks: "lint" },
              recordedAt: "2026-12-29T00:05:00Z",
            },
          }),
        ],
        total: 1,
      }),
    /Invalid factory merge receipt gate/,
  );
  assert.throws(
    () =>
      projectFactoryCollection({
        tasks: [
          factoryTask({
            remediation: { budget: 3, used: { research: -1 } },
          }),
        ],
        total: 1,
      }),
    /Invalid factory remediation/,
  );
});

test("factory projection preserves operator pause and cancel state", () => {
  const paused = projectFactoryCollection({
    tasks: [
      factoryTask({
        operatorPaused: true,
        operatorPause: {
          reason: "maintenance window",
          pausedAt: "2026-12-29T00:03:00Z",
        },
        pendingQuestion: null,
        claim: null,
        pendingAdmission: false,
        outbox: [],
      }),
    ],
    total: 1,
  }).tasks[0];
  assert.equal(paused.operatorPaused, true);
  assert.equal(paused.canceled, false);
  assert.deepEqual(paused.operatorPause, {
    reason: "maintenance window",
    pausedAt: "2026-12-29T00:03:00.000Z",
  });
  const [pausedCard] = deriveFactoryCards(
    [paused],
    [],
    { status: "connected", observedAt: "2026-12-29T00:03:01Z" },
    Date.parse("2026-12-29T00:03:01Z"),
  );
  assert.equal(pausedCard.mesh, "Paused by operator · claim released");
  assert.equal(pausedCard.attention, "Paused by operator: maintenance window");
  assert.ok(
    pausedCard.blockers.includes("Paused by operator: maintenance window"),
  );
  assert.deepEqual(factoryAvailableActions(pausedCard), ["resume", "cancel"]);

  const canceled = projectFactoryCollection({
    tasks: [
      factoryTask({
        state: "state:skip",
        canceled: true,
        canceledAt: "2026-12-29T00:04:00Z",
        cancelReason: "no longer needed",
        claim: null,
        pendingAdmission: false,
        outbox: [],
      }),
    ],
    total: 1,
  }).tasks[0];
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.cancelReason, "no longer needed");
  assert.equal(canceled.canceledAt, "2026-12-29T00:04:00.000Z");
  const [canceledCard] = deriveFactoryCards(
    [canceled],
    [],
    undefined,
    Date.now(),
  );
  assert.equal(canceledCard.stage, "Canceled");
  assert.equal(canceledCard.mesh, "Canceled · claim released");
  assert.equal(canceledCard.attention, "Canceled: no longer needed");
  assert.deepEqual(canceledCard.blockers, ["Canceled: no longer needed"]);
  assert.deepEqual(factoryAvailableActions(canceledCard), []);
  assert.equal(canceled.mergeReceipt, undefined);
});

test("factory operator actions follow observed task state", () => {
  const base = projectFactoryCollection({
    tasks: [factoryTask()],
    total: 1,
  }).tasks[0];
  assert.deepEqual(factoryAvailableActions(base), ["pause", "cancel"]);
  assert.deepEqual(
    factoryAvailableActions({ ...base, paused: true, pendingQuestion: null }),
    ["cancel"],
  );
  assert.deepEqual(
    factoryAvailableActions({
      ...base,
      state: "state:needs-human",
      claim: null,
      pendingAdmission: false,
      escalations: [
        {
          reason: "remediation_budget_exhausted",
          stage: "research",
        },
      ],
    }),
    ["retry", "cancel"],
  );
  assert.deepEqual(
    factoryAvailableActions({
      ...base,
      state: "state:needs-human",
      claim: null,
      pendingAdmission: false,
      escalations: [{ reason: "needs human decision" }],
    }),
    ["cancel"],
  );
  assert.deepEqual(factoryAvailableActions({ ...base, completed: true }), []);
  assert.deepEqual(
    factoryAvailableActions({ ...base, canceled: true, state: "state:skip" }),
    [],
  );
});

test("factory control input requires bounded task identity, action, and reason", () => {
  assert.deepEqual(
    parseFactoryControlInput({ taskId: "factory-1", action: "pause" }),
    { taskId: "factory-1", action: "pause" },
  );
  assert.deepEqual(
    parseFactoryControlInput({
      taskId: "factory-1",
      action: "cancel",
      reason: "no longer needed",
    }),
    { taskId: "factory-1", action: "cancel", reason: "no longer needed" },
  );
  for (const invalid of [
    null,
    [],
    {},
    { taskId: "factory-1", action: "resume", extra: true },
    { taskId: "factory/1", action: "pause" },
    { taskId: "factory-1", action: "restart" },
    { taskId: "factory-1", action: "pause", reason: 1 },
    { taskId: "factory-1", action: "pause", reason: "bad\nreason" },
    { taskId: "factory-1", action: "pause", reason: "x".repeat(321) },
    { taskId: "factory-1", action: "pause", reason: "\ud800" },
  ])
    assert.throws(() => parseFactoryControlInput(invalid), /Invalid factory/);
});

test("factory control service proxies authenticated actions and maps failures safely", async () => {
  assert.deepEqual(FACTORY_CONTROL_ACTIONS, [
    "pause",
    "resume",
    "retry",
    "cancel",
  ]);
  const calls = [];
  const apiKey = "factory-control-credential";
  const service = createFactoryControlService({
    url: "http://127.0.0.1:9876/operator-base",
    apiKey,
    fetchImpl: async (target, options) => {
      calls.push({ target: String(target), ...options });
      return new Response(
        JSON.stringify(
          factoryTask({
            operatorPaused: true,
            operatorPause: {
              reason: "maintenance",
              pausedAt: "2026-12-29T00:03:00Z",
            },
          }),
        ),
        { status: 200 },
      );
    },
  });
  const accepted = await service.submit({
    taskId: "factory-1",
    action: "pause",
    reason: "maintenance",
  });
  assert.equal(accepted.code, 200);
  assert.deepEqual(accepted.body, {
    status: "submitted",
    action: "pause",
    taskId: "factory-1",
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].target,
    "http://127.0.0.1:9876/v1/factory/tasks/factory-1/pause",
  );
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.authorization, `Bearer ${apiKey}`);
  assert.equal(calls[0].headers["content-type"], "application/json");
  assert.equal(calls[0].redirect, "error");
  assert.deepEqual(JSON.parse(calls[0].body), { reason: "maintenance" });
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(JSON.stringify(accepted).includes(apiKey), false);

  const invalidCalls = [];
  const rejecting = createFactoryControlService({
    url: "http://127.0.0.1:9876",
    apiKey,
    fetchImpl: async (...args) => {
      invalidCalls.push(args);
      return new Response("{}");
    },
  });
  const invalid = await rejecting.submit({
    taskId: "factory-1",
    action: "pause",
    extra: true,
  });
  assert.deepEqual(invalid, {
    code: 400,
    body: { error: "invalid_request", outcome: "not_submitted" },
  });
  assert.equal(invalidCalls.length, 0);

  for (const [status, error, expectedCode] of [
    [409, "task_paused", 409],
    [409, "retry_not_eligible", 409],
    [404, "task_not_found", 404],
    [400, "invalid_reason", 400],
  ]) {
    const mapped = createFactoryControlService({
      url: "http://127.0.0.1:9876",
      apiKey,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error }), { status }),
    });
    const result = await mapped.submit({
      taskId: "factory-1",
      action: "pause",
    });
    assert.deepEqual(result, {
      code: expectedCode,
      body: { error, outcome: "not_submitted" },
    });
  }

  for (const fetchImpl of [
    async () => new Response("private upstream error", { status: 503 }),
    async () =>
      new Response(JSON.stringify({ error: "secret_error" }), {
        status: 409,
      }),
    async () => new Response(JSON.stringify(factoryTask()), { status: 200 }),
    async () => new Response("{", { status: 200 }),
    async () => {
      throw new Error("network failed with private context");
    },
  ]) {
    const failed = createFactoryControlService({
      url: "http://127.0.0.1:9876",
      apiKey,
      fetchImpl,
    });
    const result = await failed.submit({
      taskId: "factory-1",
      action: "pause",
    });
    assert.deepEqual(result, {
      code: 503,
      body: { error: "factory_unavailable", outcome: "unknown" },
    });
    assert.equal(JSON.stringify(result).includes("private"), false);
  }
});

test("factory freshness is explicit about current, stale, and unknown sources", () => {
  const now = Date.parse("2026-12-29T00:00:20Z");
  assert.equal(
    factoryFreshness(
      { status: "connected", observedAt: "2026-12-29T00:00:10Z" },
      now,
    ),
    "Current",
  );
  assert.equal(
    factoryFreshness(
      { status: "connected", observedAt: "2026-12-28T23:59:00Z" },
      now,
    ),
    "Stale",
  );
  assert.equal(
    factoryFreshness(
      { status: "unavailable", observedAt: "2026-12-29T00:00:10Z" },
      now,
    ),
    "Stale",
  );
  assert.equal(factoryFreshness(undefined, now), "Unknown");
});

test("factory agent matching prefers task identity and falls back to repository issue subject", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  const tasks = [factoryTask()];
  const [bySubject] = deriveFactoryCards(
    tasks,
    [
      {
        id: "worker-session",
        subject: "HomericIntelligence/Odysseus#27",
        workerId: "worker-2",
        sessionId: "session-9",
        status: "waiting_for_input",
      },
    ],
    { status: "connected", observedAt: "2026-12-29T00:00:00Z" },
    now,
  );
  assert.deepEqual(bySubject.agent, {
    workerId: "worker-2",
    sessionId: "session-9",
    activity: "waiting_for_input",
  });
  const [unmatched] = deriveFactoryCards(tasks, [], undefined, now);
  assert.deepEqual(unmatched.agent, {});
});

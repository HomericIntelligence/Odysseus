import { componentEndpoint, readComponentJson } from "./upstream.mjs";

export const FACTORY_STATES = [
  "state:needs-research",
  "state:research-no-go",
  "state:research-go",
  "state:needs-plan",
  "state:plan-no-go",
  "state:plan-go",
  "state:implementation-no-go",
  "state:implementation-go",
  "state:needs-human",
  "state:skip",
];
const states = new Set(FACTORY_STATES);
const roles = new Set(["research", "plan", "implementation", "drive-green"]);
const idPattern = /^[\w.:/@-]{1,256}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const text = (value, max = 320) =>
  typeof value === "string"
    ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, max)
    : undefined;
const requiredText = (value, max = 320) => {
  const result = text(value, max);
  if (!result) throw new Error("Invalid factory text");
  return result;
};
const identifier = (value) =>
  typeof value === "string" && idPattern.test(value) ? value : undefined;
const date = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
const positiveInteger = (value) =>
  Number.isSafeInteger(value) && value > 0 ? value : undefined;
const nonNegativeInteger = (value) =>
  Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const boolean = (value) => (typeof value === "boolean" ? value : undefined);

function projectClaim(input) {
  if (input === null || input === undefined) return null;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory claim");
  const generation = positiveInteger(input.generation);
  if (generation === undefined || !roles.has(input.role))
    throw new Error("Invalid factory claim");
  const claim = { generation, role: input.role };
  if (states.has(input.state)) claim.state = input.state;
  if (date(input.at)) claim.at = date(input.at);
  return claim;
}

function projectQuestion(input) {
  if (input === null || input === undefined) return null;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory question");
  const questionId = identifier(input.questionId);
  const scopeRevision = text(input.scopeRevision, 128);
  const question = text(input.question);
  if (!questionId || !scopeRevision || !question)
    throw new Error("Invalid factory question");
  const projected = { questionId, scopeRevision, question };
  if (Array.isArray(input.options))
    projected.options = input.options
      .slice(0, 20)
      .map((option) => text(option, 160))
      .filter(Boolean);
  else projected.options = [];
  if (date(input.askedAt)) projected.askedAt = date(input.askedAt);
  if (states.has(input.savedState)) projected.savedState = input.savedState;
  return projected;
}

function projectVerdicts(input) {
  if (!Array.isArray(input) || input.length > 2000)
    throw new Error("Invalid factory verdicts");
  return input.slice(-50).map((verdict) => {
    if (!verdict || typeof verdict !== "object" || Array.isArray(verdict))
      throw new Error("Invalid factory verdict");
    const kind = text(verdict.kind, 64);
    if (!kind) throw new Error("Invalid factory verdict");
    const projected = { kind };
    for (const [key, max] of [
      ["verdictId", 256],
      ["stage", 64],
      ["role", 64],
      ["state", 64],
      ["artifactKind", 64],
      ["artifact", 256],
      ["reviewer", 160],
      ["author", 160],
      ["requester", 160],
      ["findingsRef", 256],
      ["scope", 64],
      ["routedState", 64],
    ]) {
      const value = text(verdict[key], max);
      if (value) projected[key] = value;
    }
    for (const key of ["generation", "attempt"])
      if (positiveInteger(verdict[key]) !== undefined)
        projected[key] = verdict[key];
    if (date(verdict.at)) projected.at = date(verdict.at);
    return projected;
  });
}

function projectEscalations(input) {
  if (!Array.isArray(input) || input.length > 2000)
    throw new Error("Invalid factory escalations");
  return input.slice(-20).map((escalation) => {
    if (
      !escalation ||
      typeof escalation !== "object" ||
      Array.isArray(escalation)
    )
      throw new Error("Invalid factory escalation");
    const projected = {};
    for (const key of ["requestId", "requester", "reason", "artifact", "stage"])
      if (text(escalation[key], 320) !== undefined)
        projected[key] = text(escalation[key], 320);
    if (positiveInteger(escalation.generation) !== undefined)
      projected.generation = escalation.generation;
    if (date(escalation.at)) projected.at = date(escalation.at);
    return projected;
  });
}

function projectOutbox(input) {
  if (!Array.isArray(input) || input.length > 2000)
    throw new Error("Invalid factory outbox");
  return input.slice(-50).map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("Invalid factory outbox entry");
    const projected = {};
    if (identifier(entry.id)) projected.id = entry.id;
    for (const key of [
      "kind",
      "state",
      "status",
      "requestId",
      "role",
      "requester",
    ]) {
      const value = text(entry[key], 160);
      if (value) projected[key] = value;
    }
    if (roles.has(entry.role)) projected.role = entry.role;
    if (positiveInteger(entry.generation) !== undefined)
      projected.generation = entry.generation;
    if (date(entry.createdAt)) projected.createdAt = date(entry.createdAt);
    return projected;
  });
}

function projectTransitions(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 2000)
    throw new Error("Invalid factory transitions");
  return input.slice(-20).map((transition) => {
    if (
      !transition ||
      typeof transition !== "object" ||
      Array.isArray(transition)
    )
      throw new Error("Invalid factory transition");
    const projected = {};
    if (states.has(transition.from)) projected.from = transition.from;
    else if (transition.from === null) projected.from = null;
    if (states.has(transition.to)) projected.to = transition.to;
    if (text(transition.reason, 64))
      projected.reason = text(transition.reason, 64);
    if (date(transition.at)) projected.at = date(transition.at);
    return projected;
  });
}

function projectLabelProjection(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory label projection");
  const projected = {};
  if (states.has(input.state)) projected.state = input.state;
  if (boolean(input.clarification) !== undefined)
    projected.clarification = input.clarification;
  const status = text(input.status, 32);
  if (status) projected.status = status;
  if (nonNegativeInteger(input.attempts) !== undefined)
    projected.attempts = input.attempts;
  const updatedAt = date(input.updatedAt);
  if (updatedAt) projected.updatedAt = updatedAt;
  return projected;
}

function projectRemediation(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory remediation");
  const budget = positiveInteger(input.budget);
  const used = input.used;
  if (
    budget === undefined ||
    !used ||
    typeof used !== "object" ||
    Array.isArray(used)
  )
    throw new Error("Invalid factory remediation");
  const counts = {};
  for (const stage of ["research", "plan", "implementation"]) {
    const count = nonNegativeInteger(used[stage]);
    if (count === undefined) throw new Error("Invalid factory remediation");
    counts[stage] = count;
  }
  return { budget, used: counts };
}

function projectMergeGate(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory merge receipt gate");
  const projected = {};
  if (input.requiredChecks !== undefined) {
    if (
      !Array.isArray(input.requiredChecks) ||
      input.requiredChecks.length > 512
    )
      throw new Error("Invalid factory merge receipt gate");
    projected.requiredChecks = input.requiredChecks
      .map((check) => text(check, 160))
      .filter(Boolean);
  }
  for (const key of [
    "requiredSignatures",
    "signatureValid",
    "requiresMergeQueue",
    "mergeQueueUsed",
    "autoMergeEnabled",
  ])
    if (boolean(input[key]) !== undefined) projected[key] = input[key];
  for (const key of [
    "unresolvedReviewThreads",
    "requiredApprovingReviews",
    "approvingReviews",
  ])
    if (nonNegativeInteger(input[key]) !== undefined)
      projected[key] = input[key];
  const autoMergeActor = text(input.autoMergeActor, 160);
  if (autoMergeActor) projected.autoMergeActor = autoMergeActor;
  return projected;
}

function projectMergeReceipt(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory merge receipt");
  const mergedSha = text(input.mergedSha, 256);
  const prHead = text(input.prHead, 256);
  const generation = positiveInteger(input.generation);
  const recordedAt = date(input.recordedAt);
  if (!mergedSha || !prHead || generation === undefined || !recordedAt)
    throw new Error("Invalid factory merge receipt");
  const projected = { mergedSha, prHead, generation, recordedAt };
  const workerId = text(input.workerId, 160);
  if (workerId) projected.workerId = workerId;
  if (positiveInteger(input.prNumber) !== undefined)
    projected.prNumber = input.prNumber;
  if (boolean(input.issueClosed) !== undefined)
    projected.issueClosed = input.issueClosed;
  const gate = projectMergeGate(input.gate);
  if (gate) projected.gate = gate;
  return projected;
}

function projectOperatorPause(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory operator pause");
  const projected = {};
  const reason = text(input.reason, 320);
  if (reason) projected.reason = reason;
  const pausedAt = date(input.pausedAt);
  if (pausedAt) projected.pausedAt = pausedAt;
  return projected;
}

function projectArtifacts(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory artifacts");
  const projected = {};
  for (const key of ["researchDigest", "planDigest", "headSha"])
    if (text(input[key], 256) !== undefined)
      projected[key] = text(input[key], 256);
  return projected;
}

export function projectFactoryTask(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory task");
  const id = identifier(input.id);
  if (!id) throw new Error("Invalid factory task id");
  if (
    typeof input.repository !== "string" ||
    !repositoryPattern.test(input.repository)
  )
    throw new Error("Invalid factory repository");
  const issue = positiveInteger(input.issue);
  const generation = positiveInteger(input.generation);
  const attempt = positiveInteger(input.attempt);
  if (
    issue === undefined ||
    generation === undefined ||
    attempt === undefined ||
    !states.has(input.state) ||
    boolean(input.paused) === undefined ||
    !date(input.updatedAt) ||
    !input.approvals ||
    typeof input.approvals !== "object" ||
    Array.isArray(input.approvals) ||
    ["research", "plan", "implementation"].some(
      (gate) => boolean(input.approvals[gate]) === undefined,
    )
  )
    throw new Error("Incomplete factory task");
  const projected = {
    id,
    repository: input.repository,
    issue,
    state: input.state,
    generation,
    attempt,
    artifact: text(input.artifact, 256) ?? "",
    artifacts: projectArtifacts(input.artifacts),
    approvals: {
      research: input.approvals.research,
      plan: input.approvals.plan,
      implementation: input.approvals.implementation,
    },
    paused: input.paused,
    operatorPaused: boolean(input.operatorPaused) ?? false,
    canceled: boolean(input.canceled) ?? false,
    pendingAdmission: boolean(input.pendingAdmission) ?? false,
    claim: projectClaim(input.claim),
    pendingQuestion: projectQuestion(input.pendingQuestion),
    verdicts: projectVerdicts(input.verdicts ?? []),
    escalations: projectEscalations(input.escalations ?? []),
    outbox: projectOutbox(input.outbox ?? []),
    transitions: projectTransitions(input.transitions),
    updatedAt: date(input.updatedAt),
  };
  const createdAt = date(input.createdAt);
  if (createdAt) projected.createdAt = createdAt;
  const labelProjection = projectLabelProjection(input.labelProjection);
  if (labelProjection) projected.labelProjection = labelProjection;
  const remediation = projectRemediation(input.remediation);
  if (remediation) projected.remediation = remediation;
  const mergeReceipt = projectMergeReceipt(input.mergeReceipt);
  if (mergeReceipt) projected.mergeReceipt = mergeReceipt;
  const operatorPause = projectOperatorPause(input.operatorPause);
  if (operatorPause) projected.operatorPause = operatorPause;
  const cancelReason = text(input.cancelReason, 320);
  if (cancelReason) projected.cancelReason = cancelReason;
  const canceledAt = date(input.canceledAt);
  if (canceledAt) projected.canceledAt = canceledAt;
  if (boolean(input.completed) !== undefined)
    projected.completed = input.completed;
  const completedAt = date(input.completedAt);
  if (completedAt) projected.completedAt = completedAt;
  return projected;
}

export function normalizeFactoryTasks(input) {
  if (!Array.isArray(input) || input.length > 2000)
    throw new Error("Invalid factory task collection");
  const seen = new Set();
  return input.map((task) => {
    const projected = projectFactoryTask(task);
    if (seen.has(projected.id)) throw new Error("Duplicate factory task");
    seen.add(projected.id);
    return projected;
  });
}

export function projectFactoryCollection(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid factory response");
  if (!Number.isSafeInteger(input.total) || input.total < 0)
    throw new Error("Invalid factory total");
  const tasks = normalizeFactoryTasks(input.tasks);
  if (input.total < tasks.length || input.total > 100000)
    throw new Error("Incomplete factory collection");
  return { tasks, truncated: input.total > tasks.length };
}

export async function pollFactoryTasks({
  view,
  url,
  apiKey,
  fetchImpl = fetch,
}) {
  if (!url || !apiKey) {
    view.setSource("factory", "not_configured");
    return false;
  }
  try {
    const base = componentEndpoint(url);
    const response = await fetchImpl(
      new URL("/v1/factory/tasks?limit=200", base),
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      },
    );
    const data = await readComponentJson(response);
    const { tasks, truncated } = projectFactoryCollection(data);
    view.setFactoryTasks(tasks, { truncated });
    view.setSource("factory", "connected");
    return true;
  } catch {
    // Never forward upstream error bodies or URLs containing private material.
    view.setSource("factory", "unavailable");
    return false;
  }
}

export const FACTORY_CONTROL_ACTIONS = ["pause", "resume", "retry", "cancel"];
const factoryControlActionSet = new Set(FACTORY_CONTROL_ACTIONS);
const factoryTaskIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const factoryControlErrors = new Set([
  "clarification_pending",
  "invalid_reason",
  "invalid_request",
  "retry_not_eligible",
  "task_ineligible",
  "task_not_found",
  "task_paused",
]);
const controlObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function parseFactoryControlInput(input) {
  if (!controlObject(input)) throw new Error("Invalid factory action");
  if (
    Object.keys(input).some(
      (key) => !["taskId", "action", "reason"].includes(key),
    ) ||
    typeof input.taskId !== "string" ||
    !factoryTaskIdPattern.test(input.taskId) ||
    typeof input.action !== "string" ||
    !factoryControlActionSet.has(input.action)
  )
    throw new Error("Invalid factory action");
  const result = { taskId: input.taskId, action: input.action };
  if (input.reason !== undefined) {
    if (
      typeof input.reason !== "string" ||
      Buffer.byteLength(input.reason, "utf8") > 320 ||
      /[\x00-\x1f\x7f]/.test(input.reason) ||
      /[\uD800-\uDFFF]/u.test(input.reason)
    )
      throw new Error("Invalid factory action");
    result.reason = input.reason;
  }
  return result;
}

async function readFactoryError(response) {
  if (!response.body) return {};
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 4096) throw new Error("Factory error response too large");
    chunks.push(Buffer.from(chunk));
  }
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  return controlObject(value) ? value : {};
}

function factoryActionSucceeded(action, task) {
  if (action === "pause") return task.operatorPaused;
  if (action === "resume") return !task.operatorPaused;
  if (action === "cancel") return task.canceled && task.state === "state:skip";
  return [
    "state:research-no-go",
    "state:plan-no-go",
    "state:implementation-no-go",
  ].includes(task.state);
}

// This is an authenticated write proxy to Agamemnon; Fleet keeps no action
// queue, so reconnect never replays a write.
export function createFactoryControlService({
  url,
  apiKey,
  fetchImpl = fetch,
} = {}) {
  if (!url) throw new Error("Factory control endpoint is required");
  if (
    typeof apiKey !== "string" ||
    !apiKey ||
    Buffer.byteLength(apiKey, "utf8") > 8192 ||
    /[\r\n]/.test(apiKey)
  )
    throw new Error("Factory control credential is required");
  const endpoint = componentEndpoint(url);
  const uncertain = (error = "factory_unavailable", code = 503) => ({
    code,
    body: { error, outcome: "unknown" },
  });
  return {
    async submit(input) {
      let request;
      try {
        request = parseFactoryControlInput(input);
      } catch {
        return {
          code: 400,
          body: { error: "invalid_request", outcome: "not_submitted" },
        };
      }
      const payload =
        request.reason !== undefined ? { reason: request.reason } : {};
      try {
        const response = await fetchImpl(
          new URL(
            `/v1/factory/tasks/${encodeURIComponent(request.taskId)}/${request.action}`,
            endpoint,
          ),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          },
        );
        if (response.status === 200) {
          const task = projectFactoryTask(await readComponentJson(response));
          if (
            task.id !== request.taskId ||
            !factoryActionSucceeded(request.action, task)
          )
            return uncertain();
          return {
            code: 200,
            body: {
              status: "submitted",
              action: request.action,
              taskId: task.id,
            },
          };
        }
        if (response.status >= 400 && response.status < 500) {
          let data;
          try {
            data = await readFactoryError(response);
          } catch {
            return uncertain();
          }
          if (
            typeof data.error === "string" &&
            factoryControlErrors.has(data.error)
          )
            return {
              code: response.status,
              body: { error: data.error, outcome: "not_submitted" },
            };
          return uncertain();
        }
        await response.body?.cancel();
        return uncertain();
      } catch {
        // Request bytes may already have reached Agamemnon. Never retry or log.
        return uncertain();
      }
    },
  };
}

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
  const gate = projectMergeGate(input.gate);
  if (gate) projected.gate = gate;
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

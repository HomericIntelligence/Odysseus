export type FactoryClaim = {
  generation: number;
  role: string;
  state?: string;
  at?: string;
};
export type FactoryQuestion = {
  questionId: string;
  scopeRevision: string;
  question: string;
  options?: string[];
  askedAt?: string;
  savedState?: string;
};
export type FactoryVerdict = {
  verdictId?: string;
  kind: string;
  stage?: string;
  role?: string;
  generation?: number;
  attempt?: number;
  state?: string;
  artifactKind?: string;
  artifact?: string;
  reviewer?: string;
  author?: string;
  requester?: string;
  findingsRef?: string;
  scope?: string;
  routedState?: string;
  at?: string;
};
export type FactoryEscalation = {
  requestId?: string;
  requester?: string;
  reason?: string;
  stage?: string;
  artifact?: string;
  generation?: number;
  at?: string;
};
export type FactoryOutboxEntry = {
  id?: string;
  kind?: string;
  state?: string;
  status?: string;
  role?: string;
  requestId?: string;
  requester?: string;
  generation?: number;
  createdAt?: string;
};
export type FactoryTransition = {
  from?: string | null;
  to?: string;
  reason?: string;
  at?: string;
};
export type FactoryLabelProjection = {
  state?: string;
  clarification?: boolean;
  status?: string;
  attempts?: number;
  updatedAt?: string;
};
export type FactoryArtifacts = {
  researchDigest?: string;
  planDigest?: string;
  headSha?: string;
};
export type FactoryRemediation = {
  budget: number;
  used: { research: number; plan: number; implementation: number };
};
export type FactoryMergeGate = {
  requiredChecks?: string[];
  requiredSignatures?: boolean;
  signatureValid?: boolean;
  unresolvedReviewThreads?: number;
  requiresMergeQueue?: boolean;
  mergeQueueUsed?: boolean;
  autoMergeEnabled?: boolean;
  autoMergeActor?: string;
  requiredApprovingReviews?: number;
  approvingReviews?: number;
};
export type FactoryMergeReceipt = {
  mergedSha: string;
  prHead: string;
  prNumber?: number;
  generation: number;
  workerId?: string;
  issueClosed?: boolean;
  gate?: FactoryMergeGate;
  recordedAt: string;
};
export type FactoryOperatorPause = {
  reason?: string;
  pausedAt?: string;
};
export type FactoryTask = {
  id: string;
  repository: string;
  issue: number;
  state: string;
  generation: number;
  attempt: number;
  artifact: string;
  artifacts: FactoryArtifacts;
  approvals: {
    research: boolean;
    plan: boolean;
    implementation: boolean;
  };
  paused: boolean;
  operatorPaused?: boolean;
  operatorPause?: FactoryOperatorPause;
  canceled?: boolean;
  cancelReason?: string;
  canceledAt?: string;
  pendingAdmission: boolean;
  claim: FactoryClaim | null;
  pendingQuestion: FactoryQuestion | null;
  verdicts: FactoryVerdict[];
  escalations: FactoryEscalation[];
  outbox: FactoryOutboxEntry[];
  transitions: FactoryTransition[];
  labelProjection?: FactoryLabelProjection;
  remediation?: FactoryRemediation;
  mergeReceipt?: FactoryMergeReceipt;
  completed?: boolean;
  completedAt?: string;
  updatedAt: string;
  createdAt?: string;
};

export type FactoryControlAction = "pause" | "resume" | "retry" | "cancel";
export const FACTORY_CONTROL_ACTIONS: FactoryControlAction[] = [
  "pause",
  "resume",
  "retry",
  "cancel",
];
export type GateStatus = "GO" | "NO-GO" | "Pending";
export type FactoryAgentSummary = {
  agentId?: string;
  workerId?: string;
  sessionId?: string;
  activity?: string;
  host?: string;
};
export type FactoryResourceItem = {
  id: string;
  taskId?: string;
  subject?: string;
  agentId?: string;
  workerId?: string;
  sessionId?: string;
  activity?: string;
  status?: string;
  host?: string;
  lastActivityAt?: string;
};
export type FactoryFreshness = "Current" | "Stale" | "Unknown";
export type FactoryCard = FactoryTask & {
  stage: string;
  gates: { research: GateStatus; plan: GateStatus; implementation: GateStatus };
  mesh: string;
  blockers: string[];
  agent: FactoryAgentSummary;
  attention: string;
  freshness: FactoryFreshness;
};

const capitalize = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);
const stateShort = (state: string) => state.replace(/^state:/, "");

export function factoryStage(task: FactoryTask): string {
  if (task.completed) {
    const sha = task.mergeReceipt?.mergedSha;
    return sha ? `Merged (${sha.slice(0, 12)})` : "Merged / completed";
  }
  if (task.canceled) return "Canceled";
  switch (task.state) {
    case "state:needs-research":
      return task.attempt > 1 ? "Research rework" : "Research";
    case "state:research-no-go":
      return "Research review rejected";
    case "state:research-go":
      return "Research approved — plan waiting";
    case "state:needs-plan":
      return task.attempt > 1 ? "Plan rework" : "Planning";
    case "state:plan-no-go":
      return "Plan review rejected";
    case "state:plan-go":
      if (task.claim?.role === "drive-green") return "Drive-green / merge wait";
      return task.attempt > 1 ? "Implementation rework" : "Implementation";
    case "state:implementation-no-go":
      return "Implementation review rejected";
    case "state:implementation-go":
      return "Drive-green / merge wait";
    case "state:needs-human":
      return "Needs human";
    case "state:skip":
      return "Skipped";
    default:
      return stateShort(task.state);
  }
}

function gateStatus(
  approved: boolean,
  verdicts: FactoryVerdict[],
  prefix: string,
): GateStatus {
  if (approved) return "GO";
  for (let index = verdicts.length - 1; index >= 0; index--) {
    const verdict = verdicts[index];
    if (!verdict.kind.startsWith(`${prefix}-`)) continue;
    return verdict.kind === `${prefix}-no-go` ? "NO-GO" : "Pending";
  }
  return "Pending";
}

export function factoryGates(task: FactoryTask): FactoryCard["gates"] {
  return {
    research: gateStatus(task.approvals.research, task.verdicts, "research"),
    plan: gateStatus(task.approvals.plan, task.verdicts, "plan"),
    implementation: gateStatus(
      task.approvals.implementation,
      task.verdicts,
      "implementation",
    ),
  };
}

export function factoryMesh(task: FactoryTask): string {
  if (task.completed) return "Completed · merged receipt recorded";
  if (task.canceled) return "Canceled · claim released";
  if (task.operatorPaused) return "Paused by operator · claim released";
  if (task.paused) return "Paused · claim released";
  const pending = task.outbox.filter((entry) => entry.status === "pending");
  if (pending.length) {
    const entry = pending[pending.length - 1];
    const role = entry.role ?? task.claim?.role;
    return `Outbox pending${role ? ` (${role})` : ""} · generation ${entry.generation ?? task.generation} · attempt ${task.attempt}`;
  }
  if (task.claim)
    return `${capitalize(task.claim.role)} claim active · generation ${task.claim.generation}`;
  return `No active admission · generation ${task.generation}`;
}

export function factoryAttention(task: FactoryTask): string {
  if (task.completed) return "None";
  if (task.canceled)
    return task.cancelReason
      ? `Canceled: ${task.cancelReason}`
      : "Canceled by operator";
  if (task.pendingQuestion) {
    const question = task.pendingQuestion;
    return `Waiting for clarification ${question.questionId}: ${question.question}`;
  }
  if (task.operatorPaused) {
    const reason =
      task.operatorPause?.reason ?? task.operatorPause?.pausedAt ?? "";
    return `Paused by operator${reason ? `: ${reason}` : ""}`;
  }
  if (task.paused) return "Paused (no pending question recorded)";
  const escalation = task.escalations.at(-1);
  if (escalation)
    return `Escalation recorded${escalation.reason ? `: ${escalation.reason}` : ""}`;
  return "None";
}

export function factoryAvailableActions(
  task: FactoryTask,
): FactoryControlAction[] {
  if (task.completed || task.canceled) return [];
  const actions: FactoryControlAction[] = [];
  const clarification = task.paused;
  const operatorPaused = Boolean(task.operatorPaused);
  const admissible =
    task.state !== "state:needs-human" && task.state !== "state:skip";
  if (!operatorPaused && !clarification && admissible) actions.push("pause");
  if (operatorPaused && !clarification && admissible) actions.push("resume");
  if (
    task.state === "state:needs-human" &&
    !operatorPaused &&
    !clarification &&
    [...task.escalations]
      .reverse()
      .some(
        (escalation) =>
          escalation.reason === "remediation_budget_exhausted" &&
          ["research", "plan", "implementation"].includes(
            escalation.stage ?? "",
          ),
      )
  )
    actions.push("retry");
  actions.push("cancel");
  return actions;
}

export function factoryBlockers(task: FactoryTask): string[] {
  const blockers: string[] = [];
  if (
    task.paused &&
    task.pendingQuestion &&
    !task.operatorPaused &&
    !task.canceled
  )
    blockers.push(
      `Waiting for clarification ${task.pendingQuestion.questionId}`,
    );
  else if (task.paused && !task.operatorPaused && !task.canceled)
    blockers.push("Paused");
  if (task.operatorPaused && !task.canceled)
    blockers.push(
      `Paused by operator${task.operatorPause?.reason ? `: ${task.operatorPause.reason}` : ""}`,
    );
  if (task.canceled)
    blockers.push(
      task.cancelReason ? `Canceled: ${task.cancelReason}` : "Canceled",
    );
  if (
    task.pendingAdmission &&
    !task.paused &&
    !task.operatorPaused &&
    !task.canceled
  )
    blockers.push(`Admission pending (${stateShort(task.state)})`);
  const pendingOutbox = task.outbox.filter(
    (entry) => entry.status === "pending",
  ).length;
  if (
    pendingOutbox > 0 &&
    !task.paused &&
    !task.operatorPaused &&
    !task.canceled
  )
    blockers.push(`Mesh dispatch pending (${pendingOutbox} outbox)`);
  if (task.labelProjection && task.labelProjection.status !== "applied")
    blockers.push(
      `Label projection ${task.labelProjection.status ?? "pending"}`,
    );
  const escalation = task.escalations.at(-1);
  if (escalation && !task.canceled)
    blockers.push(
      `Escalation recorded${escalation.reason ? `: ${escalation.reason}` : ""}`,
    );
  if (task.state === "state:needs-human" && !task.canceled)
    blockers.push("Needs human decision");
  if (
    !task.completed &&
    !task.canceled &&
    task.state !== "state:needs-human" &&
    !task.paused &&
    !task.operatorPaused &&
    !task.pendingAdmission &&
    !task.claim &&
    !pendingOutbox
  )
    blockers.push("No active claim or admission");
  if (!task.completed && !task.canceled && task.attempt > 3)
    blockers.push(`Attempt ${task.attempt} exceeds the default 3-round budget`);
  return blockers;
}

export function matchFactoryAgent(
  task: FactoryTask,
  items: FactoryResourceItem[],
): FactoryAgentSummary {
  const issueSubject = `${task.repository}#${task.issue}`;
  const matches = items.filter(
    (item) => item.taskId === task.id || item.subject === issueSubject,
  );
  const ranked = [...matches].sort((left, right) => {
    const leftTime = Date.parse(left.lastActivityAt ?? "") || 0;
    const rightTime = Date.parse(right.lastActivityAt ?? "") || 0;
    return rightTime - leftTime;
  });
  const found = ranked[0];
  if (!found) return {};
  const activity =
    typeof found.activity === "string" && found.activity !== "unknown"
      ? found.activity
      : found.status;
  return {
    ...(found.agentId ? { agentId: found.agentId } : {}),
    ...(found.workerId ? { workerId: found.workerId } : {}),
    ...(found.sessionId ? { sessionId: found.sessionId } : {}),
    ...(activity ? { activity } : {}),
    ...(found.host ? { host: found.host } : {}),
  };
}

export function factoryFreshness(
  source: { status: string; observedAt: string } | undefined,
  now: number,
): FactoryFreshness {
  if (!source || source.status === "not_configured") return "Unknown";
  if (source.status !== "connected") return "Stale";
  const age = now - Date.parse(source.observedAt);
  return Number.isFinite(age) && age >= -5000 && age <= 15000
    ? "Current"
    : "Stale";
}

export function deriveFactoryCards(
  tasks: FactoryTask[],
  items: FactoryResourceItem[],
  source: { status: string; observedAt: string } | undefined,
  now: number,
): FactoryCard[] {
  const freshness = factoryFreshness(source, now);
  return tasks.map((task) => ({
    ...task,
    stage: factoryStage(task),
    gates: factoryGates(task),
    mesh: factoryMesh(task),
    blockers: factoryBlockers(task),
    agent: matchFactoryAgent(task, items),
    attention: factoryAttention(task),
    freshness,
  }));
}

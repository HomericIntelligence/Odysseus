const SUBJECT_PREFIX = "hi.fleet.observations.interactive.v1.";
const SCHEMA = "hi/fleet-interactive/v1";
const harnesses = new Set(["claude-code", "codex", "opencode", "tmux"]);
const accountTiers = new Set(["root", "admin", "user"]);
const activities = new Set([
  "running",
  "model_working",
  "tool_running",
  "waiting_for_input",
  "waiting_for_approval",
  "waiting_approval",
  "waiting_input",
  "idle",
  "disconnected",
  "completing",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
  "unknown",
]);
const sourceHealthStates = new Set(["connected", "degraded", "disconnected"]);
const outcomes = new Set(["completed", "failed", "cancelled", "interrupted"]);
const summaryKinds = new Set(["none", "redacted-event", "redacted-heuristic"]);
const priorities = [
  "blocked_question",
  "waiting_input",
  "stuck",
  "error",
  "working",
  "idle",
  "done",
  "offline",
  "unknown",
];

const object = (value) =>
  value && typeof value === "object" && !Array.isArray(value);
const identifier = (value, maximum = 256) =>
  typeof value === "string" &&
  new RegExp(`^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,${maximum - 1}}$`).test(value);
const token = (value) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const subjectToken = (value) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);
const boundedText = (value, maximum) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= maximum &&
  !/[\x00-\x1f\x7f]/.test(value);
const isoDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
  Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const optionalCount = (value) =>
  value === undefined || (Number.isSafeInteger(value) && value >= 0);
const bump = (value) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);

function expectedSubject(interactive) {
  return [
    "hi",
    "fleet",
    "observations",
    "interactive",
    "v1",
    interactive.cluster,
    interactive.accountTier,
    interactive.harness,
    interactive.sessionToken,
  ].join(".");
}

function validatedObservation(input, subject, now) {
  if (!object(input) || !object(input.interactive)) return null;
  const interactive = input.interactive;
  const observedAt = isoDate(input.observedAt);
  const since = isoDate(interactive.since);
  const progressAt =
    interactive.progressAt === undefined
      ? undefined
      : isoDate(interactive.progressAt);
  if (
    input.source !== "hephaestus" ||
    input.target !== "odysseus" ||
    !identifier(input.eventId) ||
    input.operation !== "snapshot" ||
    !identifier(input.sessionId) ||
    !identifier(input.agentId) ||
    !observedAt ||
    Date.parse(observedAt) > now + 5000 ||
    interactive.schema !== SCHEMA ||
    !token(interactive.cluster) ||
    !accountTiers.has(interactive.accountTier) ||
    !boundedText(interactive.unixUser, 64) ||
    !harnesses.has(interactive.harness) ||
    !boundedText(interactive.harnessVersion, 64) ||
    !subjectToken(interactive.sessionToken) ||
    !identifier(interactive.node) ||
    input.host !== interactive.node ||
    (interactive.slurmJobId !== undefined &&
      !boundedText(interactive.slurmJobId, 64)) ||
    !identifier(interactive.adapterInstanceId, 128) ||
    !identifier(interactive.sessionEpoch, 128) ||
    !positiveInteger(interactive.sequence) ||
    !activities.has(interactive.activity) ||
    (interactive.outcome !== undefined &&
      (!outcomes.has(interactive.outcome) ||
        interactive.activity !== "idle")) ||
    !since ||
    Date.parse(since) > Date.parse(observedAt) + 5000 ||
    (interactive.progressAt !== undefined &&
      (!progressAt || Date.parse(progressAt) > Date.parse(observedAt))) ||
    (interactive.sourceState === "slurm_job_end" &&
      interactive.slurmJobId === undefined) ||
    !boundedText(interactive.sourceState, 64) ||
    !sourceHealthStates.has(interactive.sourceHealth) ||
    !summaryKinds.has(interactive.summaryKind) ||
    (interactive.summary !== undefined &&
      !boundedText(interactive.summary, 160)) ||
    (interactive.summaryKind === "none" && interactive.summary !== undefined) ||
    (interactive.summaryKind !== "none" && interactive.summary === undefined) ||
    !optionalCount(interactive.repeatedToolCount) ||
    !optionalCount(interactive.errorRepeatCount) ||
    subject !== expectedSubject(interactive) ||
    !subject.startsWith(SUBJECT_PREFIX) ||
    subject.split(".").length !== 9
  )
    return null;

  return {
    eventId: input.eventId,
    observedAt,
    sessionId: input.sessionId,
    agentId: input.agentId,
    cluster: interactive.cluster,
    accountTier: interactive.accountTier,
    unixUser: interactive.unixUser,
    harness: interactive.harness,
    harnessVersion: interactive.harnessVersion,
    sessionToken: interactive.sessionToken,
    node: interactive.node,
    ...(interactive.slurmJobId === undefined
      ? {}
      : { slurmJobId: interactive.slurmJobId }),
    adapterInstanceId: interactive.adapterInstanceId,
    sessionEpoch: interactive.sessionEpoch,
    sequence: interactive.sequence,
    activity: interactive.activity,
    ...(interactive.outcome === undefined
      ? {}
      : { outcome: interactive.outcome }),
    since,
    ...(progressAt === undefined ? {} : { progressAt }),
    summary: interactive.summary,
    summaryKind: interactive.summaryKind,
    sourceState: interactive.sourceState,
    sourceHealth: interactive.sourceHealth,
    repeatedToolCount: interactive.repeatedToolCount,
    errorRepeatCount: interactive.errorRepeatCount,
  };
}

function baseAttentionState(record) {
  if (record.sourceState === "slurm_job_end") return "offline";
  if (record.sourceState === "session_end")
    return record.activity === "succeeded" ? "done" : "offline";
  if (["waiting_approval", "waiting_for_approval"].includes(record.activity))
    return "blocked_question";
  if (
    ["waiting_input", "waiting_for_input", "interrupted"].includes(
      record.activity,
    )
  )
    return "waiting_input";
  if (record.activity === "idle") {
    if (record.outcome === "failed") return "error";
    if (record.outcome === "interrupted") return "waiting_input";
  }
  if (record.activity === "failed") return "error";
  if (
    ["running", "model_working", "tool_running", "completing"].includes(
      record.activity,
    )
  )
    return "working";
  if (["idle", "succeeded", "cancelled"].includes(record.activity))
    return "idle";
  return "unknown";
}

function attentionState(record, freshness, now, stuckAfterMs) {
  const base = baseAttentionState(record);
  if (base !== "working" || freshness !== "fresh") return { state: base };
  if (
    record.progressAt &&
    now - Date.parse(record.progressAt) > stuckAfterMs &&
    now >= Date.parse(record.progressAt)
  )
    return {
      state: "stuck",
      stuckReason: "No observed progress within the working-state threshold",
    };
  if (record.repeatedToolCount >= 3)
    return {
      state: "stuck",
      stuckReason: "The same tool call repeated without observed progress",
    };
  if (record.errorRepeatCount >= 3)
    return {
      state: "stuck",
      stuckReason: "Errors repeated without an observed change of approach",
    };
  return { state: base };
}

export class AttentionProjection {
  constructor({
    now = Date.now,
    staleAfterMs = 90000,
    stuckAfterMs = 600000,
    sessionLimit = 2000,
  } = {}) {
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.stuckAfterMs = stuckAfterMs;
    if (
      !Number.isInteger(sessionLimit) ||
      sessionLimit < 1 ||
      sessionLimit > 10000
    )
      throw new Error("Invalid attention session limit");
    this.sessionLimit = sessionLimit;
    this.sourceLimit = sessionLimit * 2;
    this.sessions = new Map();
    this.retiredEpochs = new Set();
    this.sessionTombstones = new Map();
    this.seenEvents = new Set();
    this.gaps = 0;
    this.invalid = 0;
    this.dropped = 0;
  }

  retireEpoch(sessionKey, sessionEpoch) {
    const epochKey = `${sessionKey}/${sessionEpoch}`;
    this.retiredEpochs.delete(epochKey);
    this.retiredEpochs.add(epochKey);
    if (this.retiredEpochs.size > this.sourceLimit)
      this.retiredEpochs.delete(this.retiredEpochs.values().next().value);
  }

  tombstoneSession(sessionKey, record) {
    this.sessionTombstones.delete(sessionKey);
    this.sessionTombstones.set(sessionKey, {
      adapterInstanceId: record.adapterInstanceId,
      sessionEpoch: record.sessionEpoch,
      sequence: record.sequence,
    });
    if (this.sessionTombstones.size > this.sessionLimit)
      this.sessionTombstones.delete(this.sessionTombstones.keys().next().value);
  }

  observe(input, subject) {
    const candidate = validatedObservation(input, subject, this.now());
    if (!candidate) {
      this.invalid = bump(this.invalid);
      return false;
    }
    const sessionKey = [
      candidate.cluster,
      candidate.accountTier,
      candidate.harness,
      candidate.sessionToken,
      candidate.agentId,
    ].join("/");
    const sourceKey = `${sessionKey}/${candidate.adapterInstanceId}/${candidate.sessionEpoch}`;
    const epochKey = `${sessionKey}/${candidate.sessionEpoch}`;
    const eventKey = `${sourceKey}/${candidate.eventId}`;
    if (this.seenEvents.has(eventKey) || this.retiredEpochs.has(epochKey))
      return false;

    const previous = this.sessions.get(sessionKey);
    const tombstone = this.sessionTombstones.get(sessionKey);
    if (!previous && tombstone) {
      if (
        candidate.sessionEpoch === tombstone.sessionEpoch &&
        candidate.adapterInstanceId !== tombstone.adapterInstanceId
      ) {
        this.invalid = bump(this.invalid);
        return false;
      }
      if (
        sourceKey ===
          `${sessionKey}/${tombstone.adapterInstanceId}/${tombstone.sessionEpoch}` &&
        candidate.sequence <= tombstone.sequence
      )
        return false;
    }

    let continuity = "unknown";
    if (previous) {
      const previousSource = `${sessionKey}/${previous.adapterInstanceId}/${previous.sessionEpoch}`;
      if (
        candidate.sessionEpoch === previous.sessionEpoch &&
        candidate.adapterInstanceId !== previous.adapterInstanceId
      ) {
        this.invalid = bump(this.invalid);
        return false;
      }
      if (sourceKey === previousSource) {
        if (
          candidate.sequence <= previous.sequence ||
          Date.parse(candidate.observedAt) < Date.parse(previous.observedAt)
        )
          return false;
        continuity =
          candidate.sequence === previous.sequence + 1 ? "ok" : "gap";
      } else {
        this.retireEpoch(sessionKey, previous.sessionEpoch);
      }
    } else if (tombstone && candidate.sessionEpoch !== tombstone.sessionEpoch) {
      this.retireEpoch(sessionKey, tombstone.sessionEpoch);
    }
    if (continuity === "gap") this.gaps = bump(this.gaps);
    this.sessionTombstones.delete(sessionKey);

    const receivedAt = new Date(this.now()).toISOString();
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, {
      ...candidate,
      id: sessionKey,
      managed: false,
      receivedAt,
      continuity,
    });
    this.seenEvents.add(eventKey);
    if (this.seenEvents.size > this.sourceLimit)
      this.seenEvents.delete(this.seenEvents.values().next().value);
    if (this.sessions.size > this.sessionLimit) {
      const oldest = this.sessions.values().next().value;
      this.sessions.delete(oldest.id);
      this.tombstoneSession(oldest.id, oldest);
      this.dropped = bump(this.dropped);
    }
    return true;
  }

  snapshot() {
    const now = this.now();
    const sessions = [...this.sessions.values()].map((record) => {
      const freshness =
        now - Date.parse(record.observedAt) > this.staleAfterMs
          ? "stale"
          : "fresh";
      const attention = attentionState(
        record,
        freshness,
        now,
        this.stuckAfterMs,
      );
      return {
        ...record,
        freshness,
        attentionState: attention.state,
        ...(attention.stuckReason
          ? { stuckReason: attention.stuckReason }
          : {}),
      };
    });
    sessions.sort(
      (a, b) =>
        priorities.indexOf(a.attentionState) -
          priorities.indexOf(b.attentionState) ||
        a.since.localeCompare(b.since) ||
        a.id.localeCompare(b.id),
    );

    const sources = {};
    for (const session of sessions) {
      const sourceId = [
        session.cluster,
        session.accountTier,
        session.harness,
        session.node,
        session.adapterInstanceId,
      ].join("/");
      const current = sources[sourceId];
      if (!current || session.receivedAt > current.receivedAt)
        sources[sourceId] = {
          adapterInstanceId: session.adapterInstanceId,
          sourceHealth: session.sourceHealth,
          observedAt: session.observedAt,
          receivedAt: session.receivedAt,
          freshness: session.freshness,
        };
    }
    return {
      schema: "hi/fleet-attention-view/v1",
      sessions,
      sources,
      gaps: this.gaps,
      invalid: this.invalid,
      dropped: this.dropped,
      replayWindow: {
        sessions: this.sessionLimit,
        sources: this.sourceLimit,
      },
    };
  }
}

export type AttentionState =
  | "blocked_question"
  | "waiting_input"
  | "stuck"
  | "error"
  | "working"
  | "idle"
  | "done"
  | "offline"
  | "unknown";

export type AttentionSession = {
  id: string;
  managed: false;
  eventId: string;
  sessionId: string;
  agentId: string;
  cluster: string;
  accountTier: "root" | "admin" | "user";
  unixUser: string;
  harness: string;
  harnessVersion: string;
  sessionToken: string;
  node: string;
  slurmJobId?: string;
  adapterInstanceId: string;
  sessionEpoch: string;
  sequence: number;
  activity: string;
  outcome?: "completed" | "failed" | "cancelled" | "interrupted";
  since: string;
  observedAt: string;
  receivedAt: string;
  progressAt?: string;
  repeatedToolCount?: number;
  errorRepeatCount?: number;
  summary?: string;
  summaryKind: string;
  sourceState: string;
  sourceHealth: string;
  freshness: "fresh" | "stale";
  continuity: "unknown" | "ok" | "gap";
  attentionState: AttentionState;
  stuckReason?: string;
};

export type AttentionSnapshot = {
  schema: "hi/fleet-attention-view/v1";
  sessions: AttentionSession[];
  sources: Record<
    string,
    {
      adapterInstanceId: string;
      sourceHealth: string;
      observedAt: string;
      receivedAt: string;
      freshness: "fresh" | "stale";
    }
  >;
  gaps: number;
  invalid: number;
  dropped: number;
  replayWindow: { sessions: number; sources: number };
};

export type AttentionTierGroup = {
  accountTier: AttentionSession["accountTier"];
  sessions: AttentionSession[];
};

export type AttentionClusterGroup = {
  cluster: string;
  needsAttention: number;
  sessions: AttentionSession[];
  tiers: AttentionTierGroup[];
};

const statePriority: AttentionState[] = [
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
const tierPriority: AttentionSession["accountTier"][] = [
  "root",
  "admin",
  "user",
];

export function attentionFreshness(
  session: AttentionSession,
  now: number,
  live: boolean,
): AttentionSession["freshness"] {
  if (!live || session.freshness === "stale") return "stale";
  const age = now - Date.parse(session.observedAt);
  return Number.isFinite(age) && age <= 90000 ? "fresh" : "stale";
}

export const needsAttention = (session: AttentionSession) =>
  ["blocked_question", "waiting_input"].includes(session.attentionState);

const byAttention = (a: AttentionSession, b: AttentionSession) =>
  statePriority.indexOf(a.attentionState) -
    statePriority.indexOf(b.attentionState) ||
  a.since.localeCompare(b.since) ||
  a.id.localeCompare(b.id);

export function groupAttentionSessions(
  sessions: AttentionSession[],
): AttentionClusterGroup[] {
  const clusters = new Map<string, AttentionSession[]>();
  for (const session of sessions) {
    const grouped = clusters.get(session.cluster) ?? [];
    grouped.push(session);
    clusters.set(session.cluster, grouped);
  }
  return [...clusters.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cluster, clusterSessions]) => {
      const sorted = clusterSessions.sort(byAttention);
      const tiers = tierPriority
        .map((accountTier) => ({
          accountTier,
          sessions: sorted.filter(
            (session) => session.accountTier === accountTier,
          ),
        }))
        .filter((tier) => tier.sessions.length > 0);
      return {
        cluster,
        needsAttention: sorted.filter(needsAttention).length,
        sessions: sorted,
        tiers,
      };
    });
}

export function attentionTransitions(
  previous: AttentionSnapshot | undefined,
  current: AttentionSnapshot,
  live = true,
): AttentionSession[] {
  if (
    !live ||
    !previous ||
    previous.sessions.length === 0 ||
    previous.gaps !== current.gaps
  )
    return [];
  const previousSessions = new Map(
    previous.sessions.map((session) => [session.id, session]),
  );
  return current.sessions.filter((session) => {
    const before = previousSessions.get(session.id);
    return Boolean(
      before &&
      needsAttention(session) &&
      !needsAttention(before) &&
      before.managed === false &&
      session.managed === false &&
      before.freshness === "fresh" &&
      session.freshness === "fresh" &&
      before.sourceHealth === "connected" &&
      session.sourceHealth === "connected" &&
      before.adapterInstanceId === session.adapterInstanceId &&
      before.sessionEpoch === session.sessionEpoch &&
      session.sequence === before.sequence + 1 &&
      session.continuity === "ok" &&
      Date.parse(session.since) > Date.parse(before.since),
    );
  });
}

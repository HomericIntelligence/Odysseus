export const observedAt = "2026-11-26T14:03:11.000Z";
export const interactiveSubject =
  "hi.fleet.observations.interactive.v1.cluster-a.admin.claude-code.session-token-1";

export function interactiveObservation(overrides = {}) {
  const { interactive: interactiveOverrides, ...envelopeOverrides } = overrides;
  return {
    source: "hephaestus",
    target: "odysseus",
    eventId: "event-1",
    operation: "snapshot",
    observedAt,
    sessionId: "session-123",
    agentId: "main",
    host: "cn042",
    interactive: {
      schema: "hi/fleet-interactive/v1",
      cluster: "cluster-a",
      accountTier: "admin",
      unixUser: "service-admin",
      harness: "claude-code",
      harnessVersion: "2.1.4",
      sessionToken: "session-token-1",
      node: "cn042",
      slurmJobId: "88421",
      adapterInstanceId: "adapter-1",
      sessionEpoch: "epoch-1",
      sequence: 1,
      activity: "waiting_approval",
      since: "2026-11-26T14:02:40.000Z",
      summary: "Permission requested",
      summaryKind: "redacted-event",
      sourceState: "permission_prompt",
      sourceHealth: "connected",
      ...interactiveOverrides,
    },
    ...envelopeOverrides,
  };
}

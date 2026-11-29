import { useMemo, useState } from "react";
import {
  attentionFreshness,
  groupAttentionSessions,
  needsAttention,
  type AttentionSnapshot,
} from "./attention";

const display = (value: string) => value.replaceAll("_", " ");
const age = (stamp: string, now: number) =>
  `${Math.max(0, Math.floor((now - Date.parse(stamp)) / 1000))}s ago`;

type Props = {
  attention?: AttentionSnapshot;
  now: number;
  live: boolean;
  notificationPermission: NotificationPermission | "unsupported";
  onEnableNotifications: () => void;
};

export function AttentionPanel({
  attention,
  now,
  live,
  notificationPermission,
  onEnableNotifications,
}: Props) {
  const [needsOnly, setNeedsOnly] = useState(false);
  const groups = useMemo(
    () =>
      groupAttentionSessions(attention?.sessions ?? [])
        .map((group) => ({
          ...group,
          sessions: needsOnly
            ? group.sessions.filter(needsAttention)
            : group.sessions,
        }))
        .filter((group) => group.sessions.length > 0)
        .map((group) => ({
          ...group,
          tiers: group.tiers
            .map((tier) => ({
              ...tier,
              sessions: needsOnly
                ? tier.sessions.filter(needsAttention)
                : tier.sessions,
            }))
            .filter((tier) => tier.sessions.length > 0),
        })),
    [attention?.sessions, needsOnly],
  );
  const needsCount = (attention?.sessions ?? []).filter(needsAttention).length;

  return (
    <section
      className="panel attention-panel"
      aria-label="Interactive attention"
    >
      <div className="panel-heading attention-heading">
        <div>
          <h2>Interactive attention</h2>
          <p>
            Unmanaged observed sessions. No task claims, execution ownership, or
            command authority.
          </p>
        </div>
        <div className="attention-actions">
          <button
            className={needsOnly ? "filter-chip" : ""}
            aria-pressed={needsOnly}
            onClick={() => setNeedsOnly((value) => !value)}
          >
            Needs me only
          </button>
          {notificationPermission === "granted" ? (
            <span className="status-badge">Notifications enabled</span>
          ) : (
            <button
              disabled={notificationPermission !== "default"}
              onClick={onEnableNotifications}
            >
              {notificationPermission === "denied"
                ? "Notifications blocked"
                : notificationPermission === "unsupported"
                  ? "Notifications unavailable"
                  : "Enable notifications"}
            </button>
          )}
        </div>
      </div>
      <div className="attention-summary" aria-label="Attention statistics">
        <span>
          <strong>{needsCount}</strong> need attention
        </span>
        <span>
          <strong>{attention?.sessions.length ?? 0}</strong> observed sessions
        </span>
        <span>
          <strong>
            {
              (attention?.sessions ?? []).filter(
                (session) => attentionFreshness(session, now, live) === "stale",
              ).length
            }
          </strong>{" "}
          stale
        </span>
      </div>
      {!live && (
        <div className="notice" role="status">
          Live updates are disconnected. Cards show last-reported state and
          stale heartbeats; reconnecting does not create notifications.
        </div>
      )}
      {Boolean(attention?.gaps || attention?.invalid || attention?.dropped) && (
        <div className="notice" role="status">
          Attention coverage is partial. {attention?.gaps ?? 0} source sequence
          gaps; {attention?.invalid ?? 0} invalid interactive frames;{" "}
          {attention?.dropped ?? 0} sessions left the bounded projection.
        </div>
      )}
      {!groups.length && (
        <div className="empty">
          <h3>
            {needsOnly && attention?.sessions.length
              ? "No sessions need attention"
              : "No observed interactive sessions"}
          </h3>
          <p>
            Sessions appear after an authorized harness adapter publishes a
            validated full-state heartbeat. Missing heartbeats become stale;
            they do not prove that an agent is offline.
          </p>
        </div>
      )}
      {groups.map((group) => (
        <section className="attention-cluster" key={group.cluster}>
          <header>
            <h3>{group.cluster}</h3>
            <span className={group.needsAttention ? "attention-count" : ""}>
              {group.needsAttention} need attention
            </span>
          </header>
          {group.tiers.map((tier) => (
            <section className="attention-tier" key={tier.accountTier}>
              <h4>
                {tier.accountTier} account <span>{tier.sessions.length}</span>
              </h4>
              <div className="attention-grid">
                {tier.sessions.map((session) => (
                  <article
                    className={`attention-card attention-${session.attentionState}`}
                    key={session.id}
                  >
                    <div className="attention-card-heading">
                      <span className="status-badge">
                        {live ? "" : "Last reported · "}
                        {display(session.attentionState)}
                      </span>
                      <span className="mono">
                        {session.harness} · agent {session.agentId}
                      </span>
                    </div>
                    <h4>{session.sessionId}</h4>
                    {session.summaryKind !== "none" && session.summary && (
                      <p>{session.summary}</p>
                    )}
                    {session.stuckReason && (
                      <p className="attention-reason">{session.stuckReason}</p>
                    )}
                    <dl>
                      <dt>Node / allocation</dt>
                      <dd>
                        {session.node}
                        {session.slurmJobId
                          ? ` · Slurm ${session.slurmJobId}`
                          : " · No Slurm allocation reported"}
                      </dd>
                      <dt>Identity</dt>
                      <dd>
                        {session.unixUser} · {session.harnessVersion}
                      </dd>
                      <dt>Observed</dt>
                      <dd>
                        <time dateTime={session.observedAt}>
                          {age(session.observedAt, now)}
                        </time>
                      </dd>
                      <dt>In state since</dt>
                      <dd>
                        <time dateTime={session.since}>
                          {age(session.since, now)}
                        </time>
                      </dd>
                    </dl>
                    <div className="attention-health">
                      <span>{session.sourceHealth} source</span>
                      <span>
                        {attentionFreshness(session, now, live)} heartbeat
                      </span>
                      <span>{session.continuity} continuity</span>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </section>
      ))}
    </section>
  );
}

import { useState } from "react";
import {
  deriveFactoryCards,
  type FactoryResourceItem,
  type FactoryTask,
  type GateStatus,
} from "./factory";
import "./FactoryPanel.css";

const label = (value?: string) =>
  value
    ? value.replaceAll("_", " ").replace(/^./, (match) => match.toUpperCase())
    : "Not reported";
const timestamp = (value?: string) =>
  value
    ? new Date(value).toISOString().replace("T", " ").replace(".000Z", " UTC")
    : "Not reported";
const gateClass = (gate: GateStatus) =>
  gate === "GO" ? "go" : gate === "NO-GO" ? "no-go" : "pending";

export function FactoryPanel({
  tasks,
  items,
  source,
  now,
  truncated,
}: {
  tasks: FactoryTask[];
  items: FactoryResourceItem[];
  source?: { status: string; observedAt: string };
  now: number;
  truncated?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [state, setState] = useState("");
  const cards = deriveFactoryCards(tasks, items, source, now);
  const states = [...new Set(cards.map((card) => card.state))].sort();
  const visible = cards.filter(
    (card) =>
      (!state || card.state === state) &&
      (!query ||
        JSON.stringify(card).toLowerCase().includes(query.toLowerCase())),
  );
  const freshness = cards[0]?.freshness ?? "Unknown";
  const status = source?.status ?? "not_configured";
  const blocked = cards.filter((card) => card.blockers.length > 0).length;
  const clarifying = cards.filter((card) => card.pendingQuestion).length;
  const pendingAdmission = cards.filter((card) => card.pendingAdmission).length;
  return (
    <section className="factory" aria-label="GitHub-triggered software factory">
      <div className="panel factory-health">
        <div className="panel-heading">
          <div>
            <h2>GitHub-triggered software factory</h2>
            <p>
              Agamemnon owns admission, claims, and gates. GitHub holds durable
              issues, labels, reviews, and merge state. Fleet projects observed
              state only.
            </p>
          </div>
          <span
            className={`factory-status ${freshness === "Current" ? "current" : ""}`}
          >
            {label(status)} · {freshness}
          </span>
        </div>
        <p className="factory-explanation">
          Intake requires an allowlisted repository issue assigned to the
          factory identity with exactly one authoritative state:* label.
          Workflow stage, claim ownership, review gates, CI evidence, and
          blockers remain separate fields.
        </p>
        <div className="factory-counts" aria-label="Factory task summary">
          <div>
            <span>Tasks</span>
            <strong>{cards.length}</strong>
          </div>
          <div>
            <span>With blockers</span>
            <strong>{blocked}</strong>
          </div>
          <div>
            <span>Waiting for clarification</span>
            <strong>{clarifying}</strong>
          </div>
          <div>
            <span>Pending admission</span>
            <strong>{pendingAdmission}</strong>
          </div>
        </div>
        {status === "not_configured" && (
          <p className="notice" role="status">
            Factory polling is not configured for this Fleet instance.
          </p>
        )}
        {status !== "connected" && status !== "not_configured" && (
          <p className="notice" role="status">
            Showing the last available factory tasks. The source is{" "}
            {label(status).toLowerCase()}; freshness is{" "}
            {freshness.toLowerCase()}.
          </p>
        )}
        {truncated && (
          <p className="notice" role="status">
            The fetched task list is truncated; later tasks are not shown.
          </p>
        )}
        {source?.observedAt && (
          <small className="factory-observed">
            Last successful factory read: {timestamp(source.observedAt)}
          </small>
        )}
      </div>
      <div className="panel factory-board">
        <div className="panel-heading">
          <div>
            <h2>Factory tasks</h2>
            <p>
              Every card separates stage, GitHub gate, mesh admission, agent
              activity, and blockers.
            </p>
          </div>
          <span>
            {visible.length} of {cards.length} tasks
          </span>
        </div>
        <div className="factory-filters">
          <input
            type="search"
            aria-label="Filter factory tasks"
            placeholder="Filter repository, issue, agent, question, blocker…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label="Filter by state label"
            value={state}
            onChange={(event) => setState(event.target.value)}
          >
            <option value="">All state labels</option>
            {states.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </div>
        {visible.length ? (
          <div className="factory-grid">
            {visible.map((card) => {
              const latestVerdict = card.verdicts.at(-1);
              return (
                <article className="factory-card" key={card.id}>
                  <header className="factory-card-header">
                    <div>
                      <strong>
                        {card.repository}#{card.issue}
                      </strong>
                      <small className="mono">{card.id}</small>
                    </div>
                    <span
                      className={`factory-freshness freshness-${card.freshness.toLowerCase()}`}
                    >
                      {card.freshness}
                    </span>
                  </header>
                  <div className="factory-card-stage">
                    <span className="factory-state">{card.state}</span>
                    <strong>{card.stage}</strong>
                  </div>
                  <dl className="factory-dimensions">
                    <div>
                      <dt>GitHub gate</dt>
                      <dd>
                        {card.state} · latest{" "}
                        {latestVerdict ? latestVerdict.kind : "No verdict"}
                      </dd>
                    </div>
                    <div>
                      <dt>Mesh admission</dt>
                      <dd>{card.mesh}</dd>
                    </div>
                    <div>
                      <dt>Assigned agent</dt>
                      <dd>{card.agent.agentId ?? "Not reported"}</dd>
                      <small>
                        Worker {card.agent.workerId ?? "Not reported"} · Session{" "}
                        {card.agent.sessionId ?? "Not reported"} · Host{" "}
                        {card.agent.host ?? "Not reported"}
                      </small>
                    </div>
                    <div>
                      <dt>Worker / session state</dt>
                      <dd>{card.agent.activity ?? "Not reported"}</dd>
                    </div>
                    <div>
                      <dt>Attention</dt>
                      <dd>{card.attention}</dd>
                    </div>
                    <div>
                      <dt>Label projection</dt>
                      <dd>
                        {card.labelProjection
                          ? `${card.labelProjection.status ?? "pending"} (${card.labelProjection.attempts ?? 0} attempts)`
                          : "Not reported"}
                      </dd>
                    </div>
                  </dl>
                  <div className="factory-gates" aria-label="Review gates">
                    {(
                      [
                        ["research", card.gates.research],
                        ["plan", card.gates.plan],
                        ["implementation", card.gates.implementation],
                      ] as const
                    ).map(([gate, statusValue]) => (
                      <span
                        key={gate}
                        className={`factory-gate gate-${gateClass(statusValue)}`}
                      >
                        {label(gate)}: {statusValue}
                      </span>
                    ))}
                  </div>
                  <div className="factory-blockers">
                    <h3>Blockers</h3>
                    {card.blockers.length ? (
                      <ul>
                        {card.blockers.map((blocker) => (
                          <li key={blocker}>{blocker}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="factory-clear">None reported</p>
                    )}
                  </div>
                  <footer className="factory-card-footer">
                    <span>
                      Generation {card.generation} · Attempt {card.attempt} ·
                      Verdicts {card.verdicts.length}
                    </span>
                    <span className="mono">
                      Updated {timestamp(card.updatedAt)}
                    </span>
                  </footer>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="empty">
            <h3>
              {cards.length
                ? "No factory tasks match these filters"
                : status === "not_configured"
                  ? "Factory source not configured"
                  : "No factory tasks observed"}
            </h3>
            <p>
              {cards.length
                ? "Clear a filter to see retained factory tasks."
                : "Tasks appear when Agamemnon admits an eligible factory-assigned issue or accepts a task through its API."}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

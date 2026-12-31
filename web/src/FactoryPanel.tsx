import { useEffect, useState } from "react";
import {
  FACTORY_CONTROL_ACTIONS,
  deriveFactoryCards,
  factoryAvailableActions,
  type FactoryCard,
  type FactoryControlAction,
  type FactoryResourceItem,
  type FactoryTask,
  type GateStatus,
} from "./factory";
import "./FactoryPanel.css";

type FactoryControlCapabilities = {
  enabled: boolean;
  actions: FactoryControlAction[];
};
const actionLabels: Record<FactoryControlAction, string> = {
  pause: "Pause",
  resume: "Resume",
  retry: "Retry",
  cancel: "Cancel",
};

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
  const [capabilities, setCapabilities] =
    useState<FactoryControlCapabilities | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/capabilities", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("capabilities unavailable");
        const data = (await response.json()).factoryControls;
        if (
          typeof data?.enabled !== "boolean" ||
          !Array.isArray(data.actions) ||
          !data.actions.every(
            (action: unknown) =>
              typeof action === "string" &&
              (FACTORY_CONTROL_ACTIONS as string[]).includes(action),
          )
        )
          throw new Error("invalid factory capabilities");
        if (!controller.signal.aborted)
          setCapabilities({
            enabled: data.enabled,
            actions: FACTORY_CONTROL_ACTIONS.filter((action) =>
              data.actions.includes(action),
            ),
          });
      })
      .catch(() => {
        if (!controller.signal.aborted) setCapabilities(null);
      });
    return () => controller.abort();
  }, []);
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
        {status !== "not_configured" &&
          capabilities &&
          !capabilities.enabled && (
            <p className="notice" role="status">
              Factory operator controls are disabled for this Fleet instance.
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
                  {capabilities?.enabled && (
                    <FactoryTaskControls
                      card={card}
                      actions={capabilities.actions}
                      enabled={
                        status === "connected" && card.freshness === "Current"
                      }
                    />
                  )}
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

function FactoryTaskControls({
  card,
  actions,
  enabled,
}: {
  card: FactoryCard;
  actions: FactoryControlAction[];
  enabled: boolean;
}) {
  const available = factoryAvailableActions(card).filter((action) =>
    actions.includes(action),
  );
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<FactoryControlAction | null>(null);
  const [receipt, setReceipt] = useState<{
    kind: "submitted" | "rejected" | "unknown";
    message: string;
  } | null>(null);

  async function run(action: FactoryControlAction) {
    if (pending || !enabled || !available.includes(action)) return;
    setPending(action);
    setReceipt(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    const trimmed = reason.trim();
    try {
      const response = await fetch("/api/factory/actions", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taskId: card.id,
          action,
          ...(trimmed ? { reason: trimmed } : {}),
        }),
        signal: controller.signal,
      });
      const result = await response.json().catch(() => null);
      if (
        response.status === 200 &&
        result?.status === "submitted" &&
        result.action === action &&
        result.taskId === card.id
      ) {
        setReceipt({
          kind: "submitted",
          message: `${actionLabels[action]} submitted to Agamemnon.`,
        });
        setReason("");
      } else if (
        result &&
        typeof result.error === "string" &&
        result.outcome === "not_submitted" &&
        [400, 404, 409, 503].includes(response.status)
      ) {
        setReceipt({
          kind: "rejected",
          message: `${actionLabels[action]} rejected: ${result.error.replaceAll("_", " ")}.`,
        });
      } else {
        setReceipt({
          kind: "unknown",
          message: `${actionLabels[action]} outcome unknown. Inspect refreshed state before retrying.`,
        });
      }
    } catch {
      setReceipt({
        kind: "unknown",
        message: `${actionLabels[action]} outcome unknown. Inspect refreshed state before retrying.`,
      });
    } finally {
      window.clearTimeout(timer);
      setPending(null);
    }
  }

  if (!available.length && !receipt) return null;
  return (
    <section
      className="factory-operator-controls"
      aria-label={`Operator controls for ${card.repository}#${card.issue}`}
    >
      <h3>Operator controls</h3>
      {available.length > 0 && (
        <label className="factory-control-reason">
          <span>Operator reason (optional)</span>
          <input
            type="text"
            maxLength={320}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            disabled={!enabled || pending !== null}
          />
        </label>
      )}
      {available.length > 0 && (
        <div className="factory-control-buttons">
          {available.map((action) => (
            <button
              key={action}
              type="button"
              className={`factory-control action-${action}`}
              disabled={!enabled || pending !== null}
              onClick={() => void run(action)}
            >
              {pending === action
                ? `${actionLabels[action]}…`
                : actionLabels[action]}
            </button>
          ))}
        </div>
      )}
      {!enabled && (
        <p className="factory-control-note">
          Controls require current factory observations.
        </p>
      )}
      {receipt && (
        <p
          className={`factory-control-receipt receipt-${receipt.kind}`}
          role="status"
        >
          {receipt.message}
        </p>
      )}
    </section>
  );
}

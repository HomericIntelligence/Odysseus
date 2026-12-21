import type { CapacityPool, CapacitySummary, FleetConfig } from "./capacity";

const display = (value: unknown) =>
  value === undefined || value === null || value === ""
    ? "Not reported"
    : String(value).replaceAll("_", " ");
const title = (value: string) =>
  value === "laptop"
    ? "Laptop"
    : value === "m1"
      ? "M1"
      : value === "m2"
        ? "M2"
        : value === "other"
          ? "Other / unassigned"
          : value.charAt(0).toUpperCase() + value.slice(1);

export type WorkerRecord = {
  id: string;
  host?: string;
  poolId?: string;
  allocationId?: string;
  status?: string;
  generation?: number;
  capacity?: number;
  backend?: string;
  purpose?: string;
  [key: string]: unknown;
};

export type PoolRecord = {
  id: string;
  name?: string;
  capacity?: number;
  host?: string;
  backend?: string;
  purpose?: string;
  status?: string;
  [key: string]: unknown;
};

type Props = {
  summary: CapacitySummary;
  config?: FleetConfig;
  pools: PoolRecord[];
  workers: WorkerRecord[];
  query: string;
  hostFilter: string;
  onSelect: (worker: WorkerRecord) => void;
};

function ConfiguredPools({
  pools,
  fleets,
  status,
}: {
  pools: CapacityPool[];
  fleets: FleetConfig["fleets"];
  status: CapacitySummary["status"];
}) {
  if (status === "not_configured")
    return (
      <div className="capacity-note" role="status">
        Myrmidons configuration is not configured. Set{" "}
        <code>ODYSSEUS_MYRMIDONS_DIR</code> to display configured fleet targets
        and execution pools. No configured target is assumed from the interface.
      </div>
    );
  if (status === "unavailable")
    return (
      <div className="capacity-note" role="status">
        Configured fleet manifests are unavailable. Configured targets and pools
        are not shown. Verify the operator manifest directory and restart or
        wait for the next refresh.
      </div>
    );
  if (!pools.length && !fleets.length)
    return (
      <div className="capacity-note" role="status">
        The configured Myrmidons dataset contains no Fleet or ExecutionPool
        manifests.
      </div>
    );
  return (
    <>
      {fleets.length > 0 && (
        <div className="capacity-grid">
          {fleets.map((fleet) => (
            <article className="capacity-card" key={fleet.name}>
              <span className="eyebrow">Configured fleet</span>
              <h3>{fleet.displayName ?? fleet.name}</h3>
              <p>
                {fleet.name} · {fleet.capacity} logical conversation slots
              </p>
              <dl>
                <dt>Laptop</dt>
                <dd>{display(fleet.expectedCapacityByHost?.laptop)}</dd>
                <dt>M1</dt>
                <dd>{display(fleet.expectedCapacityByHost?.m1)}</dd>
                <dt>M2</dt>
                <dd>{display(fleet.expectedCapacityByHost?.m2)}</dd>
                <dt>Pools</dt>
                <dd>{fleet.executionPools.join(", ")}</dd>
              </dl>
            </article>
          ))}
        </div>
      )}
      {pools.length > 0 && (
        <div className="capacity-grid capacity-pool-grid">
          {pools.map((pool) => (
            <article className="capacity-card" key={pool.name}>
              <span className="eyebrow">
                {pool.purpose === "agents" ? "Agent pool" : "Build pool"}
              </span>
              <h3>{pool.displayName ?? pool.name}</h3>
              <p>
                {title(pool.host)} · {display(pool.backend)}
                {pool.platform ? ` · ${pool.platform}` : ""}
              </p>
              <dl>
                <dt>Runtime slots</dt>
                <dd>
                  {pool.workers} worker{pool.workers === 1 ? "" : "s"} ×{" "}
                  {pool.conversationsPerWorker} conversation
                  {pool.conversationsPerWorker === 1 ? "" : "s"}
                  {pool.purpose === "agents"
                    ? ` = ${pool.agentCapacity}`
                    : " · builds"}
                </dd>
                {pool.allocation && (
                  <>
                    <dt>Allocation</dt>
                    <dd>
                      {display(pool.allocation.cpus)} CPU ·{" "}
                      {display(pool.allocation.memoryGiB)} GiB ·{" "}
                      {display(pool.allocation.gpus)} GPU
                    </dd>
                  </>
                )}
                {pool.slurm && (
                  <>
                    <dt>Slurm</dt>
                    <dd>
                      {pool.slurm.partition}
                      {pool.slurm.transport ? ` · ${pool.slurm.transport}` : ""}
                      {pool.slurm.containerPlugin
                        ? ` · ${pool.slurm.containerPlugin}`
                        : ""}
                    </dd>
                    {pool.slurm.nodeList?.length ? (
                      <>
                        <dt>Slurm nodes</dt>
                        <dd>{pool.slurm.nodeList.join(", ")}</dd>
                      </>
                    ) : null}
                  </>
                )}
                <dt>Admission</dt>
                <dd>{pool.admissionEnabled ? "Enabled" : "Disabled"}</dd>
                <dt>Schedule</dt>
                <dd>{pool.scheduleEnabled ? "Enabled" : "Disabled"}</dd>
                <dt>Image</dt>
                <dd>
                  {pool.imageState === "pinned"
                    ? "Pinned digest"
                    : pool.imageState === "not_required"
                      ? "Native runtime"
                      : "Unresolved"}
                </dd>
                {pool.workerIds?.length ? (
                  <>
                    <dt>Worker IDs</dt>
                    <dd>{pool.workerIds.join(", ")}</dd>
                  </>
                ) : null}
              </dl>
            </article>
          ))}
        </div>
      )}
    </>
  );
}

export function FleetCapacity({
  summary,
  config,
  pools,
  workers,
  query,
  hostFilter,
  onSelect,
}: Props) {
  const matchQuery = (item: unknown) =>
    !query || JSON.stringify(item).toLowerCase().includes(query.toLowerCase());
  const visibleWorkers = workers.filter(
    (worker) =>
      matchQuery(worker) && (!hostFilter || worker.host === hostFilter),
  );
  const sites = (["laptop", "m1", "m2", "other"] as const).filter(
    (site) =>
      site !== "other" ||
      summary.sites.other.workers > 0 ||
      summary.sites.other.sessions > 0 ||
      summary.sites.other.allocations > 0,
  );
  return (
    <>
      <section className="panel capacity-panel" aria-label="Fleet capacity">
        <div className="panel-heading">
          <div>
            <h2>Fleet capacity</h2>
            <p>
              Configured targets and observed controller records stay separate.
              Assignment or registration is not active execution.
            </p>
          </div>
          <span>
            {summary.configuredPools} configured pools ·{" "}
            {summary.configuredFleets} configured fleets
          </span>
        </div>
        {!summary.live && (
          <div className="notice" role="status">
            Controller records are stale or unavailable. Site totals show the
            last reported registration; active agents are not counted.
          </div>
        )}
        {summary.targetConflict && (
          <div className="notice" role="status">
            Configured fleets declare different expected capacity. No single
            target is assumed.
          </div>
        )}
        {summary.ambiguousAgents > 0 && (
          <div className="notice" role="status">
            {summary.ambiguousAgents} active agent identity
            {summary.ambiguousAgents === 1 ? " is" : "s are"} reported against
            multiple sites and excluded from site totals.
          </div>
        )}
        <section className="capacity-section">
          <div className="capacity-section-heading">
            <h3>Configured fleet targets</h3>
            <span>Desired state · not observed execution</span>
          </div>
          <ConfiguredPools
            pools={config?.pools ?? []}
            fleets={config?.fleets ?? []}
            status={summary.status}
          />
        </section>
        <section className="capacity-section">
          <div className="capacity-section-heading">
            <h3>Observed capacity by site</h3>
            <span>
              {summary.targets
                ? `${summary.targets.total} configured target slots`
                : "No single configured target"}
            </span>
          </div>
          <div className="capacity-grid">
            {sites.map((name) => {
              const site = summary.sites[name];
              const hasTarget = site.target !== null;
              return (
                <article className="capacity-card" key={name}>
                  <span className="eyebrow">Observed site</span>
                  <h3>{title(name)}</h3>
                  <p>
                    {summary.live
                      ? `${site.activeAgents}${hasTarget ? ` / ${site.target}` : ""} observed active issue agents`
                      : "Active agent count unknown while source is stale"}
                  </p>
                  {hasTarget && (
                    <p className="capacity-target-note">
                      {site.target} configured target slots
                    </p>
                  )}
                  <dl>
                    <dt>Workers</dt>
                    <dd>
                      {site.workers}
                      {site.drainingWorkers > 0
                        ? ` · ${site.drainingWorkers} draining`
                        : ""}
                    </dd>
                    <dt>Worker capacity</dt>
                    <dd>
                      {site.workers === 0
                        ? "No workers reported"
                        : site.reportedWorkerCapacity > 0
                          ? `${site.reportedWorkerCapacity} slots${
                              site.workersMissingCapacity
                                ? ` · ${site.workersMissingCapacity} missing`
                                : ""
                            }`
                          : "Not reported"}
                    </dd>
                    <dt>Allocations</dt>
                    <dd>
                      {site.workers === 0
                        ? "None reported"
                        : `${site.allocations} present${
                            site.workersMissingAllocation
                              ? ` · ${site.workersMissingAllocation} missing`
                              : ""
                          }`}
                    </dd>
                    <dt>Sessions</dt>
                    <dd>
                      {site.sessions} total · {site.claimedSessions} claimed ·{" "}
                      {site.reservedSessions} reserved
                    </dd>
                  </dl>
                </article>
              );
            })}
          </div>
        </section>
        <section className="capacity-section">
          <div className="capacity-section-heading">
            <h3>Observed pools</h3>
            <span>Reported by Agamemnon · read only</span>
          </div>
          {pools.length ? (
            <div className="capacity-grid">
              {pools.map((pool) => {
                const poolWorkers = workers.filter(
                  (worker) => worker.poolId === pool.id,
                );
                const reported = poolWorkers
                  .map((worker) => worker.capacity)
                  .filter(
                    (value): value is number =>
                      typeof value === "number" &&
                      Number.isSafeInteger(value) &&
                      value > 0,
                  );
                return (
                  <article className="capacity-card" key={pool.id}>
                    <span className="eyebrow">Observed pool</span>
                    <h3>{pool.name ?? pool.id}</h3>
                    <p>
                      {pool.id} · {display(pool.host)} · {display(pool.backend)}{" "}
                      · {display(pool.purpose)}
                    </p>
                    <dl>
                      <dt>Pool capacity</dt>
                      <dd>{display(pool.capacity)}</dd>
                      <dt>Status</dt>
                      <dd>{display(pool.status)}</dd>
                      <dt>Observed workers</dt>
                      <dd>{poolWorkers.length}</dd>
                      <dt>Reported capacity</dt>
                      <dd>
                        {reported.length
                          ? `${reported.reduce((sum, value) => sum + value, 0)} slots`
                          : "Not reported"}
                      </dd>
                    </dl>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="capacity-note">
              No observed pools reported by Agamemnon.
            </div>
          )}
        </section>
      </section>
      <section className="panel">
        <div className="panel-heading">
          <h2>Workers &amp; allocations</h2>
          <span>{workers.length} registered</span>
        </div>
        <div className="worker-grid">
          {visibleWorkers.map((worker) => (
            <button
              className="worker-card"
              key={worker.id}
              onClick={() => onSelect(worker)}
            >
              <span className="eyebrow">{display(worker.host)}</span>
              <h3>{worker.id}</h3>
              <p>{display(worker.poolId)}</p>
              <dl>
                <dt>Allocation</dt>
                <dd>{display(worker.allocationId)}</dd>
                <dt>Status</dt>
                <dd>{display(worker.status)}</dd>
                <dt>Capacity</dt>
                <dd>{display(worker.capacity)}</dd>
                <dt>Generation</dt>
                <dd>{display(worker.generation)}</dd>
              </dl>
            </button>
          ))}
          {!workers.length && (
            <div className="empty">
              <span>▦</span>
              <h3>No registered workers</h3>
              <p>
                Workers appear after Agamemnon reports their registration. The
                108-agent target is not a live capacity measurement.
              </p>
            </div>
          )}
        </div>
      </section>
    </>
  );
}

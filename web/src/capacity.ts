import { isActiveIssueSession, type TrackedItem } from "./selectors.ts";

export type CapacitySite = "laptop" | "m1" | "m2" | "other";
export const CAPACITY_SITES: CapacitySite[] = ["laptop", "m1", "m2", "other"];

export type CapacityAllocation = {
  cpus?: number;
  memoryGiB?: number;
  gpus?: number;
};

export type CapacityPool = {
  name: string;
  displayName?: string;
  host: string;
  backend: "native" | "container" | "slurm";
  purpose: "agents" | "builds";
  platform?: string;
  exclusiveGroup?: string;
  workers: number;
  conversationsPerWorker: number;
  agentCapacity: number;
  allocation?: CapacityAllocation;
  admissionEnabled?: boolean;
  scheduleEnabled?: boolean;
  imageState?: "unresolved" | "pinned" | "not_required";
  workerIds?: string[];
  runtime?: { program?: string; version?: string };
  slurm?: {
    partition?: string;
    transport?: string;
    containerPlugin?: string;
    nodeList?: string[];
  };
};

export type CapacityFleet = {
  name: string;
  displayName?: string;
  executionPools: string[];
  capacity: number;
  expectedCapacity?: number;
  expectedCapacityByHost?: Record<string, number>;
};

export type FleetConfig = {
  status: "configured" | "unavailable" | "not_configured";
  reason?: string;
  fleets: CapacityFleet[];
  pools: CapacityPool[];
};

export type CapacityTargets = {
  total: number;
  bySite: Record<"laptop" | "m1" | "m2", number | null>;
};

export type SiteCapacity = {
  site: CapacitySite;
  workers: number;
  drainingWorkers: number;
  reportedWorkerCapacity: number;
  workersMissingCapacity: number;
  allocations: number;
  workersMissingAllocation: number;
  sessions: number;
  claimedSessions: number;
  reservedSessions: number;
  activeAgents: number;
  target: number | null;
};

export type CapacitySummary = {
  live: boolean;
  status: FleetConfig["status"];
  reason?: string;
  targets: CapacityTargets | null;
  targetConflict: boolean;
  sites: Record<CapacitySite, SiteCapacity>;
  activeAgents: number;
  ambiguousAgents: number;
  configuredFleets: number;
  configuredPools: number;
};

const siteFromToken = (value: unknown): CapacitySite | undefined => {
  if (typeof value !== "string") return undefined;
  const token = value.trim().toLowerCase();
  if (!token) return undefined;
  if (token === "laptop" || /^laptop(?:$|[-_.])/.test(token)) return "laptop";
  if (/^m1(?:$|[-_.]|p)/.test(token)) return "m1";
  if (/^m2(?:$|[-_.]|p)/.test(token)) return "m2";
  return undefined;
};

export function capacitySite(record: {
  host?: unknown;
  poolId?: unknown;
  workerId?: unknown;
}): CapacitySite {
  return (
    siteFromToken(record.host) ??
    siteFromToken(record.poolId) ??
    siteFromToken(record.workerId) ??
    "other"
  );
}

export function resolveCapacityTargets(config: FleetConfig | undefined): {
  targets: CapacityTargets | null;
  conflict: boolean;
} {
  if (!config || config.status !== "configured" || !config.fleets.length)
    return { targets: null, conflict: false };
  const pools = new Map(config.pools.map((pool) => [pool.name, pool]));
  const candidates: string[] = [];
  const totals: number[] = [];
  for (const fleet of config.fleets) {
    const byHost: Record<string, number> = {};
    for (const name of fleet.executionPools) {
      const pool = pools.get(name);
      if (!pool || pool.purpose !== "agents") continue;
      byHost[pool.host] = (byHost[pool.host] ?? 0) + pool.agentCapacity;
    }
    const declared = fleet.expectedCapacityByHost ?? byHost;
    const hosts = new Set([...Object.keys(byHost), ...Object.keys(declared)]);
    const normalized = Object.fromEntries(
      [...hosts]
        .sort()
        .map((host) => [host, declared[host] ?? byHost[host] ?? 0]),
    );
    candidates.push(JSON.stringify(normalized));
    totals.push(
      Object.values(normalized).reduce((sum, value) => sum + value, 0),
    );
  }
  if (new Set(candidates).size !== 1 || new Set(totals).size !== 1)
    return { targets: null, conflict: true };
  const byHost = JSON.parse(candidates[0]) as Record<string, number>;
  return {
    targets: {
      total: totals[0],
      bySite: {
        laptop: byHost.laptop ?? null,
        m1: byHost.m1 ?? null,
        m2: byHost.m2 ?? null,
      },
    },
    conflict: false,
  };
}

const emptySite = (site: CapacitySite): SiteCapacity => ({
  site,
  workers: 0,
  drainingWorkers: 0,
  reportedWorkerCapacity: 0,
  workersMissingCapacity: 0,
  allocations: 0,
  workersMissingAllocation: 0,
  sessions: 0,
  claimedSessions: 0,
  reservedSessions: 0,
  activeAgents: 0,
  target: null,
});

export function summarizeCapacity({
  fleetConfig,
  resources,
  items,
  now,
  ownershipLive,
}: {
  fleetConfig?: FleetConfig;
  resources: Record<string, unknown>;
  items: TrackedItem[];
  now: number;
  ownershipLive: boolean;
}): CapacitySummary {
  const sites = Object.fromEntries(
    CAPACITY_SITES.map((site) => [site, emptySite(site)]),
  ) as Record<CapacitySite, SiteCapacity>;
  const workers = Array.isArray(resources.workers)
    ? (resources.workers as Record<string, unknown>[])
    : [];
  for (const worker of workers) {
    if (!worker || typeof worker !== "object") continue;
    const site = capacitySite({
      host: worker.host,
      poolId: worker.poolId,
      workerId: worker.id ?? worker.workerId,
    });
    const stats = sites[site];
    stats.workers++;
    if (worker.status === "draining") stats.drainingWorkers++;
    if (
      Number.isSafeInteger(worker.capacity) &&
      (worker.capacity as number) > 0
    )
      stats.reportedWorkerCapacity += worker.capacity as number;
    else stats.workersMissingCapacity++;
    if (
      typeof worker.allocationId === "string" &&
      worker.allocationId.length > 0
    )
      stats.allocations++;
    else stats.workersMissingAllocation++;
  }
  const activeByAgent = new Map<string, Set<CapacitySite>>();
  for (const item of items) {
    if (item.kind !== "session") continue;
    const stats = sites[capacitySite(item)];
    stats.sessions++;
    if (item.claimStatus === "claimed") stats.claimedSessions++;
    if (item.claimStatus === "reserved") stats.reservedSessions++;
    if (
      ownershipLive &&
      isActiveIssueSession(item, now) &&
      typeof item.agentId === "string"
    ) {
      const set = activeByAgent.get(item.agentId) ?? new Set();
      set.add(capacitySite(item));
      activeByAgent.set(item.agentId, set);
    }
  }
  let ambiguousAgents = 0;
  for (const siteSet of activeByAgent.values()) {
    if (siteSet.size !== 1) {
      ambiguousAgents++;
      continue;
    }
    const [site] = siteSet;
    sites[site].activeAgents++;
  }
  const { targets, conflict } = resolveCapacityTargets(fleetConfig);
  for (const site of ["laptop", "m1", "m2"] as const)
    sites[site].target = targets?.bySite[site] ?? null;
  return {
    live: ownershipLive,
    status: fleetConfig?.status ?? "not_configured",
    ...(fleetConfig?.reason ? { reason: fleetConfig.reason } : {}),
    targets,
    targetConflict: conflict,
    sites,
    activeAgents: activeByAgent.size,
    ambiguousAgents,
    configuredFleets: fleetConfig?.fleets.length ?? 0,
    configuredPools: fleetConfig?.pools.length ?? 0,
  };
}

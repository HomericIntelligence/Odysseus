import { test } from "node:test";
import assert from "node:assert/strict";
import { FleetView } from "../server/view.mjs";
import { activeAgentCount } from "../src/selectors.ts";
import {
  CAPACITY_SITES,
  capacitySite,
  resolveCapacityTargets,
  summarizeCapacity,
} from "../src/capacity.ts";

const now = Date.parse("2026-09-10T18:00:00Z");

const pools = [
  {
    name: "laptop-container",
    host: "laptop",
    backend: "container",
    purpose: "agents",
    workers: 1,
    conversationsPerWorker: 12,
    agentCapacity: 12,
    allocation: { cpus: 8, memoryGiB: 12, gpus: 0 },
    admissionEnabled: false,
    scheduleEnabled: false,
    imageState: "unresolved",
    workerIds: ["laptop-container-01"],
  },
  {
    name: "m1-agents",
    host: "m1",
    backend: "slurm",
    purpose: "agents",
    workers: 2,
    conversationsPerWorker: 24,
    agentCapacity: 48,
    allocation: { cpus: 72, memoryGiB: 288, gpus: 0 },
    admissionEnabled: false,
    scheduleEnabled: false,
    imageState: "unresolved",
    workerIds: ["m1-agents-01", "m1-agents-02"],
    slurm: {
      partition: "main",
      transport: "ssh-attach",
      containerPlugin: "pyxis",
    },
  },
  {
    name: "m2-agents",
    host: "m2",
    backend: "slurm",
    purpose: "agents",
    workers: 2,
    conversationsPerWorker: 24,
    agentCapacity: 48,
    allocation: { cpus: 72, memoryGiB: 288, gpus: 0 },
    admissionEnabled: false,
    scheduleEnabled: false,
    imageState: "unresolved",
    workerIds: ["m2-agents-01", "m2-agents-02"],
    slurm: { partition: "cpuonly", transport: "ssh-attach" },
  },
  {
    name: "m1-builds",
    host: "m1",
    backend: "slurm",
    purpose: "builds",
    workers: 1,
    conversationsPerWorker: 0,
    agentCapacity: 0,
    allocation: { cpus: 18, memoryGiB: 72, gpus: 0 },
    admissionEnabled: false,
    scheduleEnabled: false,
    imageState: "unresolved",
    workerIds: ["m1-builds-01"],
    slurm: { partition: "main", transport: "ssh-attach" },
  },
];

const fleet = {
  name: "homeric-fleet-container",
  executionPools: ["laptop-container", "m1-agents", "m2-agents", "m1-builds"],
  capacity: 108,
  expectedCapacity: 108,
  expectedCapacityByHost: { laptop: 12, m1: 48, m2: 48 },
};

const configured = {
  status: "configured",
  fleets: [fleet],
  pools,
};

const session = (id, overrides = {}) => ({
  id,
  kind: "session",
  taskId: `task-${id}`,
  agentId: `agent-${id}`,
  workerId: "m1-agents-01",
  host: "m1",
  poolId: "m1-agents",
  generation: 1,
  claimStatus: "claimed",
  activity: "model_working",
  lastActivityAt: new Date(now - 1000).toISOString(),
  ...overrides,
});

test("configured fleet targets resolve to the 12 + 48 + 48 capacity across sites", () => {
  assert.deepEqual(resolveCapacityTargets(configured), {
    targets: {
      total: 108,
      bySite: { laptop: 12, m1: 48, m2: 48 },
    },
    conflict: false,
  });
  assert.deepEqual(resolveCapacityTargets(undefined), {
    targets: null,
    conflict: false,
  });
  assert.equal(
    resolveCapacityTargets({ status: "not_configured", fleets: [], pools: [] })
      .targets,
    null,
  );
});

test("conflicting configured fleet targets are not silently combined", () => {
  const second = {
    ...fleet,
    name: "homeric-fleet-native",
    expectedCapacity: 96,
    expectedCapacityByHost: { laptop: 0, m1: 48, m2: 48 },
  };
  assert.deepEqual(
    resolveCapacityTargets({
      status: "configured",
      fleets: [fleet, second],
      pools,
    }),
    { targets: null, conflict: true },
  );
});

test("site classification requires explicit site identity and avoids guessing", () => {
  assert.equal(capacitySite({ host: "laptop" }), "laptop");
  assert.equal(capacitySite({ poolId: "laptop-container" }), "laptop");
  assert.equal(capacitySite({ host: "m1" }), "m1");
  assert.equal(capacitySite({ host: "m1p-login-001" }), "m1");
  assert.equal(capacitySite({ host: "m2-agents-01" }), "m2");
  assert.equal(capacitySite({ host: "m10-other" }), "other");
  assert.equal(capacitySite({ host: "fs-mbz-gpu-001" }), "other");
  assert.equal(
    capacitySite({ host: "fs-mbz-gpu-001", poolId: "m2-agents" }),
    "m2",
  );
  assert.equal(capacitySite({}), "other");
});

test("observed capacity separates assignment, claims, active agents and stale observations", () => {
  const workers = [
    {
      id: "laptop-01",
      host: "laptop",
      poolId: "laptop-container",
      allocationId: "local-1",
      status: "running",
      capacity: 12,
    },
    {
      id: "m1-agents-01",
      host: "m1",
      poolId: "m1-agents",
      allocationId: "slurm-101",
      status: "draining",
      capacity: 24,
    },
    {
      id: "m1-agents-02",
      host: "m1",
      poolId: "m1-agents",
      status: "running",
    },
    {
      id: "m2-agents-01",
      host: "m2",
      poolId: "m2-agents",
      allocationId: "slurm-201",
      status: "running",
      capacity: 24,
    },
  ];
  const items = [
    session("one", { agentId: "agent-one", host: "m1" }),
    session("two", { agentId: "agent-two", host: "m2" }),
    session("stale", {
      agentId: "agent-stale",
      host: "m1",
      lastActivityAt: new Date(now - 16000).toISOString(),
    }),
    session("reserved", {
      agentId: "agent-reserved",
      host: "m2",
      claimStatus: "reserved",
    }),
    session("idle", {
      agentId: "agent-idle",
      host: "laptop",
      activity: "idle",
    }),
    session("unknown-site", {
      agentId: "agent-other",
      host: "host-x",
      poolId: "unknown",
      workerId: "other-worker",
    }),
  ];
  const summary = summarizeCapacity({
    fleetConfig: configured,
    resources: { workers },
    items,
    now,
    ownershipLive: true,
  });
  assert.equal(summary.status, "configured");
  assert.equal(summary.targets.total, 108);
  assert.deepEqual(summary.targets.bySite, { laptop: 12, m1: 48, m2: 48 });
  assert.equal(summary.activeAgents, 3);
  assert.equal(summary.ambiguousAgents, 0);
  assert.equal(activeAgentCount(items, now), 3);
  assert.deepEqual(
    CAPACITY_SITES.map((site) => summary.sites[site].activeAgents),
    [0, 1, 1, 1],
  );
  assert.equal(summary.sites.m1.workers, 2);
  assert.equal(summary.sites.m1.drainingWorkers, 1);
  assert.equal(summary.sites.m1.reportedWorkerCapacity, 24);
  assert.equal(summary.sites.m1.workersMissingCapacity, 1);
  assert.equal(summary.sites.m1.allocations, 1);
  assert.equal(summary.sites.m1.workersMissingAllocation, 1);
  assert.equal(summary.sites.m1.sessions, 2);
  assert.equal(summary.sites.m1.claimedSessions, 2);
  assert.equal(summary.sites.m1.target, 48);
  assert.equal(summary.sites.m2.claimedSessions, 1);
  assert.equal(summary.sites.m2.reservedSessions, 1);
  assert.equal(summary.sites.m2.activeAgents, 1);
  assert.equal(summary.sites.laptop.sessions, 1);
  assert.equal(summary.sites.laptop.activeAgents, 0);
  assert.equal(summary.sites.other.sessions, 1);
  assert.equal(summary.sites.other.activeAgents, 1);
  assert.equal(summary.sites.other.target, null);
  assert.equal(summary.configuredFleets, 1);
  assert.equal(summary.configuredPools, 4);
});

test("stale source disables active counts without hiding last-reported registrations", () => {
  const summary = summarizeCapacity({
    fleetConfig: configured,
    resources: {
      workers: [{ id: "m1-01", host: "m1", poolId: "m1-agents", capacity: 24 }],
    },
    items: [session("one")],
    now,
    ownershipLive: false,
  });
  assert.equal(summary.live, false);
  assert.equal(summary.activeAgents, 0);
  assert.equal(summary.sites.m1.activeAgents, 0);
  assert.equal(summary.sites.m1.claimedSessions, 1);
  assert.equal(summary.sites.m1.workers, 1);
});

test("duplicate active agent identities across sites are excluded from site totals", () => {
  const items = [
    session("one", { agentId: "duplicate", host: "m1" }),
    session("two", { agentId: "duplicate", host: "m2" }),
    session("three", { agentId: "unique", host: "m1" }),
  ];
  const summary = summarizeCapacity({
    fleetConfig: undefined,
    resources: {},
    items,
    now,
    ownershipLive: true,
  });
  assert.equal(summary.activeAgents, 2);
  assert.equal(summary.ambiguousAgents, 1);
  assert.equal(summary.sites.m1.activeAgents, 1);
  assert.equal(summary.sites.m2.activeAgents, 0);
  assert.equal(summary.status, "not_configured");
  assert.equal(summary.targets, null);
});

test("FleetView exposes only validated configuration and capacity metadata", () => {
  const view = new FleetView({ fleetConfig: configured });
  view.setResources("pools", [
    {
      id: "m1-agents",
      capacity: 48,
      host: "m1",
      backend: "slurm",
      purpose: "agents",
    },
  ]);
  view.setResources("workers", [
    {
      id: "m1-agents-01",
      host: "m1",
      poolId: "m1-agents",
      allocationId: "slurm-1",
      capacity: 24,
      backend: "slurm",
      purpose: "agents",
      status: "draining",
      sessionSocket: "private-should-not-project",
    },
  ]);
  const snapshot = view.snapshot();
  assert.equal(snapshot.fleetConfig.status, "configured");
  assert.equal(snapshot.fleetConfig.fleets[0].expectedCapacity, 108);
  assert.equal(snapshot.resources.pools[0].backend, "slurm");
  assert.equal(snapshot.resources.pools[0].capacity, 48);
  assert.equal(snapshot.resources.workers[0].capacity, 24);
  assert.equal(snapshot.resources.workers[0].backend, "slurm");
  assert.equal(snapshot.resources.workers[0].purpose, "agents");
  assert.equal(
    JSON.stringify(snapshot).includes("private-should-not-project"),
    false,
  );
  assert.throws(
    () => view.setFleetConfiguration({ status: "configured", fleets: [] }),
    /Invalid fleet configuration/,
  );
  view.setFleetConfiguration(undefined);
  assert.equal(view.snapshot().fleetConfig.status, "configured");
});

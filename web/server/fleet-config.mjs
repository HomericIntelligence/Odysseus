import { open, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const MAX_MANIFESTS = 64;
const MAX_MANIFEST_BYTES = 128 * 1024;
const identifier = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const nodeName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const id = (value) =>
  typeof value === "string" && identifier.test(value) ? value : undefined;
const nodes = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64)
    return undefined;
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || !nodeName.test(item)) return undefined;
    if (result.includes(item)) return undefined;
    result.push(item);
  }
  return result;
};
const display = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 160 &&
  !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : undefined;
const object = (value) =>
  value && typeof value === "object" && !Array.isArray(value);
const integer = (value, minimum, maximum = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= minimum && value <= maximum
    ? value
    : undefined;
const text = (value, maximum = 128) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= maximum &&
  !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : undefined;
const time = (value) =>
  typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)
    ? value
    : undefined;
const failed = (reason) => ({
  status: "unavailable",
  reason,
  fleets: [],
  pools: [],
});

function poolBudget(value) {
  if (!object(value)) return undefined;
  const cpus = integer(value.cpus, 0);
  const memoryGiB = integer(value.memoryGiB, 0);
  if (cpus === undefined || memoryGiB === undefined) return undefined;
  return { cpus, memoryGiB };
}

function parsePool(document) {
  if (
    document.apiVersion !== "myrmidons/v1" ||
    document.kind !== "ExecutionPool" ||
    !object(document.metadata) ||
    !id(document.metadata.name) ||
    !object(document.spec)
  )
    return undefined;
  const spec = document.spec;
  const host = id(spec.host);
  if (!host) return undefined;
  if (!["native", "container", "slurm"].includes(spec.backend))
    return undefined;
  if (!["agents", "builds"].includes(spec.purpose)) return undefined;
  if (
    spec.platform !== undefined &&
    !["darwin/arm64", "linux/arm64", "linux/amd64"].includes(spec.platform)
  )
    return undefined;
  const workers = integer(spec.workers, 1, 108);
  const conversationsPerWorker = integer(spec.conversationsPerWorker, 0, 108);
  if (workers === undefined || conversationsPerWorker === undefined)
    return undefined;
  if (spec.purpose === "agents" && conversationsPerWorker < 1) return undefined;
  if (spec.purpose === "builds" && conversationsPerWorker !== 0)
    return undefined;
  if (!object(spec.allocation)) return undefined;
  const allocation = {
    cpus: integer(spec.allocation.cpus, 1),
    memoryGiB: integer(spec.allocation.memoryGiB, 1),
    gpus: integer(spec.allocation.gpus, 0),
  };
  if (Object.values(allocation).some((value) => value === undefined))
    return undefined;
  const overhead = poolBudget(spec.overhead);
  const workload = poolBudget(spec.workload);
  if (
    !overhead ||
    !workload ||
    overhead.cpus + workload.cpus > allocation.cpus ||
    overhead.memoryGiB + workload.memoryGiB > allocation.memoryGiB
  )
    return undefined;
  if (
    spec.backend === "slurm" &&
    spec.purpose === "agents" &&
    (workload.cpus < conversationsPerWorker ||
      workload.memoryGiB < 2 * conversationsPerWorker)
  )
    return undefined;
  if (
    !Array.isArray(spec.workerProfiles) ||
    spec.workerProfiles.length !== workers
  )
    return undefined;
  const workerIds = [];
  for (const profile of spec.workerProfiles) {
    if (
      !object(profile) ||
      !id(profile.workerId) ||
      !id(profile.privateHomeRef) ||
      !id(profile.permissionProfileRef)
    )
      return undefined;
    if (
      spec.purpose === "agents"
        ? !id(profile.authProfileRef)
        : profile.authProfileRef !== undefined
    )
      return undefined;
    workerIds.push(profile.workerId);
  }
  if (new Set(workerIds).size !== workerIds.length) return undefined;
  let timezoneValid = false;
  if (text(spec.schedule?.timezone, 64)) {
    try {
      new Intl.DateTimeFormat(undefined, {
        timeZone: spec.schedule.timezone,
      });
      timezoneValid = true;
    } catch {
      timezoneValid = false;
    }
  }
  if (
    !object(spec.admission) ||
    typeof spec.admission.enabled !== "boolean" ||
    !object(spec.schedule) ||
    typeof spec.schedule.enabled !== "boolean" ||
    !timezoneValid ||
    !Array.isArray(spec.schedule.weekdays) ||
    !spec.schedule.weekdays.length ||
    spec.schedule.weekdays.some(
      (day, index) =>
        integer(day, 1, 7) === undefined ||
        spec.schedule.weekdays.indexOf(day) !== index,
    ) ||
    !time(spec.schedule.submit) ||
    !time(spec.schedule.drain) ||
    !time(spec.schedule.terminate) ||
    !(spec.schedule.submit < spec.schedule.drain) ||
    !(spec.schedule.drain < spec.schedule.terminate)
  )
    return undefined;
  if (spec.schedule.enabled && !spec.admission.enabled) return undefined;
  let imageState = "unresolved";
  if (spec.container !== undefined) {
    if (spec.backend === "native" || !object(spec.container)) return undefined;
    const image = spec.container.image;
    if (image === null) imageState = "unresolved";
    else if (
      typeof image === "string" &&
      /^[^\s@]+@sha256:[0-9a-f]{64}$/.test(image)
    )
      imageState = "pinned";
    else return undefined;
  } else if (spec.backend === "native") imageState = "not_required";
  else return undefined;
  if (
    spec.admission.enabled &&
    spec.backend !== "native" &&
    imageState !== "pinned"
  )
    return undefined;
  let runtime;
  if (spec.runtime !== undefined) {
    if (
      spec.purpose !== "agents" ||
      !object(spec.runtime) ||
      spec.runtime.program !== "codex" ||
      spec.runtime.version !== "0.179.0" ||
      spec.runtime.nestedAgents !== false ||
      spec.runtime.authentication !== "independent-native-login"
    )
      return undefined;
    runtime = { program: "codex", version: "0.179.0" };
  } else if (spec.purpose === "agents") return undefined;
  let slurm;
  if (spec.backend === "slurm") {
    if (
      !object(spec.slurm) ||
      !id(spec.slurm.partition) ||
      spec.slurm.transport !== "ssh-attach" ||
      (spec.slurm.containerPlugin !== undefined &&
        spec.slurm.containerPlugin !== "pyxis")
    )
      return undefined;
    const nodeList =
      spec.slurm.nodeList === undefined
        ? undefined
        : nodes(spec.slurm.nodeList);
    if (spec.slurm.nodeList !== undefined && !nodeList) return undefined;
    slurm = {
      partition: spec.slurm.partition,
      transport: "ssh-attach",
      ...(spec.slurm.containerPlugin
        ? { containerPlugin: spec.slurm.containerPlugin }
        : {}),
      ...(nodeList ? { nodeList } : {}),
    };
  } else if (spec.slurm !== undefined) return undefined;
  const exclusiveGroup = id(spec.exclusiveGroup);
  if (spec.exclusiveGroup !== undefined && !exclusiveGroup) return undefined;
  const displayName = display(document.metadata.displayName);
  return {
    name: document.metadata.name,
    ...(displayName ? { displayName } : {}),
    host,
    backend: spec.backend,
    purpose: spec.purpose,
    ...(spec.platform ? { platform: spec.platform } : {}),
    ...(exclusiveGroup ? { exclusiveGroup } : {}),
    workers,
    conversationsPerWorker,
    agentCapacity:
      spec.purpose === "agents" ? workers * conversationsPerWorker : 0,
    allocation,
    overhead,
    workload,
    admissionEnabled: spec.admission.enabled,
    scheduleEnabled: spec.schedule.enabled,
    imageState,
    workerIds,
    ...(runtime ? { runtime } : {}),
    ...(slurm ? { slurm } : {}),
  };
}

function parseFleet(document, pools) {
  if (
    document.apiVersion !== "myrmidons/v1" ||
    document.kind !== "Fleet" ||
    !object(document.metadata) ||
    !id(document.metadata.name) ||
    !object(document.spec)
  )
    return undefined;
  if (document.spec.executionPools === undefined) return null;
  if (
    !Array.isArray(document.spec.executionPools) ||
    !document.spec.executionPools.length ||
    new Set(document.spec.executionPools).size !==
      document.spec.executionPools.length
  )
    return undefined;
  const selected = document.spec.executionPools;
  if (selected.some((name) => !id(name) || !pools.has(name))) return undefined;
  const byHost = {};
  const groups = new Map();
  let capacity = 0;
  for (const name of selected) {
    const pool = pools.get(name);
    if (pool.exclusiveGroup) {
      if (groups.has(pool.exclusiveGroup)) return undefined;
      groups.set(pool.exclusiveGroup, name);
    }
    if (pool.purpose === "agents") {
      byHost[pool.host] = (byHost[pool.host] ?? 0) + pool.agentCapacity;
      capacity += pool.agentCapacity;
    }
  }
  const expectedCapacity =
    document.spec.expectedCapacity === undefined
      ? undefined
      : integer(document.spec.expectedCapacity, 0, 10000);
  if (
    document.spec.expectedCapacity !== undefined &&
    expectedCapacity === undefined
  )
    return undefined;
  if (expectedCapacity !== undefined && expectedCapacity !== capacity)
    return undefined;
  let expectedCapacityByHost;
  if (document.spec.expectedCapacityByHost !== undefined) {
    if (!object(document.spec.expectedCapacityByHost)) return undefined;
    expectedCapacityByHost = {};
    for (const [host, value] of Object.entries(
      document.spec.expectedCapacityByHost,
    )) {
      if (!id(host)) return undefined;
      const count = integer(value, 0, 10000);
      if (count === undefined) return undefined;
      expectedCapacityByHost[host] = count;
    }
    const keys = new Set([
      ...Object.keys(byHost),
      ...Object.keys(expectedCapacityByHost),
    ]);
    for (const host of keys)
      if ((byHost[host] ?? 0) !== (expectedCapacityByHost[host] ?? 0))
        return undefined;
  }
  const displayName = display(document.metadata.displayName);
  return {
    name: document.metadata.name,
    ...(displayName ? { displayName } : {}),
    executionPools: [...selected],
    capacity,
    ...(expectedCapacity === undefined ? {} : { expectedCapacity }),
    ...(expectedCapacityByHost === undefined ? {} : { expectedCapacityByHost }),
  };
}

async function readManifest(path) {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("manifest must be a regular file");
    if (info.size > MAX_MANIFEST_BYTES)
      throw new Error("manifest exceeds size limit");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function manifestFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith(".") &&
        /\.ya?ml$/.test(entry.name),
    )
    .map((entry) => join(directory, entry.name))
    .sort();
}

export async function loadFleetConfiguration(directory) {
  if (directory === undefined || directory === "") {
    return { status: "not_configured", fleets: [], pools: [] };
  }
  if (typeof directory !== "string") return failed("invalid_configuration");
  const root = resolve(directory);
  try {
    const info = await stat(root);
    if (!info.isDirectory()) return failed("manifests_unavailable");
    const [fleetFiles, poolFiles] = await Promise.all([
      manifestFiles(join(root, "fleets")),
      manifestFiles(join(root, "pools")),
    ]);
    if (fleetFiles.length + poolFiles.length > MAX_MANIFESTS)
      return failed("too_many_manifests");
    const documents = [];
    for (const [kind, files] of [
      ["Fleet", fleetFiles],
      ["ExecutionPool", poolFiles],
    ]) {
      for (const file of files) {
        let content;
        try {
          content = await readManifest(file);
        } catch (error) {
          return failed(
            error?.message === "manifest exceeds size limit"
              ? "manifest_too_large"
              : "manifest_unavailable",
          );
        }
        let document;
        try {
          document = parse(content, { uniqueKeys: true, maxAliasCount: 0 });
        } catch {
          return failed("invalid_manifest");
        }
        if (!object(document) || document.kind !== kind)
          return failed("unsupported_manifest");
        documents.push([kind, document]);
      }
    }
    const pools = new Map();
    for (const [kind, document] of documents) {
      if (kind !== "ExecutionPool") continue;
      const pool = parsePool(document);
      if (!pool || pools.has(pool.name)) return failed("invalid_manifest");
      pools.set(pool.name, pool);
    }
    const fleets = [];
    for (const [kind, document] of documents) {
      if (kind !== "Fleet") continue;
      const fleet = parseFleet(document, pools);
      if (fleet === null) continue;
      if (!fleet || fleets.some((item) => item.name === fleet.name))
        return failed("invalid_manifest");
      fleets.push(fleet);
    }
    return {
      status: "configured",
      fleets: fleets.sort((a, b) => a.name.localeCompare(b.name)),
      pools: [...pools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  } catch {
    return failed("manifests_unavailable");
  }
}

export const FLEET_CONFIG_LIMITS = {
  maxManifests: MAX_MANIFESTS,
  maxManifestBytes: MAX_MANIFEST_BYTES,
};

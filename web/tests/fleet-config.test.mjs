import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLEET_CONFIG_LIMITS,
  loadFleetConfiguration,
} from "../server/fleet-config.mjs";

function poolYaml(
  name,
  {
    host = "m1",
    backend = "slurm",
    purpose = "agents",
    workers = 2,
    conversations = 24,
    exclusiveGroup,
    image = null,
    admission = false,
    scheduleEnabled = false,
    nodeList,
  } = {},
) {
  const profiles = Array.from(
    { length: workers },
    (_, index) => `    - workerId: ${name}-${String(index + 1).padStart(2, "0")}
      privateHomeRef: private-home-ref
      permissionProfileRef: permission-ref${
        purpose === "agents" ? `\n      authProfileRef: auth-ref` : ""
      }`,
  ).join("\n");
  return `apiVersion: myrmidons/v1
kind: ExecutionPool
metadata:
  name: ${name}
  displayName: "${name} pool"
spec:
  host: ${host}
  backend: ${backend}
  purpose: ${purpose}
  platform: linux/amd64
  ${exclusiveGroup ? `exclusiveGroup: ${exclusiveGroup}` : ""}
  workers: ${workers}
  conversationsPerWorker: ${conversations}
  allocation: {cpus: 26, memoryGiB: 58, gpus: 0}
  overhead: {cpus: 2, memoryGiB: 10}
  workload: {cpus: 24, memoryGiB: 48}
  workerProfiles:
${profiles}
${
  purpose === "agents"
    ? `  runtime:
    program: codex
    version: "0.179.0"
    nestedAgents: false
    authentication: independent-native-login
`
    : ""
}${
    backend === "native"
      ? ""
      : `  container:
    image: ${image === null ? "null" : image}
`
  }${
    backend === "slurm"
      ? `  slurm:
    partition: main
    transport: ssh-attach
    containerPlugin: pyxis
${
  nodeList
    ? `    nodeList: [${nodeList.join(", ")}]
`
    : ""
}`
      : ""
  }  admission: {enabled: ${admission}}
  schedule:
    enabled: ${scheduleEnabled}
    timezone: America/Los_Angeles
    weekdays: [1, 2, 3, 4, 5]
    submit: "08:00"
    drain: "17:00"
    terminate: "18:00"
`;
}

function fleetYaml(
  name,
  pools,
  { laptop = 12, m1 = 48, m2 = 48, capacity = 108 } = {},
) {
  return `apiVersion: myrmidons/v1
kind: Fleet
metadata:
  name: ${name}
  displayName: "${name} display"
spec:
  executionPools:
${pools.map((pool) => `    - ${pool}`).join("\n")}
  expectedCapacity: ${capacity}
  expectedCapacityByHost:
    laptop: ${laptop}
    m1: ${m1}
    m2: ${m2}
`;
}

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "odysseus-fleet-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "fleets"), { recursive: true });
  await mkdir(join(root, "pools"), { recursive: true });
  for (const [path, content] of Object.entries(files))
    await writeFile(join(root, path), content);
  return root;
}

async function validFixture(t) {
  return fixture(t, {
    "pools/laptop-container.yaml": poolYaml("laptop-container", {
      host: "laptop",
      backend: "container",
      workers: 1,
      conversations: 12,
      exclusiveGroup: "laptop-comparison",
    }),
    "pools/m1-agents.yaml": poolYaml("m1-agents"),
    "pools/m2-agents.yaml": poolYaml("m2-agents", {
      host: "m2",
      nodeList: ["fs-mbz-cpu-001", "fs-mbz-cpu-003"],
    }),
    "pools/m1-builds.yaml": poolYaml("m1-builds", {
      purpose: "builds",
      workers: 1,
      conversations: 0,
    }),
    "fleets/homeric-fleet-container.yaml": fleetYaml(
      "homeric-fleet-container",
      ["laptop-container", "m1-agents", "m2-agents", "m1-builds"],
    ),
    "fleets/legacy-agent-fleet.yaml": `apiVersion: myrmidons/v1
kind: Fleet
metadata:
  name: legacy-agent-fleet
spec:
  agents:
    - ref: hermes/example
`,
  });
}

test("missing operator configuration is explicit rather than empty configured data", async () => {
  assert.deepEqual(await loadFleetConfiguration(undefined), {
    status: "not_configured",
    fleets: [],
    pools: [],
  });
  assert.deepEqual(await loadFleetConfiguration(""), {
    status: "not_configured",
    fleets: [],
    pools: [],
  });
});

test("configured ExecutionPools and execution Fleets project desired capacity without private references", async (t) => {
  const root = await validFixture(t);
  const config = await loadFleetConfiguration(root);
  assert.equal(config.status, "configured");
  assert.deepEqual(
    config.fleets.map((fleet) => fleet.name),
    ["homeric-fleet-container"],
  );
  assert.deepEqual(config.fleets[0].executionPools, [
    "laptop-container",
    "m1-agents",
    "m2-agents",
    "m1-builds",
  ]);
  assert.equal(config.fleets[0].capacity, 108);
  assert.deepEqual(config.fleets[0].expectedCapacityByHost, {
    laptop: 12,
    m1: 48,
    m2: 48,
  });
  assert.deepEqual(
    config.pools.map((pool) => pool.name),
    ["laptop-container", "m1-agents", "m1-builds", "m2-agents"],
  );
  const laptop = config.pools.find((pool) => pool.name === "laptop-container");
  assert.equal(laptop.host, "laptop");
  assert.equal(laptop.agentCapacity, 12);
  assert.equal(laptop.exclusiveGroup, "laptop-comparison");
  assert.equal(laptop.imageState, "unresolved");
  assert.deepEqual(laptop.workerIds, ["laptop-container-01"]);
  const m1 = config.pools.find((pool) => pool.name === "m1-agents");
  assert.deepEqual(m1.slurm, {
    partition: "main",
    transport: "ssh-attach",
    containerPlugin: "pyxis",
  });
  const m2 = config.pools.find((pool) => pool.name === "m2-agents");
  assert.deepEqual(m2.slurm, {
    partition: "main",
    transport: "ssh-attach",
    containerPlugin: "pyxis",
    nodeList: ["fs-mbz-cpu-001", "fs-mbz-cpu-003"],
  });
  const builds = config.pools.find((pool) => pool.name === "m1-builds");
  assert.equal(builds.agentCapacity, 0);
  assert.equal(builds.purpose, "builds");
  const serialized = JSON.stringify(config);
  for (const secret of [
    "private-home-ref",
    "permission-ref",
    "auth-ref",
    "hermes/example",
    root,
  ])
    assert.equal(serialized.includes(secret), false, secret);
});

test("slurm agent pools require one CPU and two GiB per conversation", async (t) => {
  for (const [from, to] of [
    ["workload: {cpus: 24,", "workload: {cpus: 23,"],
    [
      "workload: {cpus: 24, memoryGiB: 48}",
      "workload: {cpus: 24, memoryGiB: 47}",
    ],
  ]) {
    const root = await fixture(t, {
      "pools/m1-agents.yaml": poolYaml("m1-agents").replace(from, to),
    });
    const config = await loadFleetConfiguration(root);
    assert.equal(config.status, "unavailable");
    assert.equal(config.reason, "invalid_manifest");
  }
});

test("slurm nodeList rejects empty, duplicate, oversized and invalid entries", async (t) => {
  const cases = [
    ["bad node"],
    ["fs-mbz-cpu-001", "fs-mbz-cpu-001"],
    Array.from({ length: 65 }, (_, index) => `node-${index}`),
  ];
  for (const nodeList of cases) {
    const root = await fixture(t, {
      "pools/m1-agents.yaml": poolYaml("m1-agents", { nodeList }),
    });
    const config = await loadFleetConfiguration(root);
    assert.equal(config.status, "unavailable");
    assert.equal(config.reason, "invalid_manifest");
  }
  const root = await fixture(t, {
    "pools/m1-agents.yaml": poolYaml("m1-agents", { nodeList: [] }),
  });
  const config = await loadFleetConfiguration(root);
  assert.equal(config.status, "unavailable");
  assert.equal(config.reason, "invalid_manifest");
});

test("invalid, oversized, duplicate or mismatched manifests fail closed without leaking paths", async (t) => {
  const cases = [
    [
      "invalid YAML",
      { "pools/m1-agents.yaml": "apiVersion: [unterminated" },
      "invalid_manifest",
    ],
    [
      "wrong kind for directory",
      { "pools/m1-agents.yaml": "kind: Fleet\n" },
      "unsupported_manifest",
    ],
    [
      "missing directory reference",
      {
        "pools/m1-agents.yaml": poolYaml("m1-agents"),
        "fleets/fleet.yaml": fleetYaml("fleet", ["missing-pool"], {
          laptop: 0,
          m1: 48,
          m2: 0,
          capacity: 48,
        }),
      },
      "invalid_manifest",
    ],
    [
      "capacity mismatch",
      {
        "pools/m1-agents.yaml": poolYaml("m1-agents"),
        "fleets/fleet.yaml": fleetYaml("fleet", ["m1-agents"], {
          laptop: 12,
          m1: 48,
          m2: 48,
          capacity: 108,
        }),
      },
      "invalid_manifest",
    ],
    [
      "duplicate pool name",
      {
        "pools/one.yaml": poolYaml("m1-agents"),
        "pools/two.yaml": poolYaml("m1-agents"),
      },
      "invalid_manifest",
    ],
    [
      "oversized manifest",
      {
        "pools/m1-agents.yaml": "x".repeat(
          FLEET_CONFIG_LIMITS.maxManifestBytes + 1,
        ),
      },
      "manifest_too_large",
    ],
  ];
  for (const [name, files, reason] of cases) {
    const root = await fixture(t, files);
    const config = await loadFleetConfiguration(root);
    assert.equal(config.status, "unavailable", name);
    assert.equal(config.reason, reason, name);
    assert.deepEqual(config.fleets, [], name);
    assert.deepEqual(config.pools, [], name);
    assert.equal(JSON.stringify(config).includes(root), false, name);
  }
});

test("missing manifest directory and symlinked manifest files do not become configured capacity", async (t) => {
  const missing = await loadFleetConfiguration(
    join(tmpdir(), `odysseus-missing-${process.pid}`),
  );
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "manifests_unavailable");

  const root = await fixture(t, {
    "fleets/fleet.yaml": fleetYaml("fleet", ["m1-agents"], {
      laptop: 0,
      m1: 48,
      m2: 0,
      capacity: 48,
    }),
  });
  const outside = join(root, "outside-pool.yaml");
  await writeFile(outside, poolYaml("m1-agents"));
  await symlink(outside, join(root, "pools/m1-agents.yaml"));
  const config = await loadFleetConfiguration(root);
  assert.equal(config.status, "unavailable");
  assert.equal(config.reason, "invalid_manifest");
});

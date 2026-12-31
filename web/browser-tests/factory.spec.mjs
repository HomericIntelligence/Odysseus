import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { FleetView } from "../server/view.mjs";
import { createDashboardServer } from "../server/http.mjs";

let view, server, url, controlCalls, controlResult, controlFail;

const task = (overrides = {}) => ({
  id: "factory-browser",
  repository: "HomericIntelligence/Odysseus",
  issue: 27,
  state: "state:plan-go",
  generation: 4,
  attempt: 2,
  artifact: "sha256:plan-1",
  artifacts: {
    researchDigest: "sha256:research-1",
    planDigest: "sha256:plan-1",
    headSha: "",
  },
  approvals: { research: true, plan: true, implementation: false },
  paused: false,
  pendingAdmission: false,
  claim: { generation: 4, role: "implementation", state: "state:plan-go" },
  pendingQuestion: null,
  verdicts: [
    { kind: "research-go" },
    { kind: "plan-go" },
    { kind: "implementation-no-go", scope: "implementation" },
  ],
  escalations: [],
  outbox: [],
  transitions: [],
  labelProjection: { status: "pending", attempts: 2 },
  updatedAt: new Date().toISOString(),
  ...overrides,
});

test.beforeEach(async () => {
  view = new FleetView();
  view.setSource("agamemnon", "connected");
  view.setSource("factory", "connected");
  controlCalls = [];
  controlResult = {
    code: 200,
    body: { status: "submitted", action: "pause", taskId: "factory-browser" },
  };
  controlFail = false;
  server = createDashboardServer({
    view,
    staticDir: resolve("dist"),
    factoryControls: {
      submit: async (input) => {
        controlCalls.push(input);
        if (controlFail) throw new Error("upstream failed");
        return controlResult;
      },
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test("factory card separates stage, gates, agent activity, and blockers", async ({
  page,
}) => {
  view.setFactoryTasks([task()]);
  view.setResources("sessions", [
    {
      id: "session-browser",
      taskId: "factory-browser",
      agentId: "implementation-agent",
      workerId: "worker-2",
      sessionId: "session-browser",
      host: "hermes",
      claimStatus: "claimed",
      status: "running",
      activity: "tool_running",
      lastActivityAt: new Date().toISOString(),
    },
  ]);
  await page.goto(url);
  await page.getByRole("button", { name: "Factory", exact: true }).click();
  const factory = page.getByLabel("GitHub-triggered software factory");
  await expect(factory).toContainText("HomericIntelligence/Odysseus#27");
  await expect(factory).toContainText("Implementation rework");
  await expect(factory).toContainText("Research: GO");
  await expect(factory).toContainText("Plan: GO");
  await expect(factory).toContainText("Implementation: NO-GO");
  await expect(factory).toContainText("implementation-agent");
  await expect(factory).toContainText("worker-2");
  await expect(factory).toContainText("tool_running");
  await expect(factory).toContainText("Label projection pending");
});

test("factory operator controls submit explicit actions and surface outcomes", async ({
  page,
}) => {
  view.setFactoryTasks([task()]);
  await page.goto(url);
  await page.getByRole("button", { name: "Factory", exact: true }).click();
  const controls = page.getByLabel(
    "Operator controls for HomericIntelligence/Odysseus#27",
  );
  await expect(
    controls.getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  await expect(
    controls.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeVisible();
  await expect(
    controls.getByRole("button", { name: "Retry", exact: true }),
  ).toHaveCount(0);
  await controls.getByLabel("Operator reason (optional)").fill("maintenance");
  await controls.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(controls.getByRole("status")).toContainText(
    "Pause submitted to Agamemnon.",
  );
  expect(controlCalls).toEqual([
    { taskId: "factory-browser", action: "pause", reason: "maintenance" },
  ]);

  controlResult = {
    code: 409,
    body: { error: "task_paused", outcome: "not_submitted" },
  };
  await controls.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(controls.getByRole("status")).toContainText(
    "Pause rejected: task paused.",
  );
  expect(controlCalls).toHaveLength(2);
  expect(controlCalls[1]).toEqual({
    taskId: "factory-browser",
    action: "pause",
  });

  controlFail = true;
  await controls.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(controls.getByRole("status")).toContainText(
    "Cancel outcome unknown. Inspect refreshed state before retrying.",
  );
  expect(controlCalls).toHaveLength(3);
  expect(controlCalls[2]).toEqual({
    taskId: "factory-browser",
    action: "cancel",
  });
});

test("factory operator-paused card offers resume with reason context", async ({
  page,
}) => {
  controlResult = {
    code: 200,
    body: { status: "submitted", action: "resume", taskId: "factory-browser" },
  };
  view.setFactoryTasks([
    task({
      operatorPaused: true,
      operatorPause: { reason: "maintenance" },
      claim: null,
      pendingAdmission: false,
    }),
  ]);
  await page.goto(url);
  await page.getByRole("button", { name: "Factory", exact: true }).click();
  const factory = page.getByLabel("GitHub-triggered software factory");
  await expect(factory).toContainText("Paused by operator: maintenance");
  const controls = page.getByLabel(
    "Operator controls for HomericIntelligence/Odysseus#27",
  );
  await expect(
    controls.getByRole("button", { name: "Pause", exact: true }),
  ).toHaveCount(0);
  await controls.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(controls.getByRole("status")).toContainText(
    "Resume submitted to Agamemnon.",
  );
  expect(controlCalls).toEqual([
    { taskId: "factory-browser", action: "resume" },
  ]);
});

test("factory reports missing configuration without inventing tasks", async ({
  page,
}) => {
  view.setSource("factory", "not_configured");
  await page.goto(url);
  await page.getByRole("button", { name: "Factory", exact: true }).click();
  const factory = page.getByLabel("GitHub-triggered software factory");
  await expect(factory).toContainText(
    "Factory polling is not configured for this Fleet instance.",
  );
  await expect(factory).toContainText("Factory source not configured");
});

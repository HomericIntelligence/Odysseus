import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { createDashboardServer } from "../server/http.mjs";
import { FleetView } from "../server/view.mjs";
import {
  interactiveObservation,
  interactiveSubject,
  observedAt,
} from "../tests/attention-fixture.mjs";

let nowValue = Date.parse(observedAt) + 1000;
const subject = (cluster, tier, harness, token) =>
  `hi.fleet.observations.interactive.v1.${cluster}.${tier}.${harness}.${token}`;

async function dashboard(view) {
  const server = createDashboardServer({
    view,
    staticDir: resolve("dist"),
  });
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  return { server, baseURL: `http://127.0.0.1:${server.address().port}` };
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolveClose) => server.close(resolveClose));
}

test("groups observed sessions and filters needs-me without managed controls", async ({
  page,
}) => {
  const posts = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });
  const view = new FleetView({ now: () => nowValue });
  view.observe(interactiveObservation(), interactiveSubject);
  view.observe(
    interactiveObservation({
      eventId: "working-1",
      sessionId: "session-working",
      interactive: {
        sessionToken: "session-token-working",
        sequence: 1,
        activity: "model_working",
        sourceState: "stop",
        summary: undefined,
        summaryKind: "none",
      },
    }),
    subject("cluster-a", "admin", "claude-code", "session-token-working"),
  );
  view.observe(
    interactiveObservation({
      eventId: "error-1",
      sessionId: "session-error",
      interactive: {
        cluster: "cluster-b",
        accountTier: "user",
        harness: "codex",
        sessionToken: "session-token-error",
        activity: "failed",
        sourceState: "stop_failure",
      },
    }),
    subject("cluster-b", "user", "codex", "session-token-error"),
  );
  const { server, baseURL } = await dashboard(view);
  try {
    await page.goto(baseURL);
    await page.getByRole("button", { name: "Attention", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Interactive attention" }),
    ).toBeVisible();
    await expect(page.locator(".attention-cluster")).toHaveCount(2);
    await expect(page.locator(".attention-card")).toHaveCount(3);
    await expect(page.locator(".attention-card")).toContainText([
      "blocked question",
      "working",
      "error",
    ]);
    await expect(page.getByText("Unmanaged observed sessions.")).toBeVisible();

    await page.getByRole("button", { name: "Needs me only" }).click();
    await expect(page.locator(".attention-card")).toHaveCount(1);
    await expect(
      page.getByRole("heading", { name: "session-123" }),
    ).toBeVisible();
    await expect(page.locator(".attention-cluster")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: /Attach|Send|Interrupt|Cancel/ }),
    ).toHaveCount(0);
    expect(posts).toEqual([]);
    expect(await page.context().cookies()).toEqual([]);
  } finally {
    await close(server);
  }
});

test("disconnects mark last-reported state stale and reconnects do not notify", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__attentionNotifications = [];
    class FakeNotification {
      static permission = "granted";
      constructor(title, options) {
        window.__attentionNotifications.push({ title, ...options });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: FakeNotification,
    });
  });
  nowValue = Date.now();
  const view = new FleetView();
  view.observe(
    interactiveObservation({
      observedAt: new Date(nowValue).toISOString(),
      interactive: {
        activity: "model_working",
        sourceState: "post_tool_use",
        since: new Date(nowValue).toISOString(),
        summary: undefined,
        summaryKind: "none",
      },
    }),
    interactiveSubject,
  );
  const { server, baseURL } = await dashboard(view);
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(baseURL);
    await page.getByRole("button", { name: "Attention", exact: true }).click();
    await expect(page.getByText("working", { exact: true })).toBeVisible();
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    server.closeAllConnections();
    await expect(page.getByText(/Live updates are disconnected/)).toBeVisible();
    await expect(
      page.getByText("Last reported · working", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("stale heartbeat", { exact: true }),
    ).toBeVisible();

    nowValue += 1000;
    view.observe(
      interactiveObservation({
        eventId: "event-2",
        observedAt: new Date(nowValue).toISOString(),
        interactive: {
          sequence: 2,
          activity: "waiting_input",
          sourceState: "stop",
          since: new Date(nowValue).toISOString(),
          summary: "Input requested",
        },
      }),
      interactiveSubject,
    );
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await expect(
      page.getByText("waiting input", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/Live updates are disconnected/)).toHaveCount(
      0,
    );
    expect(
      await page.evaluate(() => window.__attentionNotifications.length),
    ).toBe(0);
  } finally {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await close(server);
  }
});

test("enables notifications explicitly and notifies only a real fresh transition", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__attentionNotifications = [];
    window.__attentionPermissionRequests = 0;
    class FakeNotification {
      static permission = "default";
      static async requestPermission() {
        window.__attentionPermissionRequests += 1;
        FakeNotification.permission = "granted";
        return "granted";
      }
      constructor(title, options) {
        window.__attentionNotifications.push({ title, ...options });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: FakeNotification,
    });
  });
  nowValue = Date.now();
  const view = new FleetView();
  view.observe(
    interactiveObservation({
      observedAt: new Date(nowValue).toISOString(),
      interactive: {
        activity: "model_working",
        sourceState: "post_tool_use",
        since: new Date(nowValue).toISOString(),
        summary: undefined,
        summaryKind: "none",
      },
    }),
    interactiveSubject,
  );
  const { server, baseURL } = await dashboard(view);
  try {
    await page.goto(baseURL);
    await page.getByRole("button", { name: "Attention", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "session-123" }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => window.__attentionNotifications.length),
    ).toBe(0);

    await page.getByRole("button", { name: "Enable notifications" }).click();
    await expect(page.getByText("Notifications enabled")).toBeVisible();
    expect(
      await page.evaluate(() => window.__attentionPermissionRequests),
    ).toBe(1);

    nowValue += 1000;
    view.observe(
      interactiveObservation({
        eventId: "event-2",
        observedAt: new Date(nowValue).toISOString(),
        interactive: {
          sequence: 2,
          activity: "waiting_approval",
          sourceState: "permission_prompt",
          since: new Date(nowValue).toISOString(),
        },
      }),
      interactiveSubject,
    );
    await expect
      .poll(() => page.evaluate(() => window.__attentionNotifications.length))
      .toBe(1);
    const [notification] = await page.evaluate(
      () => window.__attentionNotifications,
    );
    expect(notification.title).toBe("Agent needs attention");
    expect(notification.body).toBe(
      "claude-code session-123: Permission requested",
    );

    view.observe(
      interactiveObservation({
        eventId: "event-3",
        observedAt: new Date(nowValue + 1000).toISOString(),
        interactive: {
          sequence: 3,
          activity: "model_working",
          sourceState: "post_tool_use",
          since: new Date(nowValue + 1000).toISOString(),
          summary: undefined,
          summaryKind: "none",
        },
      }),
      interactiveSubject,
    );
    await expect(page.getByText("working", { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => window.__attentionNotifications.length),
    ).toBe(1);

    view.observe(
      interactiveObservation({
        eventId: "event-5",
        observedAt: new Date(nowValue + 2000).toISOString(),
        interactive: {
          sequence: 5,
          activity: "waiting_input",
          sourceState: "stop",
          since: new Date(nowValue + 2000).toISOString(),
          summary: "Input requested",
        },
      }),
      interactiveSubject,
    );
    await expect(
      page.getByText("waiting input", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("gap continuity")).toBeVisible();
    expect(
      await page.evaluate(() => window.__attentionNotifications.length),
    ).toBe(1);
  } finally {
    await close(server);
  }
});

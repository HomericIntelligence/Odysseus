import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Readable } from "node:stream";
import { FleetView, RESOURCE_KINDS } from "../server/view.mjs";
import {
  attachObservationInput,
  connectObservations,
  pollFleet,
} from "../server/collector.mjs";
import {
  interactiveObservation,
  interactiveSubject,
} from "./attention-fixture.mjs";

const fixtureCredential = randomBytes(24).toString("base64url");

test("collector authenticates only to the configured service and projects real resource responses", async () => {
  const calls = [];
  const view = new FleetView();
  const result = await pollFleet({
    view,
    url: "http://127.0.0.1:8080",
    apiKey: fixtureCredential,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const kind = new URL(url).pathname.split("/").at(-1);
      return new Response(
        JSON.stringify({
          items: kind === "sessions" ? [{ id: "s1", agentId: "agent-1" }] : [],
          total: kind === "sessions" ? 1 : 0,
        }),
      );
    },
  });
  assert.equal(result, true);
  assert.equal(calls.length, RESOURCE_KINDS.length);
  assert.equal(
    calls.every(
      (call) =>
        call.options.headers.Authorization === `Bearer ${fixtureCredential}`,
    ),
    true,
  );
  assert.equal(view.snapshot().items[0].agentId, "agent-1");
  assert.equal(
    JSON.stringify(view.snapshot()).includes(fixtureCredential),
    false,
  );
});

test("partial failures keep the prior coherent snapshot and report unavailable without forwarding error bodies", async () => {
  const view = new FleetView();
  view.setResources("sessions", [{ id: "existing" }]);
  const result = await pollFleet({
    view,
    url: "http://127.0.0.1:8080",
    apiKey: "test-key",
    fetchImpl: async () =>
      new Response("sensitive-upstream-error", { status: 503 }),
  });
  assert.equal(result, false);
  assert.equal(view.snapshot().items[0].id, "existing");
  assert.equal(view.snapshot().sources.agamemnon.status, "unavailable");
  assert.equal(
    JSON.stringify(view.snapshot()).includes("sensitive-upstream-error"),
    false,
  );
});

test("collector refuses plaintext remote credentials and redirect following", async () => {
  let calls = 0;
  const view = new FleetView();
  const fetchImpl = async (_url, options) => {
    calls++;
    assert.equal(options.redirect, "error");
    return new Response('{"items":[],"total":0}');
  };
  assert.equal(
    await pollFleet({
      view,
      url: "http://remote.example:8080",
      apiKey: "test-key",
      fetchImpl,
    }),
    false,
  );
  assert.equal(calls, 0);
  assert.equal(
    await pollFleet({
      view,
      url: "https://service.example",
      apiKey: "test-key",
      fetchImpl,
    }),
    true,
  );
});

for (const [name, content] of [
  ["invalid JSON", "{not-json}\n"],
  ["oversized frame", `${"x".repeat(65537)}\n`],
  ["truncated frame", '{"type":"observation"'],
]) {
  test(`coverage loss from ${name} remains visible after attachment EOF`, async () => {
    const view = new FleetView();
    const input = Readable.from([content]);
    attachObservationInput(view, input);
    await once(input, "end");
    assert.equal(view.snapshot().coverageLosses, 1);
    assert.equal(view.snapshot().observations.length, 0);
  });
}

for (const [name, malformed] of [
  ["null row", [{ id: "valid" }, null]],
  ["missing ID", [{ id: "valid" }, {}]],
  ["invalid ID", [{ id: "valid" }, { id: "contains spaces" }]],
  ["duplicate ID", [{ id: "same" }, { id: "same" }]],
]) {
  test(`collector rejects ${name} before replacing any resource collection`, async () => {
    const view = new FleetView();
    for (const kind of RESOURCE_KINDS)
      view.setResources(kind, [{ id: `old-${kind}` }]);
    const previous = view.snapshot().resources;
    const result = await pollFleet({
      view,
      url: "http://127.0.0.1:8080",
      apiKey: fixtureCredential,
      fetchImpl: async (url) => {
        const kind = new URL(url).pathname.split("/").at(-1);
        const items =
          kind === "build-jobs" ? malformed : [{ id: `new-${kind}` }];
        return new Response(JSON.stringify({ items, total: items.length }));
      },
    });
    assert.equal(result, false);
    assert.deepEqual(view.snapshot().resources, previous);
    assert.equal(view.snapshot().sources.agamemnon.status, "unavailable");
  });
}

test("NATS observation collection supplies the authenticated message subject", async () => {
  const view = new FleetView();
  let callback;
  let subscribedSubject;
  const connection = await connectObservations({
    view,
    url: "tls://nats.example:4222",
    connectImpl: async () => ({
      subscribe(subject, options) {
        subscribedSubject = subject;
        callback = options.callback;
      },
      async *status() {},
      closed: async () => new Promise(() => {}),
    }),
  });

  assert.ok(connection);
  assert.equal(subscribedSubject, "hi.fleet.observations.>");
  callback(null, {
    subject: interactiveSubject,
    data: Buffer.from("{}"),
    json: () => interactiveObservation(),
  });
  assert.equal(view.snapshot().attention.sessions.length, 1);

  callback(null, {
    subject: interactiveSubject.replace("cluster-a", "cluster-b"),
    data: Buffer.from("{}"),
    json: () => interactiveObservation({ eventId: "event-mismatch" }),
  });
  assert.equal(view.snapshot().attention.sessions.length, 1);
  assert.equal(view.snapshot().attention.invalid, 1);
  assert.equal(view.snapshot().coverageLosses, 0);
});

test("collector passes optional mTLS certificate and key to the TLS transport", async () => {
  const view = new FleetView();
  const calls = [];
  const connection = await connectObservations({
    view,
    url: "tls://nats.example:4222",
    caFile: "/private/ca.pem",
    certFile: "/private/client.pem",
    keyFile: "/private/client-key.pem",
    connectImpl: async (options) => {
      calls.push(options);
      return {
        subscribe() {},
        async *status() {},
        closed: async () => new Promise(() => {}),
      };
    },
  });
  assert.ok(connection);
  assert.deepEqual(calls[0].tls, {
    caFile: "/private/ca.pem",
    certFile: "/private/client.pem",
    keyFile: "/private/client-key.pem",
  });
  let connected = false;
  assert.equal(
    await connectObservations({
      view,
      url: "tls://nats.example:4222",
      certFile: "/private/client.pem",
      connectImpl: async () => {
        connected = true;
        throw new Error("must not connect");
      },
    }),
    null,
  );
  assert.equal(connected, false);
  assert.equal(view.snapshot().sources.keystone.status, "unavailable");
});

test("trusted NDJSON subjects and legacy observations share one collector", async () => {
  const view = new FleetView();
  const interactiveFrame = {
    type: "observation",
    subject: interactiveSubject,
    observation: interactiveObservation(),
  };
  const legacyFrame = {
    type: "observation",
    observation: {
      source: "hephaestus",
      target: "odysseus",
      eventId: "legacy-event",
      operation: "publish",
      observedAt: "2026-11-26T14:03:11.000Z",
    },
  };
  const input = Readable.from([
    `${JSON.stringify(interactiveFrame)}\n${JSON.stringify(legacyFrame)}\n`,
  ]);

  attachObservationInput(view, input);
  await once(input, "end");

  assert.equal(view.snapshot().attention.sessions.length, 1);
  assert.equal(view.snapshot().observations.length, 1);
  assert.equal(view.snapshot().observations[0].eventId, "legacy-event");
});

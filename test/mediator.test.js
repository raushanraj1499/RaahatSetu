import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createDemoDrive } from "../demo/fixture.js";
import { createApp } from "../src/app.js";
import { limits } from "../src/contracts.js";
import { registerHousehold, registerRequest } from "../src/mediator.js";

const eastActor = { id: "mediator-east", role: "mediator", driveId: "winter-demo" };
const westActor = { id: "mediator-west", role: "mediator", driveId: "winter-demo" };
const deskActor = { id: "desk-1", role: "desk", driveId: "winter-demo" };

test("valid East-gate request creates one Waiting ticket with exact mediator, sequence, and variants", () => {
  const drive = createDemoDrive();
  drive.tickets = [];

  const payload = {
    pointId: "east",
    lines: [
      { variantId: "blanket", qty: 1 },
      { variantId: "socks", qty: 1 },
      { variantId: "sweater-child-m", qty: 1 },
    ],
  };

  const result = registerRequest(drive, eastActor, payload);
  assert.deepEqual(result, { ticketId: "RQ-001" });
  assert.equal(drive.tickets.length, 1);
  assert.deepEqual(drive.tickets[0], {
    id: "RQ-001",
    sequence: 1,
    mediatorId: "mediator-east",
    pointId: "east",
    status: "Waiting",
    lines: [
      { variantId: "blanket", qty: 1 },
      { variantId: "socks", qty: 1 },
      { variantId: "sweater-child-m", qty: 1 },
    ],
  });

  // Subsequent mutation to caller's payload does not alter the stored ticket.
  payload.lines[0].qty = 99;
  assert.equal(drive.tickets[0].lines[0].qty, 1);
});

test("invalid registerRequest payloads throw and leave the draft unchanged", () => {
  const invalidCases = [
    { name: "unknown meeting point", actor: eastActor, payload: { pointId: "north", lines: [{ variantId: "blanket", qty: 1 }] }, status: 400 },
    { name: "prototype key meeting point", actor: eastActor, payload: { pointId: "toString", lines: [{ variantId: "blanket", qty: 1 }] }, status: 400 },
    { name: "empty lines", actor: eastActor, payload: { pointId: "east", lines: [] }, status: 400 },
    {
      name: "more than 6 lines",
      actor: eastActor,
      payload: {
        pointId: "east",
        lines: [
          { variantId: "blanket", qty: 1 },
          { variantId: "shawl", qty: 1 },
          { variantId: "sweater-child-m", qty: 1 },
          { variantId: "sweater-adult-m", qty: 1 },
          { variantId: "jacket-adult-m", qty: 1 },
          { variantId: "socks", qty: 1 },
          { variantId: "gloves", qty: 1 },
        ],
      },
      status: 400,
    },
    {
      name: "duplicate variant in same ticket",
      actor: eastActor,
      payload: {
        pointId: "east",
        lines: [{ variantId: "blanket", qty: 1 }, { variantId: "blanket", qty: 2 }],
      },
      status: 400,
    },
    { name: "unknown variant", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "muffler", qty: 1 }] }, status: 400 },
    { name: "prototype key variant", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "toString", qty: 1 }] }, status: 400 },
    { name: "zero quantity", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "blanket", qty: 0 }] }, status: 400 },
    { name: "negative quantity", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "blanket", qty: -2 }] }, status: 400 },
    { name: "fractional quantity", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "blanket", qty: 1.5 }] }, status: 400 },
    { name: "string quantity", actor: eastActor, payload: { pointId: "east", lines: [{ variantId: "blanket", qty: "1" }] }, status: 400 },
    { name: "non-mediator actor", actor: deskActor, payload: { pointId: "east", lines: [{ variantId: "blanket", qty: 1 }] }, status: 403 },
  ];

  for (const testCase of invalidCases) {
    const draft = createDemoDrive();
    const before = structuredClone(draft);
    assert.throws(
      () => registerRequest(draft, testCase.actor, testCase.payload),
      (err) => err.status === testCase.status,
      testCase.name,
    );
    assert.deepEqual(draft, before, testCase.name);
  }
});

test("registerRequest enforces the 30-ticket drive cap with 409 and preserves draft", () => {
  const drive = createDemoDrive();
  drive.tickets = Array.from({ length: limits.tickets }, (_, idx) => ({
    id: `RQ-${String(idx + 1).padStart(3, "0")}`,
    sequence: idx + 1,
    mediatorId: "mediator-east",
    pointId: "east",
    status: "Cancelled",
    lines: [{ variantId: "blanket", qty: 1 }],
  }));
  const before = structuredClone(drive);

  assert.throws(
    () => registerRequest(drive, eastActor, { pointId: "east", lines: [{ variantId: "blanket", qty: 1 }] }),
    (err) => err.status === 409 && err.code === "CAPACITY_EXCEEDED",
  );
  assert.deepEqual(drive, before);
});

test("shared router allocates after registration and isolates each mediator on GET /work", async (t) => {
  const drive = createDemoDrive();
  drive.tickets = [];

  const services = {
    async authenticate(pass) {
      if (pass === "east-pass") return eastActor;
      if (pass === "west-pass") return westActor;
      return null;
    },
    async readPublicDrive() {
      return structuredClone(drive);
    },
    async readWork(actor) {
      return {
        role: actor.role,
        catalog: structuredClone(drive.catalog),
        meetingPoints: structuredClone(drive.meetingPoints),
        tickets: structuredClone(drive.tickets.filter((ticket) => ticket.mediatorId === actor.id)),
      };
    },
    async commitAction(command, transition) {
      const draft = structuredClone(drive);
      const result = transition(draft, command);
      Object.assign(drive, draft);
      return { operationId: command.operationId, type: command.type, result };
    },
  };

  const server = createApp(services).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. East mediator submits mixed-item request missing sweater-child-m -> stays Waiting
  const res1 = await fetch(`${base}/actions`, {
    method: "POST",
    headers: {
      authorization: "Bearer east-pass",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      operationId: "east-hh-1",
      type: "registerRequest",
      payload: {
        pointId: "east",
        lines: [
          { variantId: "blanket", qty: 1 },
          { variantId: "socks", qty: 1 },
          { variantId: "sweater-child-m", qty: 1 },
        ],
      },
    }),
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), {
    operationId: "east-hh-1",
    type: "registerRequest",
    result: { ticketId: "RQ-001" },
  });

  // 2. West mediator submits a request covered by current stock -> Reserved immediately
  const res2 = await fetch(`${base}/actions`, {
    method: "POST",
    headers: {
      authorization: "Bearer west-pass",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      operationId: "west-hh-1",
      type: "registerRequest",
      payload: {
        pointId: "west",
        lines: [{ variantId: "sweater-adult-m", qty: 1 }],
      },
    }),
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), {
    operationId: "west-hh-1",
    type: "registerRequest",
    result: { ticketId: "RQ-002" },
  });

  const eastWork = await (await fetch(`${base}/work`, { headers: { authorization: "Bearer east-pass" } })).json();
  assert.deepEqual(eastWork.tickets.map((ticket) => [ticket.id, ticket.status]), [["RQ-001", "Waiting"]]);

  const westWork = await (await fetch(`${base}/work`, { headers: { authorization: "Bearer west-pass" } })).json();
  assert.deepEqual(westWork.tickets.map((ticket) => [ticket.id, ticket.status]), [["RQ-002", "Reserved"]]);

  const needs = await (await fetch(`${base}/needs`)).json();
  assert.equal(needs.waitingCount, 1);
  const childSweater = needs.variants.find((v) => v.id === "sweater-child-m");
  assert.equal(childSweater.additionalKits, 1);

  const page = await fetch(`${base}/mediator`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Register household/);
  assert.match(html, /Your household tickets/);
});

test("registerHousehold registers a family profile, rejects duplicates, and links tickets with handoff codes", () => {
  const drive = createDemoDrive();
  drive.tickets = [];
  drive.households = [];

  const hh = registerHousehold(drive, eastActor, {
    alias: "Family Devi-4",
    area: "East Gate Lane 2",
    membersCount: 4,
    childrenCount: 2,
    notes: "Elderly grandparent + 2 school children",
  });
  assert.deepEqual(hh, { householdId: "HH-001" });
  assert.equal(drive.households.length, 1);

  assert.throws(
    () => registerHousehold(drive, eastActor, { alias: "family devi-4", area: "east gate lane 2", membersCount: 4, childrenCount: 1 }),
    { status: 409, code: "DUPLICATE_HOUSEHOLD" },
  );

  const before = structuredClone(drive);
  assert.throws(
    () => registerRequest(drive, eastActor, { pointId: "east", householdId: "HH-999", lines: [{ variantId: "blanket", qty: 1 }] }),
    { status: 400, code: "INVALID_INPUT" },
  );
  assert.deepEqual(drive, before);

  const req = registerRequest(drive, eastActor, {
    pointId: "east",
    householdId: "HH-001",
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
  });
  assert.equal(req.ticketId, "RQ-001");
  assert.equal(req.householdId, "HH-001");
  assert.match(req.handoffCode, /^[A-Z0-9]{4}$/);
  assert.equal(drive.tickets[0].householdId, "HH-001");
  assert.equal(drive.tickets[0].householdLabel, "Family Devi-4");
  assert.equal(drive.tickets[0].handoffCode, req.handoffCode);
});

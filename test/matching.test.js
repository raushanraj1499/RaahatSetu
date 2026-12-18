import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createDemoDrive } from "../demo/fixture.js";
import { allocateWaiting, buildNeeds, variantKey } from "../src/matching.js";
import { createApp } from "../src/app.js";

function assertStockInvariant(drive) {
  for (const variant of drive.catalog) {
    const id = variant.id;
    const entry = drive.stock[id];
    let held = 0;
    for (const ticket of drive.tickets) {
      if (ticket.status !== "Reserved" && ticket.status !== "Ready") continue;
      for (const line of ticket.lines) {
        if (line.variantId === id) held += line.qty;
      }
    }
    assert.equal(
      entry.received,
      entry.available + held + entry.delivered,
      `stock invariant failed for ${id}: received=${entry.received}, available=${entry.available}, held=${held}, delivered=${entry.delivered}`,
    );
  }
}

function intakeOne(drive, variantId) {
  drive.stock[variantId].received += 1;
  drive.stock[variantId].available += 1;
}

function statusById(drive, id) {
  return drive.tickets.find((ticket) => ticket.id === id)?.status;
}

function effectById(needs, id) {
  return needs.variants.find((variant) => variant.id === id)?.additionalKits;
}

test("demo fixture: one blanket=0, one adult-M sweater=0, one child-M sweater=1", () => {
  const drive = createDemoDrive();
  const needs = buildNeeds(drive);

  assert.deepEqual(needs.dropOff, { label: "Demo NGO desk", address: "Fictional campus hall" });
  assert.equal(needs.waitingCount, 2);
  assert.deepEqual(needs.nearestGap, []);
  assert.equal(effectById(needs, "blanket"), 0);
  assert.equal(effectById(needs, "sweater-adult-m"), 0);
  assert.equal(effectById(needs, "sweater-child-m"), 1);
  assert.equal(effectById(needs, "shawl"), 0);
  assert.equal(effectById(needs, "socks"), 0);
  assert.equal(effectById(needs, "jacket-adult-m"), 0);
  assert.equal(effectById(needs, "gloves"), 0);

  // Public response excludes internal fields and ticket/actor data.
  assert.deepEqual(Object.keys(needs).sort(), ["dropOff", "nearestGap", "variants", "waitingCount"]);
  for (const variant of needs.variants) {
    assert.deepEqual(Object.keys(variant).sort(), ["additionalKits", "id", "name", "size", "unit"]);
  }
});

test("buildNeeds has no side effects across repeated reads", () => {
  const drive = createDemoDrive();
  const before = structuredClone(drive);

  const first = buildNeeds(drive);
  const second = buildNeeds(drive);

  assert.deepEqual(second, first);
  assert.deepEqual(drive, before);
});

test("every donor recommendation matches actual intake on a fresh copy", () => {
  const baseline = createDemoDrive();
  const needs = buildNeeds(baseline);

  for (const variant of needs.variants) {
    const copy = createDemoDrive();
    const beforeReserved = copy.tickets.filter((t) => t.status === "Reserved").length;
    intakeOne(copy, variant.id);
    const newlyReserved = allocateWaiting(copy);
    const afterReserved = copy.tickets.filter((t) => t.status === "Reserved").length;

    assert.equal(afterReserved - beforeReserved, variant.additionalKits, `mismatch for ${variant.id}`);
    assert.equal(newlyReserved.length, variant.additionalKits, `return count mismatch for ${variant.id}`);
    assertStockInvariant(copy);
  }
});

test("demo handoff sequence: receive 1 child-M, reserve A, pack and deliver A, recommend for B", () => {
  const drive = createDemoDrive();
  intakeOne(drive, "sweater-child-m");
  const reserved = allocateWaiting(drive);

  assert.deepEqual(reserved, ["RQ-001"]);
  assert.equal(statusById(drive, "RQ-001"), "Reserved");
  assert.equal(statusById(drive, "RQ-002"), "Waiting");
  assert.deepEqual(
    Object.fromEntries(Object.entries(drive.stock).map(([id, s]) => [id, s.available])),
    {
      blanket: 1,
      shawl: 1,
      "sweater-child-m": 0,
      "sweater-adult-m": 1,
      "jacket-adult-m": 0,
      socks: 0,
      gloves: 0,
    },
  );
  assertStockInvariant(drive);

  // Simulate packing (Reserved -> Ready) and delivery (Ready -> Delivered).
  const ticketA = drive.tickets.find((t) => t.id === "RQ-001");
  ticketA.status = "Ready";
  assertStockInvariant(drive);

  ticketA.status = "Delivered";
  for (const line of ticketA.lines) {
    drive.stock[line.variantId].delivered += line.qty;
  }
  assertStockInvariant(drive);

  // Now B is waiting and one more child-M sweater completes B.
  const needs = buildNeeds(drive);
  assert.equal(needs.waitingCount, 1);
  assert.equal(effectById(needs, "sweater-child-m"), 1);
  assert.equal(effectById(needs, "shawl"), 0);
  assert.deepEqual(needs.nearestGap, []);
});

test("return rehearsal: cancelling Reserved A restores stock and reallocates B once", () => {
  const drive = createDemoDrive();
  intakeOne(drive, "sweater-child-m");
  allocateWaiting(drive);

  // Return A's full kit and re-run allocation.
  const ticketA = drive.tickets.find((t) => t.id === "RQ-001");
  for (const line of ticketA.lines) {
    drive.stock[line.variantId].available += line.qty;
  }
  ticketA.status = "Cancelled";

  const reallocated = allocateWaiting(drive);
  assert.deepEqual(reallocated, ["RQ-002"]);
  assert.equal(statusById(drive, "RQ-001"), "Cancelled");
  assert.equal(statusById(drive, "RQ-002"), "Reserved");
  assert.equal(drive.stock.blanket.available, 2);
  assert.equal(drive.stock.socks.available, 1);
  assert.equal(drive.stock.shawl.available, 0);
  assert.equal(drive.stock["sweater-child-m"].available, 0);
  assert.equal(drive.stock["sweater-adult-m"].available, 1);
  assertStockInvariant(drive);

  // Running allocation again changes nothing.
  const snapshot = structuredClone(drive);
  assert.deepEqual(allocateWaiting(drive), []);
  assert.deepEqual(drive, snapshot);
});

test("allocateWaiting skips unfillable ticket and reserves later ticket by sequence order", () => {
  const drive = createDemoDrive();
  // Reverse array order to ensure sequence order (not array order) governs allocation.
  drive.tickets = [
    {
      id: "RQ-002", sequence: 2, mediatorId: "mediator-west", pointId: "west", status: "Waiting",
      lines: [{ variantId: "shawl", qty: 1 }],
    },
    {
      id: "RQ-001", sequence: 1, mediatorId: "mediator-east", pointId: "east", status: "Waiting",
      lines: [{ variantId: "blanket", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
    },
  ];

  const reserved = allocateWaiting(drive);
  assert.deepEqual(reserved, ["RQ-002"]);
  assert.equal(statusById(drive, "RQ-001"), "Waiting");
  assert.equal(statusById(drive, "RQ-002"), "Reserved");
  // RQ-001's blanket is untouched and still available.
  assert.equal(drive.stock.blanket.available, 2);
  assert.equal(drive.stock.shawl.available, 0);
  assertStockInvariant(drive);
});

test("competing requests for the last item: earliest sequence wins", () => {
  const drive = createDemoDrive();
  drive.tickets = [
    {
      id: "RQ-002", sequence: 2, mediatorId: "mediator-west", pointId: "west", status: "Waiting",
      lines: [{ variantId: "sweater-child-m", qty: 1 }],
    },
    {
      id: "RQ-001", sequence: 1, mediatorId: "mediator-east", pointId: "east", status: "Waiting",
      lines: [{ variantId: "sweater-child-m", qty: 1 }],
    },
  ];
  intakeOne(drive, "sweater-child-m");

  const reserved = allocateWaiting(drive);
  assert.deepEqual(reserved, ["RQ-001"]);
  assert.equal(statusById(drive, "RQ-001"), "Reserved");
  assert.equal(statusById(drive, "RQ-002"), "Waiting");
  assertStockInvariant(drive);
});

test("existing Reserved, Ready, Delivered, and Cancelled tickets are left untouched", () => {
  const drive = createDemoDrive();
  drive.tickets = [
    { id: "RQ-001", sequence: 1, mediatorId: "m1", pointId: "east", status: "Reserved", lines: [{ variantId: "blanket", qty: 1 }] },
    { id: "RQ-002", sequence: 2, mediatorId: "m1", pointId: "east", status: "Ready", lines: [{ variantId: "shawl", qty: 1 }] },
    { id: "RQ-003", sequence: 3, mediatorId: "m2", pointId: "west", status: "Delivered", lines: [{ variantId: "socks", qty: 1 }] },
    { id: "RQ-004", sequence: 4, mediatorId: "m2", pointId: "west", status: "Cancelled", lines: [{ variantId: "gloves", qty: 1 }] },
  ];
  drive.stock.blanket.available = 1;
  drive.stock.shawl.available = 0;
  drive.stock.socks.available = 0;
  drive.stock.socks.delivered = 1;

  const before = structuredClone(drive);
  assert.deepEqual(allocateWaiting(drive), []);
  assert.deepEqual(drive, before);

  const needs = buildNeeds(drive);
  assert.equal(needs.waitingCount, 0);
  assert.deepEqual(needs.nearestGap, []);
  assert.ok(needs.variants.every((v) => v.additionalKits === 0));
});

test("wrong size never matches: extra adult-M sweaters cannot fill child-M demand", () => {
  const drive = createDemoDrive();
  drive.stock["sweater-adult-m"].received = 5;
  drive.stock["sweater-adult-m"].available = 5;

  const needs = buildNeeds(drive);
  assert.equal(effectById(needs, "sweater-adult-m"), 0);
  assert.equal(effectById(needs, "sweater-child-m"), 1);

  assert.deepEqual(allocateWaiting(drive), []);
  assert.equal(statusById(drive, "RQ-001"), "Waiting");
  assert.equal(statusById(drive, "RQ-002"), "Waiting");
  assertStockInvariant(drive);
});

test("nearestGap names both missing items when every single-unit effect is zero", () => {
  const drive = createDemoDrive();
  drive.catalog.push({ id: "muffler", name: "Muffler", size: "standard", unit: "piece" });
  drive.stock.muffler = { received: 0, available: 0, delivered: 0 };
  drive.tickets = [
    {
      id: "RQ-001", sequence: 1, mediatorId: "m1", pointId: "east", status: "Waiting",
      lines: [{ variantId: "muffler", qty: 1 }, { variantId: "gloves", qty: 1 }],
    },
  ];

  const needs = buildNeeds(drive);
  assert.equal(needs.waitingCount, 1);
  assert.ok(needs.variants.every((v) => v.additionalKits === 0));
  assert.deepEqual(needs.nearestGap, [
    { variantId: "muffler", qty: 1 },
    { variantId: "gloves", qty: 1 },
  ]);
});

test("nearestGap reports multi-unit deficit and picks smallest total missing units then earliest sequence", () => {
  const drive = createDemoDrive();
  drive.stock.blanket = { received: 1, available: 1, delivered: 0 };
  drive.tickets = [
    {
      id: "RQ-001", sequence: 1, mediatorId: "m1", pointId: "east", status: "Waiting",
      // Missing 3 total: 2 blankets + 1 jacket
      lines: [{ variantId: "blanket", qty: 3 }, { variantId: "jacket-adult-m", qty: 1 }],
    },
    {
      id: "RQ-002", sequence: 2, mediatorId: "m2", pointId: "west", status: "Waiting",
      // Missing 2 total: 2 gloves
      lines: [{ variantId: "gloves", qty: 2 }],
    },
  ];

  const needs = buildNeeds(drive);
  assert.ok(needs.variants.every((v) => v.additionalKits === 0));
  assert.deepEqual(needs.nearestGap, [{ variantId: "gloves", qty: 2 }]);

  // Tie break by earliest sequence when total missing units match (both missing 2).
  drive.tickets[0].lines = [{ variantId: "blanket", qty: 2 }, { variantId: "jacket-adult-m", qty: 1 }];
  const tied = buildNeeds(drive);
  assert.deepEqual(tied.nearestGap, [
    { variantId: "blanket", qty: 1 },
    { variantId: "jacket-adult-m", qty: 1 },
  ]);
});

test("no waiting tickets returns waitingCount 0, all zero effects, and empty nearestGap", () => {
  const drive = createDemoDrive();
  drive.tickets = [];

  const needs = buildNeeds(drive);
  assert.equal(needs.waitingCount, 0);
  assert.deepEqual(needs.nearestGap, []);
  assert.ok(needs.variants.every((v) => v.additionalKits === 0));
});

test("newly added catalog variant works without code changes", () => {
  const drive = createDemoDrive();
  drive.catalog.push({ id: "muffler", name: "Muffler", size: "standard", unit: "piece" });
  drive.stock.muffler = { received: 0, available: 0, delivered: 0 };
  drive.tickets = [
    {
      id: "RQ-001", sequence: 1, mediatorId: "m1", pointId: "east", status: "Waiting",
      lines: [{ variantId: "muffler", qty: 1 }],
    },
  ];

  const needs = buildNeeds(drive);
  assert.equal(effectById(needs, "muffler"), 1);
  assert.equal(effectById(needs, "blanket"), 0);
  assert.deepEqual(needs.nearestGap, []);

  intakeOne(drive, "muffler");
  assert.deepEqual(allocateWaiting(drive), ["RQ-001"]);
  assertStockInvariant(drive);
});

test("variantKey compares trimmed, case-insensitive name, size, and unit without collisions", () => {
  assert.equal(
    variantKey({ name: "  Sweater ", size: "Child-M", unit: "PIECE " }),
    variantKey({ name: "sweater", size: "child-m", unit: "piece" }),
  );
  assert.notEqual(
    variantKey({ name: "Sweater", size: "child-M", unit: "piece" }),
    variantKey({ name: "Sweater", size: "adult-M", unit: "piece" }),
  );
  assert.notEqual(
    variantKey({ name: "Socks", size: "standard", unit: "pair" }),
    variantKey({ name: "Socks", size: "standard", unit: "piece" }),
  );
  assert.notEqual(
    variantKey({ name: "a|b", size: "c", unit: "piece" }),
    variantKey({ name: "a", size: "b|c", unit: "piece" }),
  );
});

test("GET /needs serves public projection without mutating state and /donor loads", async (t) => {
  const snapshot = createDemoDrive();
  const original = structuredClone(snapshot);
  const app = createApp({
    async readPublicDrive() {
      return snapshot;
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;

  const res1 = await fetch(base + "/needs");
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("cache-control"), "no-store");
  const body1 = await res1.json();

  const res2 = await fetch(base + "/needs");
  const body2 = await res2.json();

  assert.deepEqual(body2, body1);
  assert.deepEqual(snapshot, original);
  assert.equal(body1.waitingCount, 2);
  assert.equal(effectById(body1, "blanket"), 0);
  assert.equal(effectById(body1, "sweater-adult-m"), 0);
  assert.equal(effectById(body1, "sweater-child-m"), 1);
  assert.equal("tickets" in body1, false);
  assert.equal("meetingPoints" in body1, false);
  assert.equal("stock" in body1, false);

  const donorRes = await fetch(base + "/donor");
  assert.equal(donorRes.status, 200);
  assert.match(donorRes.headers.get("content-type"), /text\/html/);
  const html = await donorRes.text();
  assert.match(html, /fetch\("\/needs"/);
  assert.match(html, /No outstanding needs\./);
});

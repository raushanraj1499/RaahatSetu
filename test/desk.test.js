import test from "node:test";
import assert from "node:assert/strict";
import { createDemoDrive } from "../demo/fixture.js";
import { limits } from "../src/contracts.js";
import { applyDeskAction } from "../src/desk.js";
import { buildPublicRelay } from "../src/matching.js";

const deskActor = { id: "desk-demo", role: "desk", driveId: "winter-demo" };

function waitingTicket() {
  const draft = createDemoDrive();
  return { draft, ticket: draft.tickets[0] };
}

function reservedTicket() {
  const { draft, ticket } = waitingTicket();
  // The starter is one child-M sweater short of filling RQ-001.
  const sweater = draft.stock["sweater-child-m"];
  sweater.received += 1;
  sweater.available += 1;

  for (const { variantId, qty } of ticket.lines) {
    draft.stock[variantId].available -= qty;
  }
  ticket.status = "Reserved";
  return { draft, ticket };
}

function readyTicket() {
  const { draft, ticket } = reservedTicket();
  ticket.status = "Ready";
  return { draft, ticket };
}

function assertStockEquation(draft) {
  const heldByVariant = new Map();
  for (const ticket of draft.tickets) {
    if (ticket.status !== "Reserved" && ticket.status !== "Ready") continue;
    for (const { variantId, qty } of ticket.lines) {
      heldByVariant.set(variantId, (heldByVariant.get(variantId) ?? 0) + qty);
    }
  }
  for (const [variantId, { received, available, delivered }] of Object.entries(draft.stock)) {
    const held = heldByVariant.get(variantId) ?? 0;
    assert.equal(received, available + held + delivered, variantId);
  }
}

test("desk handoff conserves stock when one mixed kit is delivered and another is returned", () => {
  const { draft, ticket: deliveryTicket } = reservedTicket();
  const returnTicket = draft.tickets[1];
  // Reserve the second kit with one more sweater so both kits hold the same variant.
  const sweater = draft.stock["sweater-child-m"];
  sweater.received += 1;
  sweater.available += 1;
  for (const { variantId, qty } of returnTicket.lines) {
    draft.stock[variantId].available -= qty;
  }
  returnTicket.status = "Ready";
  assertStockEquation(draft);

  const stockBeforePacking = structuredClone(draft.stock);
  const deliveryPayload = { ticketId: deliveryTicket.id };
  applyDeskAction(draft, deskActor, "markPacked", deliveryPayload);
  assert.equal(deliveryTicket.status, "Ready");
  assert.deepEqual(draft.stock, stockBeforePacking);
  assertStockEquation(draft);

  applyDeskAction(draft, deskActor, "recordDelivery", deliveryPayload);
  assert.equal(deliveryTicket.status, "Delivered");
  assert.equal(returnTicket.status, "Ready");
  assert.deepEqual(sweater, { received: 2, available: 0, delivered: 1 });
  assertStockEquation(draft);

  applyDeskAction(draft, deskActor, "cancelTicket", { ticketId: returnTicket.id, returnCounted: true });
  assert.equal(returnTicket.status, "Cancelled");
  assert.equal(deliveryTicket.status, "Delivered");
  assert.deepEqual(sweater, { received: 2, available: 1, delivered: 1 });
  assertStockEquation(draft);
});

test("the Waiting fixture holds no stock", () => {
  const { draft, ticket } = waitingTicket();

  assert.equal(ticket.status, "Waiting");
  assert.deepEqual(draft.stock, createDemoDrive().stock);
});

for (const [status, makeFixture] of [["Reserved", reservedTicket], ["Ready", readyTicket]]) {
  test(`the ${status} fixture holds the full kit`, () => {
    const { draft, ticket } = makeFixture();

    assert.equal(ticket.status, status);
    assert.equal(draft.tickets[1].status, "Waiting");
    assert.deepEqual(draft.stock.blanket, { received: 2, available: 1, delivered: 0 });
    assert.deepEqual(draft.stock.socks, { received: 1, available: 0, delivered: 0 });
    assert.deepEqual(draft.stock["sweater-child-m"], { received: 1, available: 0, delivered: 0 });

    for (const [variantId, { received, available, delivered }] of Object.entries(draft.stock)) {
      const held = ticket.lines.find((line) => line.variantId === variantId)?.qty ?? 0;
      assert.ok(available >= 0, variantId);
      assert.equal(received, available + held + delivered, variantId);
    }
  });
}

test("each fixture call creates an independent draft", () => {
  for (const makeFixture of [waitingTicket, reservedTicket, readyTicket]) {
    const expected = makeFixture();
    const { draft, ticket } = makeFixture();
    ticket.status = "Cancelled";
    ticket.lines[0].qty = 99;
    draft.stock.blanket.available = 99;

    assert.deepEqual(makeFixture(), expected);
  }
});

test("confirmIntake adds one child-M sweater to received and available before allocation", () => {
  const draft = createDemoDrive();
  const expected = structuredClone(draft);
  const variantId = "sweater-child-m";
  expected.stock[variantId].received += 1;
  expected.stock[variantId].available += 1;

  const result = applyDeskAction(draft, deskActor, "confirmIntake", { variantId, qty: 1 });

  assert.deepEqual(result, { variantId });
  assert.deepEqual(draft, expected);
});

test("confirmIntake adds multiple units to stock with an existing reservation", () => {
  const { draft } = reservedTicket();
  const expected = structuredClone(draft);
  const variantId = "sweater-child-m";
  expected.stock[variantId].received += 3;
  expected.stock[variantId].available += 3;

  applyDeskAction(draft, deskActor, "confirmIntake", { variantId, qty: 3 });

  assert.deepEqual(draft, expected);
});

test("confirmIntake rejects unknown variants without changing the draft", () => {
  for (const variantId of ["missing-variant", "toString", undefined]) {
    const draft = createDemoDrive();
    const before = structuredClone(draft);

    assert.throws(
      () => applyDeskAction(draft, deskActor, "confirmIntake", { variantId, qty: 1 }),
      { status: 400, code: "INVALID_INPUT" },
    );
    assert.deepEqual(draft, before);
  }
});

test("confirmIntake rejects invalid quantities without changing the draft", () => {
  for (const qty of [0, -1, 1.5, "1", null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const draft = createDemoDrive();
    const before = structuredClone(draft);

    assert.throws(
      () => applyDeskAction(draft, deskActor, "confirmIntake", { variantId: "sweater-child-m", qty }),
      { status: 400, code: "INVALID_INPUT" },
    );
    assert.deepEqual(draft, before);
  }
});

test("confirmIntake rejects stock count overflow without changing the draft", () => {
  const draft = createDemoDrive();
  const variantId = "sweater-child-m";
  draft.stock[variantId].received = Number.MAX_SAFE_INTEGER;
  draft.stock[variantId].available = Number.MAX_SAFE_INTEGER;
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "confirmIntake", { variantId, qty: 1 }),
    { status: 400, code: "INVALID_INPUT" },
  );
  assert.deepEqual(draft, before);
});

test("addVariant gives a muffler a stable ID and zero stock", () => {
  const draft = createDemoDrive();
  const expected = structuredClone(draft);
  const { variantId } = applyDeskAction(draft, deskActor, "addVariant", {
    name: "  Muffler ", size: " standard ", unit: " piece ",
  });

  assert.match(variantId, /^[A-Za-z0-9_-]+$/);
  assert.ok(!Object.hasOwn(expected.stock, variantId));
  expected.catalog.push({ id: variantId, name: "Muffler", size: "standard", unit: "piece" });
  expected.stock[variantId] = { received: 0, available: 0, delivered: 0 };
  assert.deepEqual(draft, expected);

  const anotherDraft = createDemoDrive();
  const otherVariant = applyDeskAction(anotherDraft, deskActor, "addVariant", {
    name: "Muffler", size: "standard", unit: "pair",
  });
  assert.notEqual(otherVariant.variantId, variantId);
  assert.deepEqual(applyDeskAction(anotherDraft, deskActor, "addVariant", {
    name: "mUfFlEr", size: " STANDARD ", unit: " PIECE ",
  }), { variantId });
});

test("addVariant rejects a trimmed, case-insensitive duplicate without changing the draft", () => {
  const draft = createDemoDrive();
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "addVariant", {
      name: " sweater ", size: " CHILD-m ", unit: " PIECE ",
    }),
    { status: 409, code: "DUPLICATE_VARIANT" },
  );
  assert.deepEqual(draft, before);
});

test("addVariant rejects invalid labels without changing the draft", () => {
  const valid = { name: "Muffler", size: "standard", unit: "piece" };
  for (const payload of [undefined, { ...valid, name: "   " }, { ...valid, size: 2 },
    { ...valid, unit: "p".repeat(65) }]) {
    const draft = createDemoDrive();
    const before = structuredClone(draft);
    assert.throws(
      () => applyDeskAction(draft, deskActor, "addVariant", payload),
      { status: 400, code: "INVALID_INPUT" },
    );
    assert.deepEqual(draft, before);
  }
});

test("addVariant allows the last catalog slot and rejects additions at capacity", () => {
  const draft = createDemoDrive();
  for (let slot = draft.catalog.length; slot < limits.variants; slot += 1) {
    applyDeskAction(draft, deskActor, "addVariant", {
      name: "Muffler", size: `size ${slot}`, unit: "piece",
    });
  }
  assert.equal(draft.catalog.length, limits.variants);
  assert.equal(Object.keys(draft.stock).length, limits.variants);
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "addVariant", {
      name: "Muffler", size: "standard", unit: "piece",
    }),
    { status: 409, code: "CAPACITY_EXCEEDED" },
  );
  assert.deepEqual(draft, before);
});

test("markPacked changes a Reserved ticket to Ready and keeps stock unchanged", () => {
  const { draft, ticket } = reservedTicket();
  const expected = structuredClone(draft);
  expected.tickets[0].status = "Ready";

  const result = applyDeskAction(draft, deskActor, "markPacked", { ticketId: ticket.id });

  assert.deepEqual(result, { ticketId: ticket.id });
  assert.deepEqual(draft, expected);
});

for (const [status, makeFixture] of [["Waiting", waitingTicket], ["Ready", readyTicket]]) {
  test(`markPacked rejects a ${status} ticket without changing the draft`, () => {
    const { draft, ticket } = makeFixture();
    const before = structuredClone(draft);

    assert.throws(
      () => applyDeskAction(draft, deskActor, "markPacked", { ticketId: ticket.id }),
      { status: 409, code: "INVALID_TRANSITION" },
    );
    assert.deepEqual(draft, before);
  });
}

test("markPacked rejects invalid or unknown ticket IDs without changing the draft", () => {
  for (const payload of [undefined, {}, { ticketId: " " }, { ticketId: 1 }, { ticketId: "RQ-999" }]) {
    const { draft } = reservedTicket();
    const before = structuredClone(draft);

    assert.throws(
      () => applyDeskAction(draft, deskActor, "markPacked", payload),
      { status: 400, code: "INVALID_INPUT" },
    );
    assert.deepEqual(draft, before);
  }
});

test("recordDelivery moves the full Ready kit into delivered stock once", () => {
  const { draft, ticket } = readyTicket();
  // Hold both blankets to exercise a line with more than one unit.
  ticket.lines.find((line) => line.variantId === "blanket").qty = 2;
  draft.stock.blanket.available -= 1;
  const payload = { ticketId: ticket.id };
  const expected = structuredClone(draft);
  expected.tickets[0].status = "Delivered";
  expected.stock.blanket.delivered = 2;
  expected.stock.socks.delivered = 1;
  expected.stock["sweater-child-m"].delivered = 1;

  assert.deepEqual(applyDeskAction(draft, deskActor, "recordDelivery", payload), payload);
  assert.deepEqual(draft, expected);
  for (const [variantId, { received, available, delivered }] of Object.entries(draft.stock)) {
    assert.equal(received, available + delivered, variantId);
  }

  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordDelivery", payload),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, expected);
});

test("recordDelivery rejects Waiting, Reserved, and Cancelled tickets without changing the draft", () => {
  const cancelled = waitingTicket();
  cancelled.ticket.status = "Cancelled";
  for (const { draft, ticket } of [waitingTicket(), reservedTicket(), cancelled]) {
    const before = structuredClone(draft);

    assert.throws(
      () => applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id }),
      { status: 409, code: "INVALID_TRANSITION" },
    );
    assert.deepEqual(draft, before);
  }
});

test("recordDelivery rejects an unknown ticket ID without changing the draft", () => {
  const { draft } = readyTicket();
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: "RQ-999" }),
    { status: 400, code: "INVALID_INPUT" },
  );
  assert.deepEqual(draft, before);
});

test("recordDelivery leaves the full draft unchanged if a later stock line is missing", () => {
  const { draft, ticket } = readyTicket();
  delete draft.stock["sweater-child-m"];
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, before);
});

test("cancelTicket closes a Waiting ticket without changing stock", () => {
  const { draft, ticket } = waitingTicket();
  const expected = structuredClone(draft);
  expected.tickets[0].status = "Cancelled";
  const payload = { ticketId: ticket.id };

  assert.deepEqual(applyDeskAction(draft, deskActor, "cancelTicket", payload), payload);
  assert.deepEqual(draft, expected);
});

for (const [status, makeFixture] of [["Reserved", reservedTicket], ["Ready", readyTicket]]) {
  test(`cancelTicket returns the full ${status} kit to available stock once`, () => {
    const { draft, ticket } = makeFixture();
    // Hold both blankets to exercise a line with more than one unit.
    ticket.lines.find((line) => line.variantId === "blanket").qty = 2;
    draft.stock.blanket.available -= 1;
    const expected = structuredClone(draft);
    expected.tickets[0].status = "Cancelled";
    expected.stock.blanket.available = 2;
    expected.stock.socks.available = 1;
    expected.stock["sweater-child-m"].available = 1;
    const payload = { ticketId: ticket.id, returnCounted: true };

    assert.deepEqual(applyDeskAction(draft, deskActor, "cancelTicket", payload), { ticketId: ticket.id });
    assert.deepEqual(draft, expected);
    for (const [variantId, { received, available, delivered }] of Object.entries(draft.stock)) {
      assert.equal(received, available + delivered, variantId);
    }

    assert.throws(
      () => applyDeskAction(draft, deskActor, "cancelTicket", payload),
      { status: 409, code: "INVALID_TRANSITION" },
    );
    assert.deepEqual(draft, expected);
  });

  test(`cancelTicket requires explicit return confirmation for a ${status} kit`, () => {
    const { draft, ticket } = makeFixture();
    const before = structuredClone(draft);
    for (const payload of [{ ticketId: ticket.id }, { ticketId: ticket.id, returnCounted: false },
      { ticketId: ticket.id, returnCounted: "true" }]) {
      assert.throws(
        () => applyDeskAction(draft, deskActor, "cancelTicket", payload),
        { status: 409, code: "INVALID_TRANSITION" },
      );
      assert.deepEqual(draft, before);
    }
  });
}

test("cancelTicket rejects a Delivered ticket without changing the draft", () => {
  const { draft, ticket } = readyTicket();
  applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id });
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "cancelTicket", { ticketId: ticket.id, returnCounted: true }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, before);
});

test("recordDelivery verifies optional handoffCode, and clearPledge / updateNgoProfile / buildPublicRelay work cleanly", () => {
  const { draft, ticket } = readyTicket();
  ticket.handoffCode = "K9M4";

  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id, handoffCode: "XXXX" }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.equal(ticket.status, "Ready");

  const delivered = applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id, handoffCode: "k9m4" });
  assert.deepEqual(delivered, { ticketId: ticket.id });
  assert.equal(ticket.status, "Delivered");

  draft.pledges = [{ id: "PLG-001", variantId: "sweater-child-m", qty: 1, etaLabel: "Today 5 PM", status: "Incoming" }];
  assert.deepEqual(applyDeskAction(draft, deskActor, "clearPledge", { pledgeId: "PLG-001" }), { pledgeId: "PLG-001" });
  assert.equal(draft.pledges[0].status, "Cleared");

  const updatedNgo = applyDeskAction(draft, deskActor, "updateNgoProfile", {
    name: "Seva Winter Collective",
    registrationId: "NGO-2026-881",
    hours: "8 AM - 8 PM",
  });
  assert.deepEqual(updatedNgo, { registrationId: "NGO-2026-881" });

  const relay = buildPublicRelay(draft, { verifiedMediatorsCount: 3 });
  assert.equal(relay.ngoProfile.name, "Seva Winter Collective");
  assert.equal(relay.stats.deliveredKits, 1);
  assert.equal(relay.stats.verifiedMediatorsCount, 3);
  assert.equal("tickets" in relay, false);
  assert.equal("stock" in relay, false);
});

test("deliverPartial hands off available items without blocking on missing items, and confirmBatchIntake commits bulk truckload atomically", () => {
  const draft = createDemoDrive();
  draft.tickets[0].handoffCode = "AB12";
  // Available right now: blanket=2, shawl=1, socks=1, sweater-adult-m=1, sweater-child-m=0.
  // Rejects bad handoffCode or out-of-stock item without changing draft.
  const snapshot = structuredClone(draft);
  assert.throws(
    () => applyDeskAction(draft, deskActor, "deliverPartial", {
      ticketId: "RQ-001",
      handoffCode: "ZZZZ",
      lines: [{ variantId: "blanket", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.throws(
    () => applyDeskAction(draft, deskActor, "deliverPartial", {
      ticketId: "RQ-001",
      lines: [{ variantId: "sweater-child-m", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, snapshot);

  // Deliver available Blanket + Socks now; keep Sweater (child-M) Waiting.
  const partial = applyDeskAction(draft, deskActor, "deliverPartial", {
    ticketId: "RQ-001",
    handoffCode: "ab12",
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "socks", qty: 1 }],
  });
  assert.equal(partial.status, "Waiting");
  assert.equal(partial.remainingLinesCount, 1);
  assert.equal(draft.stock.blanket.available, 1);
  assert.equal(draft.stock.blanket.delivered, 1);
  assert.equal(draft.stock.socks.available, 0);
  assert.equal(draft.stock.socks.delivered, 1);
  assert.deepEqual(draft.tickets[0].lines, [{ variantId: "sweater-child-m", qty: 1 }]);
  assert.equal(draft.tickets[0].partialDeliveries.length, 1);

  // Deliver final remaining item once batch intake arrives -> completes ticket atomically.
  const batch = applyDeskAction(draft, deskActor, "confirmBatchIntake", {
    lines: [{ variantId: "sweater-child-m", qty: 10 }, { variantId: "blanket", qty: 25 }],
  });
  assert.equal(batch.totalUnits, 35);
  assert.equal(draft.stock["sweater-child-m"].received, 10);
  assert.equal(draft.stock.blanket.received, 27);

  const finalPart = applyDeskAction(draft, deskActor, "deliverPartial", {
    ticketId: "RQ-001",
    lines: [{ variantId: "sweater-child-m", qty: 1 }],
  });
  assert.equal(finalPart.status, "Delivered");
  assert.equal(draft.tickets[0].status, "Delivered");
  assert.equal(draft.tickets[0].lines.length, 3);
  assert.equal(draft.stock["sweater-child-m"].delivered, 1);
});

test("recordMassDistribution handles funded bulk camp drives and unreserved stock without touching Reserved kits", () => {
  const { draft, ticket } = reservedTicket();
  // Hold invariant check: Reserved ticket holds blanket:1, socks:1, sweater-child-m:1.
  // Available stock in createDemoDrive was blanket:2, socks:1, sweater-child-m:0 before reserve -> available now: blanket:1, socks:0.
  assert.equal(ticket.status, "Reserved");
  assert.equal(draft.stock.socks.available, 0);

  // Attempting to use "available" mode for socks fails (cannot siphon Reserved family socks!).
  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordMassDistribution", {
      location: "Kashmere Gate Camp",
      source: "available",
      recipientsCount: 10,
      lines: [{ variantId: "socks", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );

  // 1. Funded bulk purchase bought with org grants distributes straight at camp (no handoffCode needed).
  const funded = applyDeskAction(draft, deskActor, "recordMassDistribution", {
    location: "Sarai Kale Khan Rain Basera",
    sponsorNote: "Tata Winter Grant",
    source: "funded_procurement",
    recipientsCount: 40,
    lines: [{ variantId: "blanket", qty: 30 }, { variantId: "socks", qty: 40 }],
  });
  assert.equal(funded.campId, "CMP-001");
  assert.equal(funded.totalUnits, 70);
  assert.equal(draft.stock.blanket.delivered, 30);
  assert.equal(draft.stock.socks.delivered, 40);
  assert.equal(draft.stock.socks.available, 0);

  // 2. Unreserved available mode moves blanket available:1 -> delivered.
  const fromAvail = applyDeskAction(draft, deskActor, "recordMassDistribution", {
    location: "Anand Vihar Chowk",
    source: "available",
    recipientsCount: 1,
    lines: [{ variantId: "blanket", qty: 1 }],
  });
  assert.equal(fromAvail.campId, "CMP-002");
  assert.equal(draft.stock.blanket.available, 0);
  assert.equal(draft.stock.blanket.delivered, 31);

  const relay = buildPublicRelay(draft);
  assert.equal(relay.stats.massDrivesCount, 2);
  assert.equal(relay.stats.massUnitsDelivered, 71);
  assert.equal(relay.stats.massRecipientsCount, 41);
  assert.equal(ticket.status, "Reserved");
});

test("cancelTicket leaves the full draft unchanged if a later stock line is missing", () => {
  const { draft, ticket } = readyTicket();
  delete draft.stock["sweater-child-m"];
  const before = structuredClone(draft);

  assert.throws(
    () => applyDeskAction(draft, deskActor, "cancelTicket", { ticketId: ticket.id, returnCounted: true }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, before);
});

test("recordDelivery verifies optional handoffCode, and clearPledge / updateNgoProfile / buildPublicRelay work cleanly", () => {
  const { draft, ticket } = readyTicket();
  ticket.handoffCode = "K9M4";

  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id, handoffCode: "XXXX" }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.equal(ticket.status, "Ready");

  const delivered = applyDeskAction(draft, deskActor, "recordDelivery", { ticketId: ticket.id, handoffCode: "k9m4" });
  assert.deepEqual(delivered, { ticketId: ticket.id });
  assert.equal(ticket.status, "Delivered");

  draft.pledges = [{ id: "PLG-001", variantId: "sweater-child-m", qty: 1, etaLabel: "Today 5 PM", status: "Incoming" }];
  assert.deepEqual(applyDeskAction(draft, deskActor, "clearPledge", { pledgeId: "PLG-001" }), { pledgeId: "PLG-001" });
  assert.equal(draft.pledges[0].status, "Cleared");

  const updatedNgo = applyDeskAction(draft, deskActor, "updateNgoProfile", {
    name: "Seva Winter Collective",
    registrationId: "NGO-2026-881",
    hours: "8 AM - 8 PM",
  });
  assert.deepEqual(updatedNgo, { registrationId: "NGO-2026-881" });

  const relay = buildPublicRelay(draft, { verifiedMediatorsCount: 3 });
  assert.equal(relay.ngoProfile.name, "Seva Winter Collective");
  assert.equal(relay.stats.deliveredKits, 1);
  assert.equal(relay.stats.verifiedMediatorsCount, 3);
  assert.equal("tickets" in relay, false);
  assert.equal("stock" in relay, false);
});

test("deliverPartial hands off available items without blocking on missing items, and confirmBatchIntake commits bulk truckload atomically", () => {
  const draft = createDemoDrive();
  draft.tickets[0].handoffCode = "AB12";
  // Available right now: blanket=2, shawl=1, socks=1, sweater-adult-m=1, sweater-child-m=0.
  // Rejects bad handoffCode or out-of-stock item without changing draft.
  const snapshot = structuredClone(draft);
  assert.throws(
    () => applyDeskAction(draft, deskActor, "deliverPartial", {
      ticketId: "RQ-001",
      handoffCode: "ZZZZ",
      lines: [{ variantId: "blanket", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.throws(
    () => applyDeskAction(draft, deskActor, "deliverPartial", {
      ticketId: "RQ-001",
      lines: [{ variantId: "sweater-child-m", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );
  assert.deepEqual(draft, snapshot);

  // Deliver available Blanket + Socks now; keep Sweater (child-M) Waiting.
  const partial = applyDeskAction(draft, deskActor, "deliverPartial", {
    ticketId: "RQ-001",
    handoffCode: "ab12",
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "socks", qty: 1 }],
  });
  assert.equal(partial.status, "Waiting");
  assert.equal(partial.remainingLinesCount, 1);
  assert.equal(draft.stock.blanket.available, 1);
  assert.equal(draft.stock.blanket.delivered, 1);
  assert.equal(draft.stock.socks.available, 0);
  assert.equal(draft.stock.socks.delivered, 1);
  assert.deepEqual(draft.tickets[0].lines, [{ variantId: "sweater-child-m", qty: 1 }]);
  assert.equal(draft.tickets[0].partialDeliveries.length, 1);

  // Deliver final remaining item once batch intake arrives -> completes ticket atomically.
  const batch = applyDeskAction(draft, deskActor, "confirmBatchIntake", {
    lines: [{ variantId: "sweater-child-m", qty: 10 }, { variantId: "blanket", qty: 25 }],
  });
  assert.equal(batch.totalUnits, 35);
  assert.equal(draft.stock["sweater-child-m"].received, 10);
  assert.equal(draft.stock.blanket.received, 27);

  const finalPart = applyDeskAction(draft, deskActor, "deliverPartial", {
    ticketId: "RQ-001",
    lines: [{ variantId: "sweater-child-m", qty: 1 }],
  });
  assert.equal(finalPart.status, "Delivered");
  assert.equal(draft.tickets[0].status, "Delivered");
  assert.equal(draft.tickets[0].lines.length, 3);
  assert.equal(draft.stock["sweater-child-m"].delivered, 1);
});

test("recordMassDistribution handles funded bulk camp drives and unreserved stock without touching Reserved kits", () => {
  const { draft, ticket } = reservedTicket();
  // Hold invariant check: Reserved ticket holds blanket:1, socks:1, sweater-child-m:1.
  // Available stock in createDemoDrive was blanket:2, socks:1, sweater-child-m:0 before reserve -> available now: blanket:1, socks:0.
  assert.equal(ticket.status, "Reserved");
  assert.equal(draft.stock.socks.available, 0);

  // Attempting to use "available" mode for socks fails (cannot siphon Reserved family socks!).
  assert.throws(
    () => applyDeskAction(draft, deskActor, "recordMassDistribution", {
      location: "Kashmere Gate Camp",
      source: "available",
      recipientsCount: 10,
      lines: [{ variantId: "socks", qty: 1 }],
    }),
    { status: 409, code: "INVALID_TRANSITION" },
  );

  // 1. Funded bulk purchase bought with org grants distributes straight at camp (no handoffCode needed).
  const funded = applyDeskAction(draft, deskActor, "recordMassDistribution", {
    location: "Sarai Kale Khan Rain Basera",
    sponsorNote: "Tata Winter Grant",
    source: "funded_procurement",
    recipientsCount: 40,
    lines: [{ variantId: "blanket", qty: 30 }, { variantId: "socks", qty: 40 }],
  });
  assert.equal(funded.campId, "CMP-001");
  assert.equal(funded.totalUnits, 70);
  assert.equal(draft.stock.blanket.delivered, 30);
  assert.equal(draft.stock.socks.delivered, 40);
  assert.equal(draft.stock.socks.available, 0);

  // 2. Unreserved available mode moves blanket available:1 -> delivered.
  const fromAvail = applyDeskAction(draft, deskActor, "recordMassDistribution", {
    location: "Anand Vihar Chowk",
    source: "available",
    recipientsCount: 1,
    lines: [{ variantId: "blanket", qty: 1 }],
  });
  assert.equal(fromAvail.campId, "CMP-002");
  assert.equal(draft.stock.blanket.available, 0);
  assert.equal(draft.stock.blanket.delivered, 31);

  const relay = buildPublicRelay(draft);
  assert.equal(relay.stats.massDrivesCount, 2);
  assert.equal(relay.stats.massUnitsDelivered, 71);
  assert.equal(relay.stats.massRecipientsCount, 41);
  assert.equal(ticket.status, "Reserved");
});

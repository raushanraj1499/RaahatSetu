import test from "node:test";
import assert from "node:assert/strict";
import { createDemoDrive } from "../demo/fixture.js";
import { applyDeskAction } from "../src/desk.js";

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

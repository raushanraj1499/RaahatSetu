import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { createApp } from "../src/app.js";
import { applyDeskAction } from "../src/desk.js";
import { createPlatform } from "../src/platform.js";
import { seedDrive } from "../src/seed.js";

function keyOf(key) {
  return `${key.pk}\u0000${key.sk}`;
}

function createInMemoryDocClient() {
  const store = new Map();

  function transactionCanceled(reasons) {
    const err = new Error("Transaction cancelled");
    err.name = "TransactionCanceledException";
    err.CancellationReasons = reasons;
    return err;
  }

  return {
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;

      if (name === "GetCommand") {
        const item = store.get(keyOf(input.Key));
        return { Item: item ? structuredClone(item) : undefined };
      }

      if (name === "BatchGetCommand") {
        const Responses = {};
        for (const [tableName, req] of Object.entries(input.RequestItems || {})) {
          Responses[tableName] = [];
          for (const key of req.Keys || []) {
            const item = store.get(keyOf(key));
            if (item) Responses[tableName].push(structuredClone(item));
          }
        }
        return { Responses };
      }

      if (name === "PutCommand") {
        const k = keyOf({ pk: input.Item.pk, sk: input.Item.sk });
        const existing = store.get(k);
        if (input.ConditionExpression === "attribute_not_exists(pk)" && existing) {
          const err = new Error("Conditional check failed");
          err.name = "ConditionalCheckFailedException";
          throw err;
        }
        if (input.ConditionExpression === "attribute_exists(pk) AND #version = :expectedVersion") {
          const expected = input.ExpressionAttributeValues[":expectedVersion"];
          if (!existing || existing.version !== expected) {
            const err = new Error("Conditional check failed");
            err.name = "ConditionalCheckFailedException";
            throw err;
          }
        }
        store.set(k, structuredClone(input.Item));
        return {};
      }

      if (name === "DeleteCommand") {
        store.delete(keyOf(input.Key));
        return {};
      }

      if (name === "QueryCommand") {
        const pk = input.ExpressionAttributeValues?.[":pk"];
        const prefix = input.ExpressionAttributeValues?.[":prefix"] || "";
        const items = [];
        for (const item of store.values()) {
          if (item.pk === pk && item.sk.startsWith(prefix)) items.push(structuredClone(item));
        }
        items.sort((a, b) => (input.ScanIndexForward === false ? b.sk.localeCompare(a.sk) : a.sk.localeCompare(b.sk)));
        return { Items: typeof input.Limit === "number" ? items.slice(0, input.Limit) : items };
      }

      if (name === "ScanCommand") {
        const entityType = input.ExpressionAttributeValues?.[":entityType"];
        const driveId = input.ExpressionAttributeValues?.[":driveId"];
        const items = [];
        for (const item of store.values()) {
          if (item.entityType === entityType && item.driveId === driveId) items.push(structuredClone(item));
        }
        return { Items: items };
      }

      if (name === "BatchWriteCommand") {
        for (const reqs of Object.values(input.RequestItems || {})) {
          for (const req of reqs) {
            if (req.DeleteRequest?.Key) store.delete(keyOf(req.DeleteRequest.Key));
          }
        }
        return { UnprocessedItems: {} };
      }

      if (name === "TransactWriteCommand") {
        const reasons = [];
        let failed = false;
        for (const entry of input.TransactItems || []) {
          const put = entry.Put;
          const existing = store.get(keyOf({ pk: put.Item.pk, sk: put.Item.sk }));
          if (put.ConditionExpression === "attribute_exists(pk) AND #version = :expectedVersion") {
            const expected = put.ExpressionAttributeValues[":expectedVersion"];
            if (!existing || existing.version !== expected) {
              reasons.push({ Code: "ConditionalCheckFailed" });
              failed = true;
              continue;
            }
          } else if (put.ConditionExpression === "attribute_exists(pk) AND #status = :expectedStatus") {
            const expected = put.ExpressionAttributeValues[":expectedStatus"];
            if (!existing || existing.status !== expected) {
              reasons.push({ Code: "ConditionalCheckFailed" });
              failed = true;
              continue;
            }
          } else if (put.ConditionExpression === "attribute_not_exists(pk)" && existing) {
            reasons.push({ Code: "ConditionalCheckFailed" });
            failed = true;
            continue;
          }
          reasons.push({ Code: "None" });
        }
        if (failed) throw transactionCanceled(reasons);
        for (const entry of input.TransactItems || []) {
          const put = entry.Put;
          store.set(keyOf({ pk: put.Item.pk, sk: put.Item.sk }), structuredClone(put.Item));
        }
        return {};
      }

      throw new Error(`Unsupported command: ${name}`);
    },
  };
}

function assertStockInvariant(work) {
  const held = new Map();
  for (const ticket of work.tickets) {
    if (ticket.status === "Reserved" || ticket.status === "Ready") {
      for (const { variantId, qty } of ticket.lines) {
        held.set(variantId, (held.get(variantId) ?? 0) + qty);
      }
    }
  }
  for (const variant of work.catalog) {
    const { received, available, delivered } = work.stock[variant.id];
    const h = held.get(variant.id) ?? 0;
    assert.ok(available >= 0, variant.id);
    assert.equal(received, available + h + delivered, variant.id);
  }
}

async function setupLiveHarness(t, driveId = "winter-demo", docClient = createInMemoryDocClient()) {
  const tableName = "e2e-table";
  const tempDir = mkdtempSync(join(tmpdir(), "raahatsetu-e2e-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const passesPath = join(tempDir, "local-passes.json");

  await seedDrive({
    docClient,
    tableName,
    driveId,
    withTickets: false,
    passesOutPath: passesPath,
  });

  const saved = JSON.parse(readFileSync(passesPath, "utf8")).operators;
  const svc = createPlatform({ docClient, tableName, driveId });
  const server = createApp(svc).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  async function postAction(pass, operationId, type, payload) {
    const res = await fetch(`${base}/actions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pass}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ operationId, type, payload }),
    });
    return { status: res.status, body: await res.json() };
  }

  async function getWork(pass) {
    const res = await fetch(`${base}/work`, {
      headers: { authorization: `Bearer ${pass}` },
      cache: "no-store",
    });
    return { status: res.status, body: await res.json() };
  }

  async function getNeeds() {
    const res = await fetch(`${base}/needs?drive=${driveId}`, { cache: "no-store" });
    return { status: res.status, body: await res.json() };
  }

  async function readDriveRecord() {
    const { Item } = await docClient.send(new GetCommand({
      TableName: tableName,
      Key: { pk: `DRIVE#${driveId}`, sk: "DRIVE" },
      ConsistentRead: true,
    }));
    return Item;
  }

  return {
    base,
    driveId,
    adminPass: saved["admin-1"].pass,
    deskPass: saved["desk-1"].pass,
    eastPass: saved["mediator-east"].pass,
    westPass: saved["mediator-west"].pass,
    postAction,
    getWork,
    getNeeds,
    readDriveRecord,
  };
}

test("Task 14: a mixed mediator request matches the refreshed desk and stored drive record", async (t) => {
  const h = await setupLiveHarness(t);
  const deskBefore = await h.getWork(h.deskPass);
  assert.equal(deskBefore.status, 200);
  assert.deepEqual(deskBefore.body.tickets, []);
  assert.equal(deskBefore.body.stock["sweater-child-m"].available, 0);

  const lines = [
    { variantId: "blanket", qty: 2 },
    { variantId: "socks", qty: 1 },
    { variantId: "sweater-child-m", qty: 1 },
  ];
  const registration = await h.postAction(h.eastPass, "task14-mixed-kit", "registerRequest", {
    pointId: "east",
    lines,
  });
  assert.equal(registration.status, 200);
  const { ticketId } = registration.body.result;
  assert.equal(ticketId, "RQ-001");

  const [mediator, deskReloaded, stored] = await Promise.all([
    h.getWork(h.eastPass),
    h.getWork(h.deskPass),
    h.readDriveRecord(),
  ]);
  assert.equal(mediator.status, 200);
  assert.equal(mediator.body.role, "mediator");
  assert.equal(deskReloaded.status, 200);
  assert.equal(deskReloaded.body.role, "desk");
  assert.equal(stored.version, deskBefore.body.driveVersion + 1);
  assert.equal(mediator.body.driveVersion, stored.version);
  assert.equal(deskReloaded.body.driveVersion, stored.version);

  for (const work of [mediator.body, deskReloaded.body, stored]) {
    const ticket = work.tickets.find(({ id }) => id === ticketId);
    assert.ok(ticket, `Ticket is missing from ${work.role ?? "the stored drive record"}`);
    assert.equal(ticket.mediatorId, "mediator-east");
    assert.equal(ticket.status, "Waiting");
    assert.equal(ticket.pointId, "east");
    assert.equal(work.meetingPoints.find(({ id }) => id === ticket.pointId)?.label, "East gate");
    assert.deepEqual(ticket.lines, lines);
    assert.deepEqual(ticket.lines.map(({ variantId }) => work.catalog.find(({ id }) => id === variantId)), [
      { id: "blanket", name: "Blanket", size: "standard", unit: "piece" },
      { id: "socks", name: "Socks", size: "standard", unit: "pair" },
      { id: "sweater-child-m", name: "Sweater", size: "child-M", unit: "piece" },
    ]);
  }
});

async function rehearsalAction(h, pass, operationId, type, payload) {
  const { status, body } = await h.postAction(pass, operationId, type, payload);
  assert.equal(status, 200, `${type} failed (${body.error?.code ?? "unexpected response"})`);
  assert.equal(body.operationId, operationId);
  assert.equal(body.type, type);
  return body.result;
}

async function rehearsalWork(h, pass, role) {
  const { status, body } = await h.getWork(pass);
  assert.equal(status, 200);
  assert.equal(body.role, role);
  assert.equal(body.driveId, h.driveId);
  if (role === "desk") assertStockInvariant(body);
  return body;
}

async function rehearsalNeeds(h) {
  const { status, body } = await h.getNeeds();
  assert.equal(status, 200);
  return body;
}

async function registerRehearsalRequest(h, pass, pointId, lines) {
  const { householdId } = await rehearsalAction(h, pass, `task15-household-${pointId}`, "registerHousehold", {
    alias: `Synthetic Task 15 ${pointId}`,
    area: pointId === "east" ? "East gate" : "West gate",
    membersCount: 2,
  });
  return rehearsalAction(h, pass, `task15-request-${pointId}`, "registerRequest", { householdId, pointId, lines });
}

async function finishRehearsalHandoff(h, reserved, ticketId) {
  await rehearsalAction(h, h.deskPass, "task15-pack", "markPacked", { ticketId });
  const readyDesk = await rehearsalWork(h, h.deskPass, "desk");
  const readyMediator = await rehearsalWork(h, h.eastPass, "mediator");
  assert.equal(readyDesk.driveVersion, reserved.driveVersion + 1);
  assert.equal(readyMediator.driveVersion, readyDesk.driveVersion);
  assert.deepEqual(readyDesk.stock, reserved.stock);

  const readyTicket = readyDesk.tickets.find(({ id }) => id === ticketId);
  assert.equal(readyTicket.status, "Ready");
  assert.deepEqual(readyTicket.lines, reserved.tickets.find(({ id }) => id === ticketId).lines);
  assert.deepEqual(readyMediator.tickets, [readyTicket]);
  const [{ handoffCode, lines }] = readyMediator.tickets;
  assert.match(handoffCode, /^[A-Z0-9]{4}$/);

  await rehearsalAction(h, h.deskPass, "task15-delivery", "recordDelivery", { ticketId, handoffCode });
  const deliveredDesk = await rehearsalWork(h, h.deskPass, "desk");
  const deliveredMediator = await rehearsalWork(h, h.eastPass, "mediator");
  assert.equal(deliveredDesk.driveVersion, readyDesk.driveVersion + 1);
  assert.equal(deliveredMediator.driveVersion, deliveredDesk.driveVersion);
  const deliveredTicket = deliveredDesk.tickets.find(({ id }) => id === ticketId);
  assert.equal(deliveredTicket.status, "Delivered");
  assert.deepEqual(deliveredTicket.lines, lines);
  assert.deepEqual(deliveredMediator.tickets, [deliveredTicket]);
  for (const { variantId, qty } of lines) {
    const before = readyDesk.stock[variantId];
    assert.deepEqual(deliveredDesk.stock[variantId], { ...before, delivered: before.delivered + qty });
  }
  return deliveredDesk;
}

test("Task 15: the two-household donor recommendation matches intake, packing, and delivery", async (t) => {
  const h = await setupLiveHarness(t, "task15-sweater");

  const deskPage = await fetch(`${h.base}/desk`);
  assert.equal(deskPage.status, 200);
  const deskHtml = await deskPage.text();
  assert.match(deskHtml, /\/work/);
  assert.match(deskHtml, /\/actions/);
  assert.equal(deskHtml.includes("sampleWork"), false);

  const before = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(before.tickets, []);
  const childSweater = "sweater-child-m";
  for (const [id, qty] of [["blanket", 2], ["socks", 1], ["shawl", 1], ["sweater-adult-m", 1], [childSweater, 0]]) {
    assert.deepEqual(before.stock[id], { received: qty, available: qty, delivered: 0 });
  }

  const lines = ["blanket", "socks", childSweater].map((variantId) => ({ variantId, qty: 1 }));
  const { ticketId: first } = await registerRehearsalRequest(h, h.eastPass, "east", lines);
  const { ticketId: second } = await registerRehearsalRequest(h, h.westPass, "west", [
    { variantId: "shawl", qty: 1 },
    { variantId: childSweater, qty: 1 },
  ]);
  const waiting = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(waiting.tickets.map(({ id, status }) => [id, status]), [[first, "Waiting"], [second, "Waiting"]]);

  const needs = await rehearsalNeeds(h);
  assert.deepEqual(await rehearsalNeeds(h), needs);
  assert.equal(needs.waitingCount, 2);
  const impact = Object.fromEntries(needs.variants.map(({ id, additionalKits }) => [id, additionalKits]));
  assert.equal(impact.blanket, 0);
  assert.equal(impact["sweater-adult-m"], 0);
  assert.equal(impact[childSweater], 1);

  await rehearsalAction(h, h.deskPass, "task15-intake", "confirmIntake", { variantId: childSweater, qty: 1 });
  const reserved = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(reserved.tickets.filter(({ status }) => status === "Reserved").length, impact[childSweater]);
  assert.deepEqual(reserved.tickets.map(({ id, status }) => [id, status]), [[first, "Reserved"], [second, "Waiting"]]);
  assert.deepEqual(reserved.tickets.find(({ id }) => id === first).lines, lines);
  assert.deepEqual(reserved.stock[childSweater], { received: 1, available: 0, delivered: 0 });
  for (const [id, qty] of [["blanket", 1], ["shawl", 1], ["sweater-adult-m", 1], ["socks", 0]]) {
    assert.equal(reserved.stock[id].available, qty, id);
  }

  const delivered = await finishRehearsalHandoff(h, reserved, first);
  assert.equal(delivered.tickets.find(({ id }) => id === second).status, "Waiting");
  const remaining = await rehearsalNeeds(h);
  assert.equal(remaining.waitingCount, 1);
  assert.equal(remaining.variants.find(({ id }) => id === childSweater).additionalKits, 1);
});

test("Task 15: a fresh drive carries a new muffler through all three role APIs", async (t) => {
  const h = await setupLiveHarness(t, "task15-muffler");
  const muffler = { name: "Muffler", size: "standard", unit: "piece" };
  const before = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(before.tickets, []);
  assert.ok(!before.catalog.some(({ name }) => name.toLowerCase() === "muffler"));

  const { variantId } = await rehearsalAction(h, h.deskPass, "task15-add-muffler", "addVariant", muffler);
  const added = await rehearsalWork(h, h.deskPass, "desk");
  const mediator = await rehearsalWork(h, h.eastPass, "mediator");
  for (const { catalog } of [added, mediator]) {
    assert.deepEqual(catalog.find(({ id }) => id === variantId), { id: variantId, ...muffler });
  }
  assert.deepEqual(added.stock[variantId], { received: 0, available: 0, delivered: 0 });

  const lines = [{ variantId, qty: 1 }];
  const { ticketId } = await registerRehearsalRequest(h, h.eastPass, "east", lines);
  const waiting = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(waiting.tickets.map(({ id, status }) => [id, status]), [[ticketId, "Waiting"]]);
  assert.deepEqual(waiting.tickets[0].lines, lines);
  const needs = await rehearsalNeeds(h);
  assert.equal(needs.waitingCount, 1);
  assert.deepEqual(needs.variants.find(({ id }) => id === variantId), { id: variantId, ...muffler, additionalKits: 1 });

  await rehearsalAction(h, h.deskPass, "task15-intake", "confirmIntake", { variantId, qty: 1 });
  const reserved = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(reserved.tickets.map(({ id, status }) => [id, status]), [[ticketId, "Reserved"]]);
  assert.deepEqual(reserved.tickets[0].lines, lines);
  assert.deepEqual(reserved.stock[variantId], { received: 1, available: 0, delivered: 0 });

  const delivered = await finishRehearsalHandoff(h, reserved, ticketId);
  assert.deepEqual(delivered.stock[variantId], { received: 1, available: 0, delivered: 1 });
  const remaining = await rehearsalNeeds(h);
  assert.equal(remaining.waitingCount, 0);
  assert.equal(remaining.variants.find(({ id }) => id === variantId).additionalKits, 0);
});

test("Task 16: the last unit survives a write conflict, rejected actions, and a return retry", { timeout: 10000 }, async (t) => {
  const docClient = createInMemoryDocClient();
  const send = docClient.send;
  const requestVersions = [];
  const bothRequestsReady = Promise.withResolvers();
  t.after(() => bothRequestsReady.resolve());

  // Make both mediator requests reach the transaction with the same starting version.
  docClient.send = async (command) => {
    const puts = command.input.TransactItems?.map(({ Put }) => Put);
    if (puts?.some(({ Item }) => Item.type === "registerRequest")) {
      const driveWrite = puts.find(({ Item }) => Item.sk === "DRIVE");
      requestVersions.push(driveWrite.ExpressionAttributeValues[":expectedVersion"]);
      if (requestVersions.length === 2) bothRequestsReady.resolve();
      await bothRequestsReady.promise;
    }
    return send(command);
  };

  const h = await setupLiveHarness(t, "task16-last-unit", docClient);
  const variantId = "sweater-adult-m";
  const lines = [{ variantId, qty: 1 }];
  const available = { received: 1, available: 1, delivered: 0 };
  const held = { ...available, available: 0 };
  const before = await rehearsalWork(h, h.deskPass, "desk");
  assert.deepEqual(before.tickets, []);
  assert.deepEqual(before.stock[variantId], available);

  const requests = await Promise.all([
    rehearsalAction(h, h.eastPass, "task16-request-east", "registerRequest", { pointId: "east", lines }),
    rehearsalAction(h, h.westPass, "task16-request-west", "registerRequest", { pointId: "west", lines }),
  ]);
  assert.deepEqual(requestVersions, [before.driveVersion, before.driveVersion, before.driveVersion + 1]);

  const afterRace = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(afterRace.driveVersion, before.driveVersion + 2);
  assert.deepEqual(afterRace.tickets.map(({ status }) => status).sort(), ["Reserved", "Waiting"]);
  assert.deepEqual(afterRace.tickets.map(({ id }) => id).sort(), requests.map(({ ticketId }) => ticketId).sort());
  assert.deepEqual(afterRace.stock[variantId], held);
  const reservedId = afterRace.tickets.find(({ status }) => status === "Reserved").id;
  const waitingId = afterRace.tickets.find(({ status }) => status === "Waiting").id;

  async function assertRejected(operationId, type, payload, expectedWork, message) {
    const { status, body } = await h.postAction(h.deskPass, operationId, type, payload);
    assert.equal(status, 409, operationId);
    assert.equal(body.error.code, "INVALID_TRANSITION", operationId);
    if (message) assert.match(body.error.message, message);
    assert.deepEqual(await rehearsalWork(h, h.deskPass, "desk"), expectedWork, operationId);
  }

  await assertRejected("task16-pack-waiting", "markPacked", { ticketId: waitingId }, afterRace);
  await assertRejected("task16-deliver-reserved", "recordDelivery", { ticketId: reservedId }, afterRace);
  await assertRejected("task16-return-reserved", "cancelTicket", { ticketId: reservedId }, afterRace, /full kit was counted back/);
  await rehearsalAction(h, h.deskPass, "task16-pack-first", "markPacked", { ticketId: reservedId });
  const ready = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(ready.driveVersion, afterRace.driveVersion + 1);
  assert.equal(ready.tickets.find(({ id }) => id === reservedId).status, "Ready");
  assert.deepEqual(ready.stock, afterRace.stock);
  const returnPayload = { ticketId: reservedId, returnCounted: true };
  await assertRejected("task16-return-uncounted", "cancelTicket", { ...returnPayload, returnCounted: false }, ready, /full kit was counted back/);

  const operationId = "task16-return-counted";
  const returned = await h.postAction(h.deskPass, operationId, "cancelTicket", returnPayload);
  assert.deepEqual(returned, {
    status: 200,
    body: { operationId, type: "cancelTicket", result: { ticketId: reservedId } },
  });
  const afterReturn = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(afterReturn.driveVersion, ready.driveVersion + 1);
  assert.equal(afterReturn.tickets.find(({ id }) => id === reservedId).status, "Cancelled");
  assert.equal(afterReturn.tickets.find(({ id }) => id === waitingId).status, "Reserved");
  assert.deepEqual(afterReturn.stock, ready.stock);
  assert.deepEqual(await h.postAction(h.deskPass, operationId, "cancelTicket", returnPayload), returned);
  assert.deepEqual(await rehearsalWork(h, h.deskPass, "desk"), afterReturn);

  await rehearsalAction(h, h.deskPass, "task16-pack-second", "markPacked", { ticketId: waitingId });
  const readyAfterReturn = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(readyAfterReturn.driveVersion, afterReturn.driveVersion + 1);
  assert.equal(readyAfterReturn.tickets.find(({ id }) => id === waitingId).status, "Ready");
  assert.deepEqual(readyAfterReturn.stock, afterReturn.stock);
  const { handoffCode } = requests.find(({ ticketId }) => ticketId === waitingId);
  await rehearsalAction(h, h.deskPass, "task16-deliver", "recordDelivery", { ticketId: waitingId, handoffCode });
  const delivered = await rehearsalWork(h, h.deskPass, "desk");
  assert.equal(delivered.driveVersion, readyAfterReturn.driveVersion + 1);
  assert.equal(delivered.tickets.find(({ id }) => id === waitingId).status, "Delivered");
  assert.deepEqual(delivered.stock[variantId], { received: 1, available: 0, delivered: 1 });
  for (const ticketId of [reservedId, waitingId]) {
    const terminalActions = {
      markPacked: { ticketId },
      recordDelivery: { ticketId },
      deliverPartial: { ticketId, lines },
      cancelTicket: { ticketId, returnCounted: true },
    };
    for (const [type, payload] of Object.entries(terminalActions)) {
      await assertRejected(`task16-terminal-${ticketId}-${type}`, type, payload, delivered);
    }
  }
  const stored = await h.readDriveRecord();
  assert.equal(stored.version, delivered.driveVersion);
  assert.deepEqual(stored.stock, delivered.stock);
  assert.deepEqual(stored.tickets, delivered.tickets);
});

test("end-to-end return rehearsal restores stock, reallocates B, and replays return idempotently", async (t) => {
  const h = await setupLiveHarness(t);

  await h.postAction(h.eastPass, "ret-reg-a", "registerRequest", {
    pointId: "east",
    lines: [
      { variantId: "blanket", qty: 1 },
      { variantId: "socks", qty: 1 },
      { variantId: "sweater-child-m", qty: 1 },
    ],
  });
  await h.postAction(h.westPass, "ret-reg-b", "registerRequest", {
    pointId: "west",
    lines: [
      { variantId: "shawl", qty: 1 },
      { variantId: "sweater-child-m", qty: 1 },
    ],
  });
  await h.postAction(h.deskPass, "ret-intake", "confirmIntake", { variantId: "sweater-child-m", qty: 1 });
  await h.postAction(h.deskPass, "ret-pack", "markPacked", { ticketId: "RQ-001" });

  // Uncounted return is rejected.
  const rejected = await h.postAction(h.deskPass, "ret-bad-cancel", "cancelTicket", {
    ticketId: "RQ-001",
    returnCounted: false,
  });
  assert.equal(rejected.status, 409);

  // Accounted-for return cancels RQ-001 and reallocates child-M sweater + shawl to RQ-002.
  const returned = await h.postAction(h.deskPass, "ret-cancel-a", "cancelTicket", {
    ticketId: "RQ-001",
    returnCounted: true,
  });
  assert.equal(returned.status, 200);

  const replayed = await h.postAction(h.deskPass, "ret-cancel-a", "cancelTicket", {
    ticketId: "RQ-001",
    returnCounted: true,
  });
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.body, returned.body);

  const deskWork = (await h.getWork(h.deskPass)).body;
  assertStockInvariant(deskWork);
  assert.equal(deskWork.tickets.find((x) => x.id === "RQ-001").status, "Cancelled");
  assert.equal(deskWork.tickets.find((x) => x.id === "RQ-002").status, "Reserved");
  assert.equal(deskWork.stock.blanket.available, 2);
  assert.equal(deskWork.stock.socks.available, 1);
  assert.equal(deskWork.stock.shawl.available, 0);
  assert.equal(deskWork.stock["sweater-child-m"].available, 0);

  const needsAfterReturn = (await h.getNeeds()).body;
  assert.equal(needsAfterReturn.waitingCount, 0);
  assert.deepEqual(needsAfterReturn.nearestGap, []);

  // Direct domain call rejects mediator actor with 403.
  assert.throws(
    () => applyDeskAction(deskWork, { id: "mediator-east", role: "mediator" }, "confirmIntake", { variantId: "blanket", qty: 1 }),
    (err) => err.status === 403 && err.code === "FORBIDDEN",
  );
});

test("real-time relay, donor pledges, household history mapping, and 6-way concurrent race handling", async (t) => {
  const h = await setupLiveHarness(t);

  // Connect SSE listener before mutations.
  const abort = new AbortController();
  t.after(() => abort.abort());
  const sseRes = await fetch(`${h.base}/events`, { signal: abort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(firstChunk, /event: connected/);

  // Public donor submits soft pledge -> updates /relay and broadcasts SSE.
  const pledgeRes = await fetch(`${h.base}/pledges`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variantId: "sweater-child-m", qty: 1, etaLabel: "Today 5 PM" }),
  });
  assert.equal(pledgeRes.status, 201);
  const pledge = await pledgeRes.json();

  const sseEventChunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(sseEventChunk, /event: drive-updated/);
  await reader.cancel();
  abort.abort();

  const relay1 = await (await fetch(`${h.base}/relay`)).json();
  assert.equal(relay1.pledges.length, 1);
  assert.equal(relay1.pledges[0].id, pledge.pledgeId);

  // Register household HH-001 and link a request, then clear pledge from desk.
  const hhRes = await h.postAction(h.eastPass, "race-hh-1", "registerHousehold", {
    alias: "Family Kaur-2",
    area: "East Gate",
    membersCount: 3,
    childrenCount: 1,
    notes: "Needs child-M sweater",
  });
  assert.equal(hhRes.status, 200);

  const req1 = await h.postAction(h.eastPass, "race-req-1", "registerRequest", {
    pointId: "east",
    householdId: "HH-001",
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
  });
  assert.equal(req1.status, 200);
  assert.match(req1.body.result.handoffCode, /^[A-Z0-9]{4}$/);

  // 6 concurrent operations via Promise.all:
  // - Two intake confirmations (1 child-M sweater + 1 gloves)
  // - Two mediator actions (west household + west request)
  // - One clearPledge
  // - One duplicate registerRequest replay (same operationId)
  const concurrent = await Promise.all([
    h.postAction(h.deskPass, "conc-intake-1", "confirmIntake", { variantId: "sweater-child-m", qty: 1 }),
    h.postAction(h.deskPass, "conc-intake-2", "confirmIntake", { variantId: "gloves", qty: 2 }),
    h.postAction(h.westPass, "conc-hh-west", "registerHousehold", {
      alias: "Family Begum-7",
      area: "West Gate",
      membersCount: 5,
      childrenCount: 2,
    }),
    h.postAction(h.westPass, "conc-req-west", "registerRequest", {
      pointId: "west",
      lines: [{ variantId: "shawl", qty: 1 }],
    }),
    h.postAction(h.deskPass, "conc-clear-pledge", "clearPledge", { pledgeId: pledge.pledgeId }),
    h.postAction(h.eastPass, "race-req-1", "registerRequest", {
      pointId: "east",
      householdId: "HH-001",
      lines: [{ variantId: "blanket", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
    }),
  ]);

  assert.ok(concurrent.every((res) => res.status === 200));

  // Two desk operators race to mark RQ-001 packed simultaneously: exactly one 200 and one 409.
  const packRace = await Promise.all([
    h.postAction(h.deskPass, "pack-race-a", "markPacked", { ticketId: "RQ-001" }),
    h.postAction(h.deskPass, "pack-race-b", "markPacked", { ticketId: "RQ-001" }),
  ]);
  const packStatuses = packRace.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(packStatuses, [200, 409]);

  const deskFinal = (await h.getWork(h.deskPass)).body;
  assertStockInvariant(deskFinal);
  assert.equal(deskFinal.households.length, 2);
  assert.equal(deskFinal.tickets.find((x) => x.id === "RQ-001").status, "Ready");
  assert.equal(deskFinal.tickets.find((x) => x.id === "RQ-002").status, "Reserved");
  assert.equal(deskFinal.pledges[0].status, "Cleared");

  // Deliver RQ-001 using its handoffCode, then confirm west mediator gets anonymized HH-001 history without east's private ticket.
  const deliverRes = await h.postAction(h.deskPass, "race-deliv-1", "recordDelivery", {
    ticketId: "RQ-001",
    handoffCode: req1.body.result.handoffCode,
  });
  assert.equal(deliverRes.status, 200);

  const westWork = (await h.getWork(h.westPass)).body;
  assert.equal(westWork.households.length, 2);
  assert.equal(westWork.householdSummaries["HH-001"].deliveredCount, 1);
  assert.deepEqual(westWork.tickets.map((x) => x.id), ["RQ-002"]);

  const pulse = await (await fetch(`${h.base}/pulse`)).json();
  assert.equal(pulse.version, deskFinal.driveVersion + 1);
  assert.equal(pulse.waitingCount, 0);
});

test("multi-NGO SSE room isolation, security headers, HPP guard, and Admin live workflow", async (t) => {
  const h = await setupLiveHarness(t);

  // Register and approve a second verified NGO drive.
  const ngoApply = await fetch(`${h.base}/drives/apply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      orgName: "North Shelter Trust",
      registrationId: "UP/2026/44120",
      verifiedByAuthority: "State Charity Commissioner",
      coordinatorName: "Farhan Khan",
      contactHint: "9810011223",
      dropOffLabel: "North Civic Center",
      dropOffAddress: "Gate 1, Ring Road",
      meetingPoints: ["Bus Stand", "Railway Bridge"],
    }),
  });
  assert.equal(ngoApply.status, 201);
  const { driveId: ngoB } = await ngoApply.json();

  const approveRes = await fetch(`${h.base}/admin/drives/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${h.adminPass}`, "content-type": "application/json" },
    body: JSON.stringify({ driveId: ngoB, decision: "approve" }),
  });
  const approvedNgoB = await approveRes.json();
  assert.equal(approveRes.status, 200);

  // Security headers + HPP rejection checks.
  const healthRes = await fetch(`${h.base}/health`);
  assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
  assert.ok(healthRes.headers.get("content-security-policy")?.includes("default-src 'self'"));
  assert.equal((await fetch(`${h.base}/needs?drive=winter-demo&drive=${ngoB}`)).status, 400);
  assert.equal((await fetch(`${h.base}/needs?drive=../etc/passwd`)).status, 400);

  // Open SSE stream for NGO A (winter-demo) and trigger actions on NGO B first, then NGO A.
  const abort = new AbortController();
  const sseRes = await fetch(`${h.base}/events?drive=winter-demo`, { signal: abort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  t.after(async () => {
    try { await reader.cancel(); } catch {}
    abort.abort();
  });

  const firstChunk = decoder.decode((await reader.read()).value);
  assert.match(firstChunk, /"driveId":"winter-demo"/);

  // Update NGO B (must NOT leak onto winter-demo's SSE stream).
  const ngoBIntake = await h.postAction(approvedNgoB.pass, "ngob-intake-1", "confirmIntake", {
    variantId: "blanket",
    qty: 2,
  });
  assert.equal(ngoBIntake.status, 200);

  // Trigger an event on winter-demo; verify the next event on winter-demo belongs strictly to winter-demo.
  const winterPledge = await fetch(`${h.base}/pledges?drive=winter-demo`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variantId: "shawl", qty: 1, etaLabel: "4 PM" }),
  });
  assert.equal(winterPledge.status, 201);

  const eventChunk = decoder.decode((await reader.read()).value);
  assert.match(eventChunk, /"driveId":"winter-demo"/);
  assert.doesNotMatch(eventChunk, new RegExp(ngoB));
  assert.doesNotMatch(eventChunk, /ngob-intake-1/);
});

test("partial item handoff resolves waiting deadlock and bulk batch intake + pledge allocate multiple kits", async (t) => {
  const h = await setupLiveHarness(t);

  // Household HH-001 requests Blanket + Socks + Jacket (adult-M).
  await h.postAction(h.eastPass, "p-hh-1", "registerHousehold", {
    alias: "Kamla Devi",
    area: "Kashmere Gate",
    membersCount: 4,
    childrenCount: 2,
  });
  const r1 = await h.postAction(h.eastPass, "p-req-1", "registerRequest", {
    pointId: "east",
    householdId: "HH-001",
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "socks", qty: 1 }, { variantId: "jacket-adult-m", qty: 1 }],
  });
  assert.equal(r1.status, 200);

  // Blanket & Socks are in stock, Jacket is 0 -> Waiting.
  // Desk delivers Blanket + Socks immediately as partial handoff; Jacket remains Waiting.
  const partialRes = await h.postAction(h.deskPass, "p-partial-1", "deliverPartial", {
    ticketId: "RQ-001",
    handoffCode: r1.body.result.handoffCode,
    lines: [{ variantId: "blanket", qty: 1 }, { variantId: "socks", qty: 1 }],
  });
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.body.result.status, "Waiting");

  // Donor pledges bulk 50 units; mediator household summary reflects partial delivery immediately.
  const bulkPledge = await fetch(`${h.base}/pledges`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variantId: "jacket-adult-m", qty: 50, etaLabel: "Rotary Truckload 6 PM" }),
  });
  assert.equal(bulkPledge.status, 201);

  const medBefore = (await h.getWork(h.eastPass)).body;
  assert.match(medBefore.householdSummaries["HH-001"].recentItems.join(","), /\[partial\]/);

  // Desk logs second Waiting request then records batch truckload intake -> reserves BOTH tickets immediately!
  await h.postAction(h.westPass, "p-req-2", "registerRequest", {
    pointId: "west",
    lines: [{ variantId: "jacket-adult-m", qty: 2 }],
  });
  const batchRes = await h.postAction(h.deskPass, "p-batch-1", "confirmBatchIntake", {
    lines: [{ variantId: "jacket-adult-m", qty: 10 }, { variantId: "blanket", qty: 20 }],
  });
  assert.equal(batchRes.status, 200);

  const deskFinal = (await h.getWork(h.deskPass)).body;
  assertStockInvariant(deskFinal);
  assert.equal(deskFinal.tickets.find((x) => x.id === "RQ-001").status, "Reserved");
  assert.equal(deskFinal.tickets.find((x) => x.id === "RQ-002").status, "Reserved");

  // Desk runs a CSR-funded walk-in Mass Camp Drive alongside the household tickets (no handoffCode needed).
  const massRes = await h.postAction(h.deskPass, "p-mass-1", "recordMassDistribution", {
    location: "AIIMS Flyover Open Camp",
    sponsorNote: "Rotary CSR Grant",
    source: "funded_procurement",
    recipientsCount: 35,
    lines: [{ variantId: "blanket", qty: 35 }, { variantId: "gloves", qty: 25 }],
  });
  assert.equal(massRes.status, 200);
  assert.equal(massRes.body.result.campId, "CMP-001");

  const deskAfterMass = (await h.getWork(h.deskPass)).body;
  assertStockInvariant(deskAfterMass);
  assert.equal(deskAfterMass.massDrives.length, 1);
  const relay = await (await fetch(`${h.base}/relay`)).json();
  assert.equal(relay.stats.massDrivesCount, 1);
  assert.equal(relay.stats.massUnitsDelivered, 60);
});

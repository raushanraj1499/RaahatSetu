import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../src/app.js";
import { createDemoDrive } from "../demo/fixture.js";

test("the starter exposes three screens and protects the operator routes", async (t) => {
  // These doubles test routing only. No real credentials, AWS requests or writes.
  const commands = [];
  const actor = { id: "test-mediator", role: "mediator", driveId: "test-drive" };
  const services = {
    async authenticate(pass) { return pass === "test-pass" ? actor : null; },
    async readWork(operator) { return { role: operator.role, tickets: [] }; },
    async commitAction(command) {
      commands.push(command);
      return { operationId: command.operationId, type: command.type, result: { ticketId: "RQ-001" } };
    },
  };
  const server = createApp(services).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = { authorization: "Bearer test-pass" };
  for (const path of ["/", "/donor", "/mediator", "/desk"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /text\/html/);
    await response.text();
  }
  assert.deepEqual(await (await fetch(base + "/health")).json(), { service: "raahatsetu", status: "up" });
  assert.equal((await fetch(base + "/work")).status, 401);
  assert.equal((await fetch(base + "/work", { headers: { authorization: "Bearer invalid" } })).status, 401);
  assert.equal((await fetch(base + "/work", { headers: auth })).status, 200);
  const post = (type, payload = {}) => fetch(base + "/actions", {
    method: "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ operationId: "test-op", type, payload, role: "desk" }),
  });
  assert.equal((await post("confirmIntake")).status, 403);
  assert.equal((await post("unknown")).status, 400);
  assert.equal((await post("registerRequest", [])).status, 400);
  assert.equal(commands.length, 0);
  const receipt = await post("registerRequest", { pointId: "east", lines: [{ variantId: "blanket", qty: 1 }] });
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json()).operationId, "test-op");
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].actor, actor);
});

test("the fixture contains both waiting households and isolates each run", () => {
  const drive = createDemoDrive();
  assert.deepEqual(drive.tickets.map(({ id, status }) => [id, status]), [["RQ-001", "Waiting"], ["RQ-002", "Waiting"]]);
  assert.equal(drive.stock["sweater-adult-m"].available, 1);
  assert.equal(drive.stock["sweater-child-m"].available, 0);
  drive.tickets[0].lines[0].qty = 99;
  drive.stock.blanket.available = 0;
  assert.equal(createDemoDrive().tickets[0].lines[0].qty, 1);
  assert.equal(createDemoDrive().stock.blanket.available, 2);
});

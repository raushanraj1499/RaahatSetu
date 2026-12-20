import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { ApiError } from "../src/contracts.js";
import { createPlatform, hashPass } from "../src/platform.js";
import { seedDrive } from "../src/seed.js";

function keyOf(key) {
  return `${key.pk}\u0000${key.sk}`;
}

function createInMemoryDocClient() {
  const store = new Map();
  let beforeTransact = null;

  function transactionCanceled(reasons) {
    const err = new Error("Transaction cancelled");
    err.name = "TransactionCanceledException";
    err.CancellationReasons = reasons;
    return err;
  }

  return {
    store,
    setBeforeTransact(hook) {
      beforeTransact = hook;
    },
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

      if (name === "QueryCommand") {
        const pk = input.ExpressionAttributeValues?.[":pk"];
        const prefix = input.ExpressionAttributeValues?.[":prefix"] || "";
        const items = [];
        for (const item of store.values()) {
          if (item.pk === pk && item.sk.startsWith(prefix)) {
            items.push(structuredClone(item));
          }
        }
        return { Items: items };
      }

      if (name === "ScanCommand") {
        const entityType = input.ExpressionAttributeValues?.[":entityType"];
        const driveId = input.ExpressionAttributeValues?.[":driveId"];
        const items = [];
        for (const item of store.values()) {
          if (item.entityType === entityType && item.driveId === driveId) {
            items.push(structuredClone(item));
          }
        }
        return { Items: items };
      }

      if (name === "BatchWriteCommand") {
        for (const reqs of Object.values(input.RequestItems || {})) {
          for (const req of reqs) {
            if (req.DeleteRequest?.Key) {
              store.delete(keyOf(req.DeleteRequest.Key));
            }
          }
        }
        return { UnprocessedItems: {} };
      }

      if (name === "TransactWriteCommand") {
        if (beforeTransact) {
          await beforeTransact(input);
        }
        const reasons = [];
        let failed = false;

        for (const entry of input.TransactItems || []) {
          const put = entry.Put;
          const k = keyOf({ pk: put.Item.pk, sk: put.Item.sk });
          const existing = store.get(k);

          if (put.ConditionExpression === "attribute_exists(pk) AND #version = :expectedVersion") {
            const expected = put.ExpressionAttributeValues[":expectedVersion"];
            if (!existing || existing.version !== expected) {
              reasons.push({ Code: "ConditionalCheckFailed" });
              failed = true;
              continue;
            }
          } else if (put.ConditionExpression === "attribute_not_exists(pk)") {
            if (existing) {
              reasons.push({ Code: "ConditionalCheckFailed" });
              failed = true;
              continue;
            }
          }
          reasons.push({ Code: "None" });
        }

        if (failed) {
          throw transactionCanceled(reasons);
        }

        for (const entry of input.TransactItems || []) {
          const put = entry.Put;
          store.set(keyOf({ pk: put.Item.pk, sk: put.Item.sk }), structuredClone(put.Item));
        }
        return {};
      }

      throw new Error(`Unsupported command in test double: ${name}`);
    },
  };
}

test("seed creates private pass digests and role-scoped reads isolate mediator tickets", async (t) => {
  const docClient = createInMemoryDocClient();
  const tempDir = mkdtempSync(join(tmpdir(), "raahatsetu-seed-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const passesPath = join(tempDir, "local-passes.json");

  const summary = await seedDrive({
    docClient,
    tableName: "test-table",
    driveId: "winter-demo",
    withTickets: true,
    passesOutPath: passesPath,
  });

  assert.equal(summary.variantCount, 7);
  assert.equal(summary.ticketCount, 2);

  const savedPasses = JSON.parse(readFileSync(passesPath, "utf8"));
  const deskPass = savedPasses.operators["desk-1"].pass;
  const eastPass = savedPasses.operators["mediator-east"].pass;
  const westPass = savedPasses.operators["mediator-west"].pass;

  // Plaintext passes are never stored in DynamoDB items.
  for (const item of docClient.store.values()) {
    assert.equal(JSON.stringify(item).includes(deskPass), false);
    assert.equal(JSON.stringify(item).includes(eastPass), false);
    assert.equal(JSON.stringify(item).includes(westPass), false);
  }
  assert.ok(docClient.store.has(keyOf({ pk: `PASS#${hashPass(deskPass)}`, sk: "PASS" })));

  const svc = createPlatform({ docClient, tableName: "test-table", driveId: "winter-demo" });
  assert.equal(await svc.authenticate(""), null);
  assert.equal(await svc.authenticate("wrong-pass"), null);

  const deskActor = await svc.authenticate(deskPass);
  const eastActor = await svc.authenticate(eastPass);
  const westActor = await svc.authenticate(westPass);

  assert.deepEqual(deskActor, { id: "desk-1", role: "desk", driveId: "winter-demo" });
  assert.deepEqual(eastActor, { id: "mediator-east", role: "mediator", driveId: "winter-demo" });
  assert.deepEqual(westActor, { id: "mediator-west", role: "mediator", driveId: "winter-demo" });

  const deskWork = await svc.readWork(deskActor);
  assert.equal(deskWork.role, "desk");
  assert.equal(deskWork.tickets.length, 2);
  assert.equal(deskWork.stock.blanket.available, 2);

  const eastWork = await svc.readWork(eastActor);
  assert.equal(eastWork.role, "mediator");
  assert.equal(Object.hasOwn(eastWork, "stock"), false);
  assert.deepEqual(eastWork.tickets.map((ticket) => ticket.id), ["RQ-001"]);

  const westWork = await svc.readWork(westActor);
  assert.equal(Object.hasOwn(westWork, "stock"), false);
  assert.deepEqual(westWork.tickets.map((ticket) => ticket.id), ["RQ-002"]);

  const publicDrive = await svc.readPublicDrive();
  assert.equal(publicDrive.id, "winter-demo");
  assert.equal(publicDrive.tickets.length, 2);
});

test("repeated operation replays saved receipt and rejects payload mismatch with 409", async (t) => {
  const docClient = createInMemoryDocClient();
  const tempDir = mkdtempSync(join(tmpdir(), "raahatsetu-replay-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const passesPath = join(tempDir, "local-passes.json");

  await seedDrive({
    docClient,
    tableName: "test-table",
    driveId: "winter-demo",
    withTickets: false,
    passesOutPath: passesPath,
  });

  const savedPasses = JSON.parse(readFileSync(passesPath, "utf8"));
  const deskPass = savedPasses.operators["desk-1"].pass;
  const svc = createPlatform({ docClient, tableName: "test-table", driveId: "winter-demo" });
  const deskActor = await svc.authenticate(deskPass);

  let transitionCalls = 0;
  function syntheticIntake(draft, command) {
    transitionCalls += 1;
    const { variantId, qty } = command.payload;
    draft.stock[variantId].received += qty;
    draft.stock[variantId].available += qty;
    return { variantId };
  }

  const first = await svc.commitAction(
    {
      actor: deskActor,
      operationId: "op-intake-1",
      type: "confirmIntake",
      payload: { variantId: "sweater-child-m", qty: 1 },
    },
    syntheticIntake,
  );
  assert.deepEqual(first, {
    operationId: "op-intake-1",
    type: "confirmIntake",
    result: { variantId: "sweater-child-m" },
  });
  assert.equal(transitionCalls, 1);

  // Repeat with reordered keys in payload: must replay saved receipt without re-running transition.
  const replay = await svc.commitAction(
    {
      actor: deskActor,
      operationId: "op-intake-1",
      type: "confirmIntake",
      payload: { qty: 1, variantId: "sweater-child-m" },
    },
    syntheticIntake,
  );
  assert.deepEqual(replay, first);
  assert.equal(transitionCalls, 1);

  const driveAfterReplay = await svc.readPublicDrive();
  assert.equal(driveAfterReplay.version, 1);
  assert.equal(driveAfterReplay.stock["sweater-child-m"].available, 1);

  // Reusing the same operationId with a different payload must throw 409 CONFLICT.
  await assert.rejects(
    () =>
      svc.commitAction(
        {
          actor: deskActor,
          operationId: "op-intake-1",
          type: "confirmIntake",
          payload: { variantId: "sweater-child-m", qty: 2 },
        },
        syntheticIntake,
      ),
    (err) => err instanceof ApiError && err.status === 409 && err.code === "OPERATION_CONFLICT",
  );

  // Different action type with same operationId must also throw 409.
  await assert.rejects(
    () =>
      svc.commitAction(
        {
          actor: deskActor,
          operationId: "op-intake-1",
          type: "addVariant",
          payload: { variantId: "sweater-child-m", qty: 1 },
        },
        syntheticIntake,
      ),
    (err) => err instanceof ApiError && err.status === 409,
  );

  assert.equal(transitionCalls, 1);

  // Verify HTTP endpoint preserves pass verification and role-scoped /work read.
  const app = createApp(svc);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  const workRes = await fetch(`${base}/work`, {
    headers: { authorization: `Bearer ${deskPass}` },
  });
  assert.equal(workRes.status, 200);
  const workBody = await workRes.json();
  assert.equal(workBody.stock["sweater-child-m"].available, 1);
});

test("conflicting concurrent write reloads fresh drive, retries, and returns 503 if conflict persists", async (t) => {
  const docClient = createInMemoryDocClient();
  const tempDir = mkdtempSync(join(tmpdir(), "raahatsetu-conflict-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const passesPath = join(tempDir, "local-passes.json");

  await seedDrive({
    docClient,
    tableName: "test-table",
    driveId: "winter-demo",
    withTickets: false,
    passesOutPath: passesPath,
  });

  const savedPasses = JSON.parse(readFileSync(passesPath, "utf8"));
  const eastPass = savedPasses.operators["mediator-east"].pass;
  const westPass = savedPasses.operators["mediator-west"].pass;

  const svc = createPlatform({
    docClient,
    tableName: "test-table",
    driveId: "winter-demo",
    maxRetries: 2,
    sleep: async () => {},
  });
  const eastActor = await svc.authenticate(eastPass);
  const westActor = await svc.authenticate(westPass);

  function syntheticRegister(draft, command) {
    const sequence = draft.tickets.length + 1;
    const id = `RQ-${String(sequence).padStart(3, "0")}`;
    draft.tickets.push({
      id,
      sequence,
      mediatorId: command.actor.id,
      pointId: command.payload.pointId,
      status: "Waiting",
      lines: command.payload.lines,
    });
    return { ticketId: id };
  }

  // Inject one concurrent commit by westActor right before eastActor's first TransactWriteCommand.
  let injected = false;
  docClient.setBeforeTransact(async () => {
    if (injected) return;
    injected = true;
    docClient.setBeforeTransact(null);
    await svc.commitAction(
      {
        actor: westActor,
        operationId: "west-op-1",
        type: "registerRequest",
        payload: { pointId: "west", lines: [{ variantId: "shawl", qty: 1 }] },
      },
      syntheticRegister,
    );
  });

  const eastReceipt = await svc.commitAction(
    {
      actor: eastActor,
      operationId: "east-op-1",
      type: "registerRequest",
      payload: { pointId: "east", lines: [{ variantId: "blanket", qty: 1 }] },
    },
    syntheticRegister,
  );

  assert.deepEqual(eastReceipt, {
    operationId: "east-op-1",
    type: "registerRequest",
    result: { ticketId: "RQ-002" },
  });

  const finalDrive = await svc.readPublicDrive();
  assert.equal(finalDrive.version, 2);
  assert.deepEqual(
    finalDrive.tickets.map((ticket) => [ticket.id, ticket.mediatorId]),
    [
      ["RQ-001", "mediator-west"],
      ["RQ-002", "mediator-east"],
    ],
  );

  // Persistent concurrent collisions past maxRetries must return retryable 503.
  docClient.setBeforeTransact(async () => {
    const key = keyOf({ pk: "DRIVE#winter-demo", sk: "DRIVE" });
    const current = docClient.store.get(key);
    docClient.store.set(key, { ...current, version: current.version + 1 });
  });

  await assert.rejects(
    () =>
      svc.commitAction(
        {
          actor: eastActor,
          operationId: "east-op-2",
          type: "registerRequest",
          payload: { pointId: "east", lines: [{ variantId: "blanket", qty: 1 }] },
        },
        syntheticRegister,
      ),
    (err) => err instanceof ApiError && err.status === 503 && err.code === "WRITE_CONFLICT",
  );
  docClient.setBeforeTransact(null);

  // No receipt should exist for the failed east-op-2.
  assert.equal(
    docClient.store.has(keyOf({ pk: "DRIVE#winter-demo", sk: "RECEIPT#mediator-east#east-op-2" })),
    false,
  );
});

test("mediator registration, desk approval, instant suspension, reactivation, and pass rotation", async (t) => {
  const docClient = createInMemoryDocClient();
  const tempDir = mkdtempSync(join(tmpdir(), "raahatsetu-verify-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const passesPath = join(tempDir, "local-passes.json");

  await seedDrive({
    docClient,
    tableName: "test-table",
    driveId: "winter-demo",
    withTickets: false,
    passesOutPath: passesPath,
  });

  const savedPasses = JSON.parse(readFileSync(passesPath, "utf8"));
  const deskPass = savedPasses.operators["desk-1"].pass;
  const eastPass = savedPasses.operators["mediator-east"].pass;

  const svc = createPlatform({ docClient, tableName: "test-table", driveId: "winter-demo", sleep: async () => {} });
  const app = createApp(svc);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Field volunteer applies for mediator verification.
  const applyRes = await fetch(`${base}/apply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Asha Volunteer",
      orgName: "Ward 4 Relief",
      pointId: "east",
      contactHint: "****4821",
      note: "Covering 8 families near railway crossing",
    }),
  });
  assert.equal(applyRes.status, 201);
  const applied = await applyRes.json();
  assert.equal(applied.status, "Pending");

  // Non-desk role cannot approve/manage operators.
  const forbiddenRes = await fetch(`${base}/operators/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${eastPass}`, "content-type": "application/json" },
    body: JSON.stringify({ actorId: applied.applicationId, decision: "approve" }),
  });
  assert.equal(forbiddenRes.status, 403);

  // 2. Desk views pending application and approves, receiving one-time pass.
  const deskWork = await (await fetch(`${base}/work`, { headers: { authorization: `Bearer ${deskPass}` } })).json();
  assert.ok(deskWork.operators.some((op) => op.actorId === applied.applicationId && op.status === "Pending"));

  const approveRes = await fetch(`${base}/operators/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${deskPass}`, "content-type": "application/json" },
    body: JSON.stringify({ actorId: applied.applicationId, decision: "approve" }),
  });
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.equal(approved.status, "Verified");
  assert.ok(typeof approved.pass === "string" && approved.pass.length >= 16);

  // Plaintext pass is never stored anywhere in DynamoDB.
  for (const item of docClient.store.values()) {
    assert.equal(JSON.stringify(item).includes(approved.pass), false);
  }

  // New mediator authenticates immediately.
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${approved.pass}` } })).status, 200);

  // 3. Suspend locks pass out immediately -> 401.
  const suspendRes = await fetch(`${base}/operators/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${deskPass}`, "content-type": "application/json" },
    body: JSON.stringify({ actorId: applied.applicationId, decision: "suspend" }),
  });
  assert.equal(suspendRes.status, 200);
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${approved.pass}` } })).status, 401);

  // 4. Reactivate restores access -> 200.
  await fetch(`${base}/operators/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${deskPass}`, "content-type": "application/json" },
    body: JSON.stringify({ actorId: applied.applicationId, decision: "reactivate" }),
  });
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${approved.pass}` } })).status, 200);

  // 5. Rotate revokes old pass and activates new pass.
  const rotateRes = await fetch(`${base}/operators/decision`, {
    method: "POST",
    headers: { authorization: `Bearer ${deskPass}`, "content-type": "application/json" },
    body: JSON.stringify({ actorId: applied.applicationId, decision: "rotate" }),
  });
  const rotated = await rotateRes.json();
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${approved.pass}` } })).status, 401);
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${rotated.pass}` } })).status, 200);
});

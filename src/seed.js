import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { createDemoDrive } from "../demo/fixture.js";
import { defaultNgoProfile } from "./contracts.js";
import {
  createDynamoDocumentClient,
  DEFAULT_DRIVE_ID,
  DEFAULT_REGION,
  DEFAULT_TABLE_NAME,
  hashPass,
} from "./platform.js";

const DEFAULT_PASSES_PATH = "local-passes.json";

export const DEFAULT_OPERATORS = Object.freeze([
  { actorId: "desk-1", role: "desk", label: "NGO desk", orgName: "RaahatSetu Core Desk", pointId: "" },
  { actorId: "mediator-east", role: "mediator", label: "East gate mediator", orgName: "East Gate Relief Desk", pointId: "east" },
  { actorId: "mediator-west", role: "mediator", label: "West gate mediator", orgName: "West Gate Relief Desk", pointId: "west" },
]);

function generatePass() {
  return randomBytes(18).toString("base64url");
}

async function deleteKeysInChunks(docClient, tableName, keys) {
  for (let i = 0; i < keys.length; i += 25) {
    const chunk = keys.slice(i, i + 25);
    let requestItems = {
      [tableName]: chunk.map((Key) => ({ DeleteRequest: { Key } })),
    };
    while (requestItems[tableName]?.length > 0) {
      const response = await docClient.send(
        new BatchWriteCommand({ RequestItems: requestItems }),
      );
      requestItems = response.UnprocessedItems || {};
    }
  }
}

async function clearDrivePrefixedItems(docClient, tableName, driveId, prefix) {
  const keys = [];
  let exclusiveStartKey;
  do {
    const response = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `DRIVE#${driveId}`,
          ":prefix": prefix,
        },
        ProjectionExpression: "pk, sk",
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of response.Items || []) {
      keys.push({ pk: item.pk, sk: item.sk });
    }
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);

  await deleteKeysInChunks(docClient, tableName, keys);
  return keys.length;
}

async function clearDrivePasses(docClient, tableName, driveId) {
  const keys = [];
  let exclusiveStartKey;
  do {
    const response = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "entityType = :entityType AND driveId = :driveId",
        ExpressionAttributeValues: {
          ":entityType": "PASS",
          ":driveId": driveId,
        },
        ProjectionExpression: "pk, sk",
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of response.Items || []) {
      keys.push({ pk: item.pk, sk: item.sk });
    }
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);

  await deleteKeysInChunks(docClient, tableName, keys);
  return keys.length;
}

function loadExistingPasses(passesFilePath, driveId) {
  if (!existsSync(passesFilePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(passesFilePath, "utf8"));
    if (parsed?.driveId !== driveId || !parsed.operators) return null;
    const valid = DEFAULT_OPERATORS.every(
      (op) => typeof parsed.operators[op.actorId]?.pass === "string" && parsed.operators[op.actorId].pass.length > 0,
    );
    return valid ? parsed.operators : null;
  } catch {
    return null;
  }
}

export async function seedDrive(options = {}) {
  const tableName = options.tableName || process.env.RAAHATSETU_TABLE || DEFAULT_TABLE_NAME;
  const driveId = options.driveId || process.env.RAAHATSETU_DRIVE_ID || DEFAULT_DRIVE_ID;
  const region = options.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || DEFAULT_REGION;
  const withTickets = Boolean(options.withTickets);
  const reusePasses = Boolean(options.reusePasses);
  const passesOutPath = resolve(options.passesOutPath || DEFAULT_PASSES_PATH);

  let ownedRawClient = null;
  let docClient = options.docClient;
  if (!docClient) {
    const created = createDynamoDocumentClient({ region, profile: options.profile });
    ownedRawClient = created.rawClient;
    docClient = created.docClient;
  }

  try {
    const baseDrive = createDemoDrive();
    baseDrive.id = driveId;
    baseDrive.version = 0;
    baseDrive.ngoProfile = defaultNgoProfile();
    baseDrive.households = [];
    baseDrive.pledges = [];
    baseDrive.activity = [];
    if (!withTickets) {
      baseDrive.tickets = [];
    }

    const clearedReceipts = await clearDrivePrefixedItems(docClient, tableName, driveId, "RECEIPT#");
    await clearDrivePrefixedItems(docClient, tableName, driveId, "OP#");
    const clearedPasses = await clearDrivePasses(docClient, tableName, driveId);

    const existingOperators = reusePasses ? loadExistingPasses(passesOutPath, driveId) : null;
    const operators = {};
    const now = new Date().toISOString();

    for (const op of DEFAULT_OPERATORS) {
      const pass = existingOperators ? existingOperators[op.actorId].pass : generatePass();
      const digest = hashPass(pass, options.pepper);
      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `PASS#${digest}`,
            sk: "PASS",
            entityType: "PASS",
            actorId: op.actorId,
            role: op.role,
            driveId,
            label: op.label,
            active: true,
            updatedAt: now,
          },
        }),
      );
      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `DRIVE#${driveId}`,
            sk: `OP#${op.actorId}`,
            entityType: "OPERATOR",
            actorId: op.actorId,
            role: op.role,
            driveId,
            label: op.label,
            orgName: op.orgName,
            pointId: op.pointId,
            contactHint: "Seeded core operator",
            note: "Verified core team credential",
            status: "Verified",
            verifiedBy: "system-seed",
            passDigest: digest,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      operators[op.actorId] = { role: op.role, label: op.label, pass };
    }

    // Seed or rotate Platform Admin pass without wiping other drives.
    const existingAdminOpResp = await docClient.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: "PLATFORM", sk: "OP#admin-1" },
        ConsistentRead: true,
      }),
    );
    const oldAdminDigest = existingAdminOpResp?.Item?.passDigest;
    const existingAdminPass = typeof existingOperators?.["admin-1"]?.pass === "string"
      ? existingOperators["admin-1"].pass
      : "";
    const adminPass = existingAdminPass || generatePass();
    const adminDigest = hashPass(adminPass, options.pepper);

    if (oldAdminDigest && oldAdminDigest !== adminDigest) {
      await docClient.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { pk: `PASS#${oldAdminDigest}`, sk: "PASS" },
        }),
      );
    }

    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: `PASS#${adminDigest}`,
          sk: "PASS",
          entityType: "PASS",
          actorId: "admin-1",
          role: "admin",
          driveId: "*",
          label: "Platform Governance Admin",
          active: true,
          updatedAt: now,
        },
      }),
    );
    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: "PLATFORM",
          sk: "OP#admin-1",
          entityType: "PLATFORM_OPERATOR",
          actorId: "admin-1",
          role: "admin",
          label: "Platform Governance Admin",
          status: "Verified",
          passDigest: adminDigest,
          createdAt: existingAdminOpResp?.Item?.createdAt || now,
          updatedAt: now,
        },
      }),
    );
    operators["admin-1"] = {
      role: "admin",
      label: "Platform Governance Admin",
      pass: adminPass,
    };

    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: "REGISTRY",
          sk: `DRIVE#${driveId}`,
          entityType: "NGO_REGISTRY",
          driveId,
          status: "Verified",
          orgName: baseDrive.ngoProfile.name,
          registrationId: baseDrive.ngoProfile.registrationId,
          verifiedByAuthority: baseDrive.ngoProfile.verifiedBy,
          coordinatorName: "RaahatSetu Core Desk",
          contactHint: "Seeded core desk",
          dropOffLabel: baseDrive.dropOff.label,
          dropOffAddress: baseDrive.dropOff.address,
          hours: baseDrive.ngoProfile.hours,
          meetingPoints: baseDrive.meetingPoints,
          notes: "Seeded verified anchor drive",
          verifiedBy: "system-seed",
          decisionReason: "Core verified drive",
          createdAt: now,
          updatedAt: now,
        },
      }),
    );

    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: `DRIVE#${driveId}`,
          sk: "DRIVE",
          entityType: "DRIVE",
          ...baseDrive,
          updatedAt: now,
        },
      }),
    );

    if (options.writePassesFile !== false) {
      const payload = {
        tableName,
        region,
        driveId,
        seededAt: now,
        operators,
      };
      writeFileSync(passesOutPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    }

    return {
      tableName,
      region,
      driveId,
      variantCount: baseDrive.catalog.length,
      ticketCount: baseDrive.tickets.length,
      clearedReceipts,
      clearedPasses,
      passesOutPath,
    };
  } finally {
    ownedRawClient?.destroy();
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--with-tickets") opts.withTickets = true;
    else if (arg === "--reuse-passes") opts.reusePasses = true;
    else if (arg === "--drive-id" && argv[i + 1]) opts.driveId = argv[++i];
    else if (arg === "--table" && argv[i + 1]) opts.tableName = argv[++i];
    else if (arg === "--region" && argv[i + 1]) opts.region = argv[++i];
    else if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.passesOutPath = argv[++i];
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await seedDrive(parseArgs(process.argv.slice(2)));
  console.log(
    `Seeded drive "${result.driveId}" (${result.variantCount} variants, ${result.ticketCount} tickets, ` +
      `cleared ${result.clearedReceipts} receipts/${result.clearedPasses} old passes) in "${result.tableName}" (${result.region}).`,
  );
  console.log(`Saved private operator passes to ${result.passesOutPath} (gitignored).`);
}

import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ApiError, defaultNgoProfile, extendedLimits } from "./contracts.js";

export const DEFAULT_TABLE_NAME = "raahatsetu-data";
export const DEFAULT_DRIVE_ID = "winter-demo";
export const DEFAULT_REGION = "ap-southeast-2";

const DEFAULT_MAX_RETRIES = 4;
const RETRYABLE_ERRORS = new Set([
  "TransactionConflictException",
  "ConditionalCheckFailedException",
  "ProvisionedThroughputExceededException",
  "RequestLimitExceeded",
  "InternalServerError",
  "ServiceUnavailable",
]);

export function hashPass(pass, pepper = process.env.RAAHATSETU_PASS_PEPPER || "") {
  return createHash("sha256")
    .update(`raahatsetu-pass-v1:${pepper}:${pass}`)
    .digest("hex");
}

export function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = canonicalizeValue(value[key]);
      }
    }
    return out;
  }
  return value;
}

export function canonicalizePayload(payload) {
  return JSON.stringify(canonicalizeValue(payload));
}

export function createDynamoDocumentClient(options = {}) {
  const region = options.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || DEFAULT_REGION;
  const clientConfig = { region };
  if (options.profile) {
    clientConfig.profile = options.profile;
  }
  const rawClient = new DynamoDBClient(clientConfig);
  const docClient = DynamoDBDocumentClient.from(rawClient, {
    marshallOptions: {
      removeUndefinedValues: true,
    },
  });
  return { rawClient, docClient };
}

function extractDomainDrive(item) {
  return structuredClone({
    id: item.id,
    version: item.version,
    updatedAt: item.updatedAt || null,
    dropOff: item.dropOff,
    ngoProfile: item.ngoProfile || defaultNgoProfile(),
    meetingPoints: item.meetingPoints,
    catalog: item.catalog,
    stock: item.stock,
    tickets: item.tickets,
    households: Array.isArray(item.households) ? item.households : [],
    pledges: Array.isArray(item.pledges) ? item.pledges : [],
    activity: Array.isArray(item.activity) ? item.activity : [],
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableTransactionError(err) {
  if (!err) return false;
  if (RETRYABLE_ERRORS.has(err.name)) return true;
  if (err.name === "TransactionCanceledException") {
    const reasons = err.CancellationReasons || [];
    return reasons.some(
      (reason) =>
        reason?.Code === "ConditionalCheckFailed" ||
        reason?.Code === "TransactionConflict",
    );
  }
  return false;
}

function receiptAlreadyExistsReason(err) {
  if (err?.name !== "TransactionCanceledException") return false;
  return err.CancellationReasons?.[1]?.Code === "ConditionalCheckFailed";
}

function resolveReceipt(existingReceipt, type, payloadCanonical) {
  if (existingReceipt.type !== type || existingReceipt.payloadCanonical !== payloadCanonical) {
    throw new ApiError(
      409,
      "OPERATION_CONFLICT",
      "Operation ID was already used with a different action or payload.",
    );
  }
  return {
    operationId: existingReceipt.operationId,
    type: existingReceipt.type,
    result: structuredClone(existingReceipt.result ?? null),
  };
}

function formatActivitySummary(draft, command, result) {
  const { type, payload } = command;
  switch (type) {
    case "registerHousehold":
      return `Verified mediator registered household ${result?.householdId || ""}`.trim();
    case "registerRequest":
      return result?.householdId
        ? `Mediator logged kit ${result.ticketId} for ${result.householdId}`
        : `Mediator logged kit ${result?.ticketId || ""}`.trim();
    case "confirmIntake": {
      const variant = (draft.catalog || []).find((v) => v.id === payload?.variantId);
      const label = variant ? `${variant.name} (${variant.size})` : payload?.variantId;
      return `NGO desk recorded ${payload?.qty} x ${label}`;
    }
    case "markPacked":
      return `NGO desk packed kit ${result?.ticketId || ""} (Ready for pickup)`;
    case "recordDelivery":
      return `NGO desk confirmed handoff of kit ${result?.ticketId || ""}`;
    case "cancelTicket":
      return `NGO desk cancelled kit ${result?.ticketId || ""}`;
    case "addVariant":
      return `NGO desk added ${payload?.name} (${payload?.size}) to catalog`;
    case "clearPledge":
      return `NGO desk cleared donor pledge ${result?.pledgeId || ""}`;
    case "updateNgoProfile":
      return `NGO desk updated drive verification profile`;
    default:
      return `${type} completed`;
  }
}

function appendActivity(draft, entry) {
  if (!Array.isArray(draft.activity)) {
    draft.activity = [];
  }
  draft.activity.push(entry);
  if (draft.activity.length > extendedLimits.activity) {
    draft.activity.splice(0, draft.activity.length - extendedLimits.activity);
  }
}

function buildHouseholdSummaries(drive) {
  const byVariant = new Map((drive.catalog || []).map((v) => [v.id, v]));
  const summaries = {};
  for (const hh of drive.households || []) {
    summaries[hh.id] = {
      householdId: hh.id,
      totalRequests: 0,
      activeCount: 0,
      deliveredCount: 0,
      cancelledCount: 0,
      recentItems: [],
    };
  }
  for (const ticket of drive.tickets || []) {
    if (!ticket.householdId || !Object.hasOwn(summaries, ticket.householdId)) continue;
    const entry = summaries[ticket.householdId];
    entry.totalRequests += 1;
    if (ticket.status === "Delivered") {
      entry.deliveredCount += 1;
      for (const line of ticket.lines || []) {
        const variant = byVariant.get(line.variantId);
        const label = variant ? `${line.qty} x ${variant.name} (${variant.size})` : `${line.qty} x ${line.variantId}`;
        entry.recentItems.push(label);
      }
    } else if (ticket.status === "Cancelled") {
      entry.cancelledCount += 1;
    } else {
      entry.activeCount += 1;
    }
  }
  for (const summary of Object.values(summaries)) {
    if (summary.recentItems.length > 6) {
      summary.recentItems = summary.recentItems.slice(-6);
    }
  }
  return summaries;
}

function sanitizeOperator(item) {
  return {
    actorId: item.actorId,
    role: item.role,
    label: item.label,
    orgName: item.orgName || "",
    pointId: item.pointId || "",
    contactHint: item.contactHint || "",
    note: item.note || "",
    status: item.status || "Verified",
    verifiedBy: item.verifiedBy || "",
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
}

export function createPlatform(options = {}) {
  const tableName = options.tableName || process.env.RAAHATSETU_TABLE || DEFAULT_TABLE_NAME;
  const driveId = options.driveId || process.env.RAAHATSETU_DRIVE_ID || DEFAULT_DRIVE_ID;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const sleep = options.sleep || defaultSleep;
  const pepper = options.pepper;

  let cachedDocClient = options.docClient || null;
  function getDocClient() {
    if (!cachedDocClient) {
      cachedDocClient = createDynamoDocumentClient(options).docClient;
    }
    return cachedDocClient;
  }

  async function readDriveItem(targetDriveId, consistentRead = true) {
    const { Item } = await getDocClient().send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `DRIVE#${targetDriveId}`, sk: "DRIVE" },
        ConsistentRead: consistentRead,
      }),
    );
    if (!Item) {
      throw new ApiError(404, "DRIVE_NOT_FOUND", "Drive state was not found.");
    }
    return extractDomainDrive(Item);
  }

  async function listRawOperators(targetDriveId) {
    const items = [];
    let exclusiveStartKey;
    do {
      const response = await getDocClient().send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `DRIVE#${targetDriveId}`,
            ":prefix": "OP#",
          },
          ConsistentRead: true,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      items.push(...(response.Items || []));
      exclusiveStartKey = response.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return items;
  }

  async function readDriveAndReceipt(targetDriveId, actorId, operationId) {
    const driveKey = { pk: `DRIVE#${targetDriveId}`, sk: "DRIVE" };
    const receiptKey = { pk: `DRIVE#${targetDriveId}`, sk: `RECEIPT#${actorId}#${operationId}` };
    const { Responses } = await getDocClient().send(
      new BatchGetCommand({
        RequestItems: {
          [tableName]: {
            Keys: [driveKey, receiptKey],
            ConsistentRead: true,
          },
        },
      }),
    );
    const items = Responses?.[tableName] || [];
    const driveItem = items.find((item) => item.sk === "DRIVE") || null;
    const receiptItem = items.find((item) => item.sk === receiptKey.sk) || null;
    return { driveItem, receiptItem, driveKey, receiptKey };
  }

  return {
    async authenticate(pass) {
      if (typeof pass !== "string" || pass.length === 0 || pass.length > 256) {
        return null;
      }
      const digest = hashPass(pass, pepper);
      const { Item } = await getDocClient().send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `PASS#${digest}`, sk: "PASS" },
          ConsistentRead: true,
        }),
      );
      if (!Item || Item.active === false) {
        return null;
      }
      return {
        id: Item.actorId,
        role: Item.role,
        driveId: Item.driveId,
      };
    },

    async readPublicDrive() {
      return readDriveItem(driveId, true);
    },

    async countVerifiedMediators() {
      const operators = await listRawOperators(driveId);
      const count = operators.filter(
        (op) => op.role === "mediator" && (op.status || "Verified") === "Verified",
      ).length;
      return count > 0 ? count : 2;
    },

    async readWork(actor) {
      if (!actor || typeof actor.id !== "string" || typeof actor.driveId !== "string") {
        throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
      }
      const [drive, rawOperators] = await Promise.all([
        readDriveItem(actor.driveId, true),
        listRawOperators(actor.driveId),
      ]);
      const operators = rawOperators.map(sanitizeOperator);

      if (actor.role === "desk") {
        return {
          role: "desk",
          actorId: actor.id,
          driveVersion: drive.version,
          updatedAt: drive.updatedAt,
          ngoProfile: drive.ngoProfile,
          catalog: drive.catalog,
          meetingPoints: drive.meetingPoints,
          stock: drive.stock,
          tickets: drive.tickets,
          households: drive.households,
          pledges: drive.pledges,
          activity: [...drive.activity].slice(-20).reverse(),
          operators,
        };
      }
      if (actor.role === "mediator") {
        return {
          role: "mediator",
          actorId: actor.id,
          driveVersion: drive.version,
          updatedAt: drive.updatedAt,
          ngoProfile: drive.ngoProfile,
          catalog: drive.catalog,
          meetingPoints: drive.meetingPoints,
          households: drive.households,
          householdSummaries: buildHouseholdSummaries(drive),
          tickets: drive.tickets.filter((ticket) => ticket.mediatorId === actor.id),
        };
      }
      throw new ApiError(403, "FORBIDDEN", "Unknown operator role.");
    },

    async commitAction(command, transition) {
      const { actor, operationId, type, payload } = command || {};
      if (
        !actor ||
        typeof actor.id !== "string" ||
        typeof actor.driveId !== "string" ||
        typeof operationId !== "string" ||
        typeof type !== "string" ||
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload)
      ) {
        throw new ApiError(400, "INVALID_INPUT", "Invalid action command.");
      }

      const payloadCanonical = canonicalizePayload(payload);

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const { driveItem, receiptItem, driveKey, receiptKey } = await readDriveAndReceipt(
          actor.driveId,
          actor.id,
          operationId,
        );

        if (receiptItem) {
          return resolveReceipt(receiptItem, type, payloadCanonical);
        }
        if (!driveItem) {
          throw new ApiError(404, "DRIVE_NOT_FOUND", "Drive state was not found.");
        }

        const draft = extractDomainDrive(driveItem);
        const result = await transition(draft, command);
        const nextVersion = driveItem.version + 1;
        const now = new Date().toISOString();

        appendActivity(draft, {
          id: `evt-${nextVersion}`,
          at: now,
          actorRole: actor.role,
          type,
          summary: formatActivitySummary(draft, command, result),
        });

        try {
          await getDocClient().send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      pk: driveKey.pk,
                      sk: driveKey.sk,
                      entityType: "DRIVE",
                      ...draft,
                      version: nextVersion,
                      updatedAt: now,
                    },
                    ConditionExpression: "attribute_exists(pk) AND #version = :expectedVersion",
                    ExpressionAttributeNames: { "#version": "version" },
                    ExpressionAttributeValues: { ":expectedVersion": driveItem.version },
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      pk: receiptKey.pk,
                      sk: receiptKey.sk,
                      entityType: "RECEIPT",
                      driveId: actor.driveId,
                      actorId: actor.id,
                      operationId,
                      type,
                      payloadCanonical,
                      result: structuredClone(result ?? null),
                      driveVersion: nextVersion,
                      createdAt: now,
                    },
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
              ],
            }),
          );

          return {
            operationId,
            type,
            result: structuredClone(result ?? null),
          };
        } catch (err) {
          if (!isRetryableTransactionError(err)) {
            throw err;
          }

          if (attempt === maxRetries) {
            if (receiptAlreadyExistsReason(err)) {
              const { Item: savedReceipt } = await getDocClient().send(
                new GetCommand({
                  TableName: tableName,
                  Key: receiptKey,
                  ConsistentRead: true,
                }),
              );
              if (savedReceipt) {
                return resolveReceipt(savedReceipt, type, payloadCanonical);
              }
            }
            throw new ApiError(503, "WRITE_CONFLICT", "Temporary write conflict; please retry.");
          }

          const delayMs = 15 * (attempt + 1) + Math.floor(Math.random() * 15);
          await sleep(delayMs);
        }
      }

      throw new ApiError(503, "WRITE_CONFLICT", "Temporary write conflict; please retry.");
    },

    async createPledge(payload) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply pledge item, quantity, and ETA.");
      }
      const variantId = typeof payload.variantId === "string" ? payload.variantId.trim() : "";
      const etaLabel = typeof payload.etaLabel === "string" ? payload.etaLabel.trim() : "";
      const qty = payload.qty;

      if (!variantId) {
        throw new ApiError(400, "INVALID_INPUT", "Choose an item to pledge.");
      }
      if (!Number.isSafeInteger(qty) || qty < 1 || qty > 20) {
        throw new ApiError(400, "INVALID_INPUT", "Enter a whole quantity between 1 and 20.");
      }
      if (etaLabel.length < 2 || etaLabel.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter an estimated drop-off time (2 to 48 characters).");
      }

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const drive = await readDriveItem(driveId, true);
        const variant = (drive.catalog || []).find((v) => v.id === variantId);
        if (!variant) {
          throw new ApiError(400, "INVALID_INPUT", "Choose a known catalog item.");
        }
        const incoming = (drive.pledges || []).filter((p) => p.status === "Incoming");
        if (incoming.length >= extendedLimits.pledges) {
          throw new ApiError(409, "CAPACITY_EXCEEDED", "Too many active donor pledges; check again shortly.");
        }

        const nextNum = (drive.pledges || []).reduce((max, p) => {
          const match = /^PLG-(\d+)$/.exec(p.id || "");
          return Math.max(max, match ? Number(match[1]) : 0);
        }, 0) + 1;
        const pledgeId = `PLG-${String(nextNum).padStart(3, "0")}`;
        const now = new Date().toISOString();
        const pledge = {
          id: pledgeId,
          variantId,
          qty,
          etaLabel,
          status: "Incoming",
          createdAt: now,
        };
        const nextVersion = drive.version + 1;
        drive.pledges.push(pledge);
        appendActivity(drive, {
          id: `evt-${nextVersion}`,
          at: now,
          actorRole: "donor",
          type: "pledgeDropoff",
          summary: `Donor pledged ${qty} x ${variant.name} (${variant.size}) (${etaLabel})`,
        });

        try {
          await getDocClient().send(
            new PutCommand({
              TableName: tableName,
              Item: {
                pk: `DRIVE#${driveId}`,
                sk: "DRIVE",
                entityType: "DRIVE",
                ...drive,
                version: nextVersion,
                updatedAt: now,
              },
              ConditionExpression: "attribute_exists(pk) AND #version = :expectedVersion",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":expectedVersion": drive.version },
            }),
          );
          return { pledgeId, variantId, qty, etaLabel, version: nextVersion };
        } catch (err) {
          if (!isRetryableTransactionError(err)) {
            throw err;
          }
          if (attempt === maxRetries) {
            throw new ApiError(503, "WRITE_CONFLICT", "Temporary write conflict; please retry.");
          }
          await sleep(15 * (attempt + 1) + Math.floor(Math.random() * 15));
        }
      }

      throw new ApiError(503, "WRITE_CONFLICT", "Temporary write conflict; please retry.");
    },

    async applyMediator(payload) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply mediator registration details.");
      }
      const name = typeof payload.name === "string" ? payload.name.trim() : "";
      const orgName = typeof payload.orgName === "string" ? payload.orgName.trim() : "";
      const pointId = typeof payload.pointId === "string" ? payload.pointId.trim() : "";
      const contactHint = typeof payload.contactHint === "string" ? payload.contactHint.trim() : "";
      const note = typeof payload.note === "string" ? payload.note.trim() : "";

      if (name.length < 2 || name.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter your full name (2 to 48 characters).");
      }
      if (orgName.length > 64) {
        throw new ApiError(400, "INVALID_INPUT", "Organization or group name must be 64 characters or less.");
      }
      if (contactHint.length < 2 || contactHint.length > 32) {
        throw new ApiError(400, "INVALID_INPUT", "Enter a verification phone hint or contact handle.");
      }
      if (note.length > 140) {
        throw new ApiError(400, "INVALID_INPUT", "Keep verification note within 140 characters.");
      }

      const [drive, operators] = await Promise.all([
        readDriveItem(driveId, true),
        listRawOperators(driveId),
      ]);

      if (!drive.meetingPoints.some((point) => point.id === pointId)) {
        throw new ApiError(400, "INVALID_INPUT", "Choose a valid meeting point.");
      }
      const pendingCount = operators.filter((op) => op.status === "Pending").length;
      if (pendingCount >= extendedLimits.applications) {
        throw new ApiError(409, "CAPACITY_EXCEEDED", "Pending verification queue is full.");
      }

      const actorId = `med-${randomBytes(4).toString("hex")}`;
      const now = new Date().toISOString();
      await getDocClient().send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `DRIVE#${driveId}`,
            sk: `OP#${actorId}`,
            entityType: "OPERATOR",
            actorId,
            role: "mediator",
            driveId,
            label: name,
            orgName,
            pointId,
            contactHint,
            note,
            status: "Pending",
            verifiedBy: "",
            createdAt: now,
            updatedAt: now,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );

      return { applicationId: actorId, status: "Pending" };
    },

    async decideOperator(deskActor, payload) {
      if (!deskActor || deskActor.role !== "desk") {
        throw new ApiError(403, "FORBIDDEN", "Only NGO desk can verify or manage mediators.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply operator ID and decision.");
      }
      const actorId = typeof payload.actorId === "string" ? payload.actorId.trim() : "";
      const decision = typeof payload.decision === "string" ? payload.decision.trim() : "";
      if (!actorId || !["approve", "rotate", "suspend", "reactivate", "reject"].includes(decision)) {
        throw new ApiError(400, "INVALID_INPUT", "Choose a valid operator decision.");
      }

      const opKey = { pk: `DRIVE#${deskActor.driveId}`, sk: `OP#${actorId}` };
      const { Item: op } = await getDocClient().send(
        new GetCommand({
          TableName: tableName,
          Key: opKey,
          ConsistentRead: true,
        }),
      );
      if (!op) {
        throw new ApiError(404, "NOT_FOUND", "Mediator record not found.");
      }
      if (op.role !== "mediator") {
        throw new ApiError(409, "INVALID_TRANSITION", "Only mediator accounts can be modified here.");
      }

      const now = new Date().toISOString();

      if (decision === "reject") {
        if (op.status !== "Pending") {
          throw new ApiError(409, "INVALID_TRANSITION", "Only pending applications can be rejected.");
        }
        await getDocClient().send(
          new PutCommand({
            TableName: tableName,
            Item: { ...op, status: "Rejected", verifiedBy: deskActor.id, updatedAt: now },
          }),
        );
        return { actorId, status: "Rejected" };
      }

      if (decision === "approve" || decision === "rotate") {
        if (decision === "approve" && op.status !== "Pending") {
          throw new ApiError(409, "INVALID_TRANSITION", "Only pending applications can be approved.");
        }
        if (decision === "rotate" && op.status === "Rejected") {
          throw new ApiError(409, "INVALID_TRANSITION", "Rejected applications cannot be rotated.");
        }

        const rawPass = randomBytes(18).toString("base64url");
        const newDigest = hashPass(rawPass, pepper);
        const transactItems = [
          {
            Put: {
              TableName: tableName,
              Item: {
                ...op,
                status: "Verified",
                passDigest: newDigest,
                verifiedBy: deskActor.id,
                updatedAt: now,
              },
            },
          },
          {
            Put: {
              TableName: tableName,
              Item: {
                pk: `PASS#${newDigest}`,
                sk: "PASS",
                entityType: "PASS",
                actorId: op.actorId,
                role: "mediator",
                driveId: deskActor.driveId,
                label: op.label,
                active: true,
                updatedAt: now,
              },
            },
          },
        ];

        if (op.passDigest && op.passDigest !== newDigest) {
          const { Item: oldPass } = await getDocClient().send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `PASS#${op.passDigest}`, sk: "PASS" },
              ConsistentRead: true,
            }),
          );
          if (oldPass) {
            transactItems.push({
              Put: {
                TableName: tableName,
                Item: { ...oldPass, active: false, updatedAt: now },
              },
            });
          }
        }

        await getDocClient().send(new TransactWriteCommand({ TransactItems: transactItems }));
        return { actorId, status: "Verified", pass: rawPass };
      }

      if (decision === "suspend" || decision === "reactivate") {
        const nextStatus = decision === "suspend" ? "Suspended" : "Verified";
        const nextActive = decision === "reactivate";
        if (op.status === nextStatus) {
          throw new ApiError(409, "INVALID_TRANSITION", `Mediator is already ${nextStatus}.`);
        }
        if (op.status === "Pending" || op.status === "Rejected") {
          throw new ApiError(409, "INVALID_TRANSITION", "Approve the mediator before changing active status.");
        }

        const transactItems = [
          {
            Put: {
              TableName: tableName,
              Item: {
                ...op,
                status: nextStatus,
                verifiedBy: deskActor.id,
                updatedAt: now,
              },
            },
          },
        ];
        if (op.passDigest) {
          const { Item: passItem } = await getDocClient().send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `PASS#${op.passDigest}`, sk: "PASS" },
              ConsistentRead: true,
            }),
          );
          if (passItem) {
            transactItems.push({
              Put: {
                TableName: tableName,
                Item: { ...passItem, active: nextActive, updatedAt: now },
              },
            });
          }
        }

        await getDocClient().send(new TransactWriteCommand({ TransactItems: transactItems }));
        return { actorId, status: nextStatus };
      }

      throw new ApiError(400, "INVALID_INPUT", "Unsupported operator decision.");
    },
  };
}

export const platform = createPlatform();

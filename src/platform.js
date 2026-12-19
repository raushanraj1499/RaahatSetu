import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ApiError } from "./contracts.js";

export const DEFAULT_TABLE_NAME = "raahatsetu-data";
export const DEFAULT_DRIVE_ID = "winter-demo";
export const DEFAULT_REGION = "ap-southeast-2";

const DEFAULT_MAX_RETRIES = 4;
const RETRYABLE_ERRORS = new Set([
  "TransactionConflictException",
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
    dropOff: item.dropOff,
    meetingPoints: item.meetingPoints,
    catalog: item.catalog,
    stock: item.stock,
    tickets: item.tickets,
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

    async readWork(actor) {
      if (!actor || typeof actor.id !== "string" || typeof actor.driveId !== "string") {
        throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
      }
      const drive = await readDriveItem(actor.driveId, true);
      if (actor.role === "desk") {
        return {
          role: "desk",
          catalog: drive.catalog,
          meetingPoints: drive.meetingPoints,
          stock: drive.stock,
          tickets: drive.tickets,
        };
      }
      if (actor.role === "mediator") {
        return {
          role: "mediator",
          catalog: drive.catalog,
          meetingPoints: drive.meetingPoints,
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
  };
}

export const platform = createPlatform();

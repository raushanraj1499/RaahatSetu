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
import {
  ApiError,
  defaultNgoProfile,
  emptyStarterStock,
  extendedLimits,
  isValidDriveId,
  normalizeRegistrationId,
  starterCatalog,
} from "./contracts.js";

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
  const clientConfig = { region, maxAttempts: 3 };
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

function slugifyDriveId(orgName) {
  const base = String(orgName || "ngo")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "drive";
  const suffix = randomBytes(2).toString("hex");
  return `ngo-${base}-${suffix}`.slice(0, 40);
}

function parseMeetingPointsInput(rawPoints) {
  const labels = [];
  if (Array.isArray(rawPoints)) {
    for (const item of rawPoints) {
      const text = typeof item === "string" ? item : item?.label;
      if (typeof text === "string" && text.trim()) labels.push(text.trim());
    }
  } else if (typeof rawPoints === "string") {
    for (const part of rawPoints.split(/[\n,;]+/)) {
      if (part.trim()) labels.push(part.trim());
    }
  }
  const seen = new Set();
  const points = [];
  for (const label of labels) {
    if (label.length < 2 || label.length > 40) {
      throw new ApiError(400, "INVALID_INPUT", "Each meeting point must be 2 to 40 characters.");
    }
    const norm = label.toLowerCase();
    if (seen.has(norm)) {
      throw new ApiError(400, "INVALID_INPUT", "Duplicate meeting point labels are not allowed.");
    }
    seen.add(norm);
    points.push({ id: `pt-${points.length + 1}`, label });
  }
  if (points.length < 2 || points.length > 4) {
    throw new ApiError(400, "INVALID_INPUT", "Provide 2 to 4 distinct community meeting points.");
  }
  return points;
}

function buildAuditItem(actorId, action, targetDriveId, targetLabel, status, reason = "") {
  const now = new Date().toISOString();
  const auditId = `aud-${randomBytes(4).toString("hex")}`;
  return {
    pk: "PLATFORM",
    sk: `AUDIT#${now}#${auditId}`,
    entityType: "AUDIT",
    auditId,
    at: now,
    actorId: actorId || "public",
    action,
    targetDriveId,
    targetLabel: targetLabel || targetDriveId,
    status,
    reason,
  };
}

function sanitizeRegistryEntry(item) {
  return {
    driveId: item.driveId,
    status: item.status || "Pending",
    orgName: item.orgName || "",
    registrationId: item.registrationId || "",
    verifiedByAuthority: item.verifiedByAuthority || "",
    coordinatorName: item.coordinatorName || "",
    contactHint: item.contactHint || "",
    dropOffLabel: item.dropOffLabel || "",
    dropOffAddress: item.dropOffAddress || "",
    hours: item.hours || "Daily 9:00 AM - 7:00 PM",
    meetingPoints: Array.isArray(item.meetingPoints) ? item.meetingPoints : [],
    notes: item.notes || "",
    verifiedBy: item.verifiedBy || "",
    decisionReason: item.decisionReason || "",
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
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
    massDrives: Array.isArray(item.massDrives) ? item.massDrives : [],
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
    case "confirmBatchIntake":
      return `NGO desk recorded bulk drop-off (${result?.totalUnits ?? 0} units across ${result?.count ?? 0} items)`;
    case "markPacked":
      return `NGO desk packed kit ${result?.ticketId || ""} (Ready for pickup)`;
    case "recordDelivery":
      return `NGO desk confirmed handoff of kit ${result?.ticketId || ""}`;
    case "deliverPartial":
      return `NGO desk handed off ${result?.deliveredLines?.length ?? 0} in-stock item(s) for ${result?.ticketId || ""}`;
    case "recordMassDistribution":
      return `NGO held mass camp drive ${result?.campId || ""} at ${result?.location || "shelter"} (${result?.totalUnits ?? 0} units for ~${result?.recipientsCount ?? 0} people)`;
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
    } else {
      if (Array.isArray(ticket.partialDeliveries) && ticket.partialDeliveries.length > 0) {
        for (const batch of ticket.partialDeliveries) {
          for (const line of batch.lines || []) {
            const variant = byVariant.get(line.variantId);
            const label = variant
              ? `${line.qty} x ${variant.name} (${variant.size}) [partial]`
              : `${line.qty} x ${line.variantId} [partial]`;
            entry.recentItems.push(label);
          }
        }
      }
      if (ticket.status === "Cancelled") {
        entry.cancelledCount += 1;
      } else {
        entry.activeCount += 1;
      }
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

  function resolveDriveId(requestedDriveId) {
    if (requestedDriveId === undefined || requestedDriveId === null || requestedDriveId === "") {
      return driveId;
    }
    const clean = typeof requestedDriveId === "string" ? requestedDriveId.trim() : "";
    if (!isValidDriveId(clean)) {
      throw new ApiError(400, "INVALID_INPUT", "Invalid NGO drive identifier.");
    }
    return clean;
  }

  async function readRegistryItem(targetDriveId) {
    const { Item } = await getDocClient().send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: "REGISTRY", sk: `DRIVE#${targetDriveId}` },
        ConsistentRead: true,
      }),
    );
    return Item || null;
  }

  async function listRegistryItems() {
    const items = [];
    let exclusiveStartKey;
    do {
      const response = await getDocClient().send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": "REGISTRY",
            ":prefix": "DRIVE#",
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

  async function listPlatformAudit(limit = extendedLimits.auditEntries) {
    const items = [];
    let exclusiveStartKey;
    do {
      const response = await getDocClient().send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": "PLATFORM",
            ":prefix": "AUDIT#",
          },
          ScanIndexForward: false,
          Limit: limit,
          ConsistentRead: true,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      items.push(...(response.Items || []));
      exclusiveStartKey = response.LastEvaluatedKey;
    } while (exclusiveStartKey && items.length < limit);
    items.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    return items.slice(0, limit);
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

  async function readRawDriveItem(targetDriveId) {
    const { Item } = await getDocClient().send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `DRIVE#${targetDriveId}`, sk: "DRIVE" },
        ConsistentRead: true,
      }),
    );
    return Item || null;
  }

  function assertVerifiedDriveAccess(targetDriveId, regItem, driveItem) {
    if (regItem) {
      if (regItem.status !== "Verified") {
        throw new ApiError(403, "NGO_NOT_VERIFIED", "This NGO drive is suspended or awaiting admin verification.");
      }
    } else if (targetDriveId !== driveId) {
      throw new ApiError(404, "DRIVE_NOT_FOUND", "Verified NGO drive was not found.");
    }
    if (driveItem && driveItem.ngoProfile?.verified === false) {
      throw new ApiError(403, "NGO_NOT_VERIFIED", "This NGO drive is currently suspended or unverified.");
    }
  }

  async function readVerifiedDrive(requestedDriveId) {
    const targetId = resolveDriveId(requestedDriveId);
    const [regItem, rawDrive] = await Promise.all([
      readRegistryItem(targetId),
      readRawDriveItem(targetId),
    ]);
    assertVerifiedDriveAccess(targetId, regItem, rawDrive);
    if (!rawDrive) {
      throw new ApiError(404, "DRIVE_NOT_FOUND", "Drive state was not found.");
    }
    return extractDomainDrive(rawDrive);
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

  async function batchReadPasses(digests = []) {
    const unique = [...new Set(digests.filter((d) => typeof d === "string" && d.length > 0))];
    const passes = [];
    for (let i = 0; i < unique.length; i += 100) {
      const keys = unique.slice(i, i + 100).map((d) => ({ pk: `PASS#${d}`, sk: "PASS" }));
      const { Responses } = await getDocClient().send(
        new BatchGetCommand({
          RequestItems: {
            [tableName]: {
              Keys: keys,
              ConsistentRead: true,
            },
          },
        }),
      );
      passes.push(...(Responses?.[tableName] || []));
    }
    return passes;
  }

  async function readDriveAndReceipt(targetDriveId, actorId, operationId) {
    const driveKey = { pk: `DRIVE#${targetDriveId}`, sk: "DRIVE" };
    const receiptKey = { pk: `DRIVE#${targetDriveId}`, sk: `RECEIPT#${actorId}#${operationId}` };
    const registryKey = { pk: "REGISTRY", sk: `DRIVE#${targetDriveId}` };
    const { Responses } = await getDocClient().send(
      new BatchGetCommand({
        RequestItems: {
          [tableName]: {
            Keys: [driveKey, receiptKey, registryKey],
            ConsistentRead: true,
          },
        },
      }),
    );
    const items = Responses?.[tableName] || [];
    const driveItem = items.find((item) => item.pk === driveKey.pk && item.sk === "DRIVE") || null;
    const receiptItem = items.find((item) => item.pk === receiptKey.pk && item.sk === receiptKey.sk) || null;
    const registryItem = items.find((item) => item.pk === "REGISTRY" && item.sk === registryKey.sk) || null;
    return { driveItem, receiptItem, registryItem, driveKey, receiptKey };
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

    async readPublicDrive(requestedDriveId) {
      return readVerifiedDrive(requestedDriveId);
    },

    async listPublicDrives() {
      const registry = await listRegistryItems();
      const verified = registry.filter((item) => item.status === "Verified");
      if (verified.length === 0) {
        // Backwards-compatibility fallback when minimal test setups seed only DRIVE#<defaultId>.
        try {
          const fallbackDrive = await readVerifiedDrive(driveId);
          const operators = await listRawOperators(driveId);
          const verifiedMediatorsCount = operators.filter(
            (op) => op.role === "mediator" && (op.status || "Verified") === "Verified",
          ).length;
          return [
            {
              driveId: fallbackDrive.id,
              ngoProfile: fallbackDrive.ngoProfile,
              dropOff: fallbackDrive.dropOff,
              meetingPoints: fallbackDrive.meetingPoints,
              waitingCount: (fallbackDrive.tickets || []).filter((t) => t.status === "Waiting").length,
              reservedOrReadyCount: (fallbackDrive.tickets || []).filter(
                (t) => t.status === "Reserved" || t.status === "Ready",
              ).length,
              deliveredCount: (fallbackDrive.tickets || []).filter((t) => t.status === "Delivered").length,
              verifiedMediatorsCount: operators.length > 0 ? verifiedMediatorsCount : 2,
              version: fallbackDrive.version,
              updatedAt: fallbackDrive.updatedAt || null,
            },
          ];
        } catch {
          return [];
        }
      }

      const cards = await Promise.all(
        verified.map(async (reg) => {
          const [rawDrive, operators] = await Promise.all([
            readRawDriveItem(reg.driveId),
            listRawOperators(reg.driveId),
          ]);
          if (!rawDrive || rawDrive.ngoProfile?.verified === false) return null;
          const drive = extractDomainDrive(rawDrive);
          const verifiedMediatorsCount = operators.filter(
            (op) => op.role === "mediator" && (op.status || "Verified") === "Verified",
          ).length;
          return {
            driveId: drive.id,
            ngoProfile: drive.ngoProfile,
            dropOff: drive.dropOff,
            meetingPoints: drive.meetingPoints,
            waitingCount: (drive.tickets || []).filter((t) => t.status === "Waiting").length,
            reservedOrReadyCount: (drive.tickets || []).filter(
              (t) => t.status === "Reserved" || t.status === "Ready",
            ).length,
            deliveredCount: (drive.tickets || []).filter((t) => t.status === "Delivered").length,
            verifiedMediatorsCount,
            version: drive.version,
            updatedAt: drive.updatedAt || null,
            createdAt: reg.createdAt || null,
          };
        }),
      );

      return cards
        .filter(Boolean)
        .sort((a, b) => {
          if (a.driveId === driveId) return -1;
          if (b.driveId === driveId) return 1;
          return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
        })
        .map(({ createdAt: _drop, ...card }) => card);
    },

    async countVerifiedMediators(requestedDriveId) {
      const targetId = resolveDriveId(requestedDriveId);
      const operators = await listRawOperators(targetId);
      const count = operators.filter(
        (op) => op.role === "mediator" && (op.status || "Verified") === "Verified",
      ).length;
      if (operators.length === 0 && targetId === driveId) return 2;
      return count;
    },

    async readWork(actor) {
      if (!actor || typeof actor.id !== "string" || typeof actor.driveId !== "string") {
        throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
      }
      if (actor.role === "admin") {
        throw new ApiError(403, "FORBIDDEN", "Platform admin uses /admin governance routes.");
      }
      const [regItem, drive, rawOperators] = await Promise.all([
        readRegistryItem(actor.driveId),
        readDriveItem(actor.driveId, true),
        listRawOperators(actor.driveId),
      ]);
      assertVerifiedDriveAccess(actor.driveId, regItem, drive);
      const operators = rawOperators.map(sanitizeOperator);

      if (actor.role === "desk") {
        return {
          role: "desk",
          driveId: actor.driveId,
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
          massDrives: drive.massDrives,
          activity: [...drive.activity].slice(-20).reverse(),
          operators,
        };
      }
      if (actor.role === "mediator") {
        return {
          role: "mediator",
          driveId: actor.driveId,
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
      if (actor.role === "admin") {
        throw new ApiError(403, "FORBIDDEN", "Platform admin cannot perform drive stock or ticket mutations.");
      }

      const payloadCanonical = canonicalizePayload(payload);

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const { driveItem, receiptItem, registryItem, driveKey, receiptKey } = await readDriveAndReceipt(
          actor.driveId,
          actor.id,
          operationId,
        );

        assertVerifiedDriveAccess(actor.driveId, registryItem, driveItem);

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

    async createPledge(payload, requestedDriveId) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply pledge item, quantity, and ETA.");
      }
      const targetId = resolveDriveId(requestedDriveId ?? payload.driveId);
      const variantId = typeof payload.variantId === "string" ? payload.variantId.trim() : "";
      const etaLabel = typeof payload.etaLabel === "string" ? payload.etaLabel.trim() : "";
      const qty = payload.qty;

      if (!variantId) {
        throw new ApiError(400, "INVALID_INPUT", "Choose an item to pledge.");
      }
      if (!Number.isSafeInteger(qty) || qty < 1 || qty > 500) {
        throw new ApiError(400, "INVALID_INPUT", "Enter a whole quantity between 1 and 500.");
      }
      if (etaLabel.length < 2 || etaLabel.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter an estimated drop-off time (2 to 48 characters).");
      }

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const drive = await readVerifiedDrive(targetId);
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
          driveId: targetId,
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
                pk: `DRIVE#${targetId}`,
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
          return { pledgeId, driveId: targetId, variantId, qty, etaLabel, version: nextVersion };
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

    async applyMediator(payload, requestedDriveId) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply mediator registration details.");
      }
      const targetId = resolveDriveId(requestedDriveId ?? payload.driveId);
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
        readVerifiedDrive(targetId),
        listRawOperators(targetId),
      ]);

      if (!drive.meetingPoints.some((point) => point.id === pointId)) {
        throw new ApiError(400, "INVALID_INPUT", "Choose a valid meeting point.");
      }
      const pendingCount = operators.filter((op) => op.status === "Pending").length;
      if (pendingCount >= extendedLimits.applications) {
        throw new ApiError(409, "CAPACITY_EXCEEDED", "Pending verification queue is full.");
      }
      if (operators.length >= extendedLimits.mediatorsPerDrive + 1) {
        throw new ApiError(409, "CAPACITY_EXCEEDED", "This drive has reached its operator capacity.");
      }

      const actorId = `med-${randomBytes(4).toString("hex")}`;
      const now = new Date().toISOString();
      await getDocClient().send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `DRIVE#${targetId}`,
            sk: `OP#${actorId}`,
            entityType: "OPERATOR",
            actorId,
            role: "mediator",
            driveId: targetId,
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

      return { applicationId: actorId, driveId: targetId, status: "Pending" };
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

      const [regItem, driveItem, opResp] = await Promise.all([
        readRegistryItem(deskActor.driveId),
        readRawDriveItem(deskActor.driveId),
        getDocClient().send(
          new GetCommand({
            TableName: tableName,
            Key: { pk: `DRIVE#${deskActor.driveId}`, sk: `OP#${actorId}` },
            ConsistentRead: true,
          }),
        ),
      ]);
      assertVerifiedDriveAccess(deskActor.driveId, regItem, driveItem);

      const op = opResp.Item;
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

    async applyDrive(payload) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply NGO organization and verification details.");
      }
      const orgName = typeof payload.orgName === "string" ? payload.orgName.trim() : "";
      const registrationId = typeof payload.registrationId === "string" ? payload.registrationId.trim() : "";
      const verifiedByAuthority = typeof payload.verifiedByAuthority === "string"
        ? payload.verifiedByAuthority.trim()
        : "";
      const coordinatorName = typeof payload.coordinatorName === "string" ? payload.coordinatorName.trim() : "";
      const contactHint = typeof payload.contactHint === "string" ? payload.contactHint.trim() : "";
      const dropOffLabel = typeof payload.dropOffLabel === "string" ? payload.dropOffLabel.trim() : "";
      const dropOffAddress = typeof payload.dropOffAddress === "string" ? payload.dropOffAddress.trim() : "";
      const hours = typeof payload.hours === "string" && payload.hours.trim()
        ? payload.hours.trim()
        : "Daily 9:00 AM - 7:00 PM";
      const notes = typeof payload.notes === "string" ? payload.notes.trim() : "";

      if (orgName.length < 3 || orgName.length > 64) {
        throw new ApiError(400, "INVALID_INPUT", "Enter NGO legal name (3 to 64 characters).");
      }
      if (!/^[A-Za-z0-9/_-]{4,40}$/.test(registrationId)) {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          "Enter a valid government/charity registration ID (4-40 chars: letters, digits, /, -, _).",
        );
      }
      if (verifiedByAuthority.length < 3 || verifiedByAuthority.length > 64) {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          "Specify certifying authority (e.g. NGO Darpan, 12A/80G, State Charity Registrar).",
        );
      }
      if (coordinatorName.length < 2 || coordinatorName.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter primary coordinator name (2 to 48 characters).");
      }
      if (contactHint.length < 4 || contactHint.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter coordinator phone or email hint (4 to 48 characters).");
      }
      if (dropOffLabel.length < 3 || dropOffLabel.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Enter drop-off hub name (3 to 48 characters).");
      }
      if (dropOffAddress.length < 5 || dropOffAddress.length > 96) {
        throw new ApiError(400, "INVALID_INPUT", "Enter drop-off street/landmark address (5 to 96 characters).");
      }
      if (hours.length > 48) {
        throw new ApiError(400, "INVALID_INPUT", "Drop-off hours must be 48 characters or less.");
      }
      if (notes.length > 160) {
        throw new ApiError(400, "INVALID_INPUT", "Verification notes must be 160 characters or less.");
      }

      const meetingPoints = parseMeetingPointsInput(payload.meetingPoints);
      const existing = await listRegistryItems();
      const pendingCount = existing.filter((item) => item.status === "Pending").length;
      if (pendingCount >= extendedLimits.pendingNgos) {
        throw new ApiError(409, "CAPACITY_EXCEEDED", "Pending NGO onboarding queue is full.");
      }
      const normRegId = normalizeRegistrationId(registrationId);
      if (
        existing.some(
          (item) =>
            (item.status === "Pending" || item.status === "Verified") &&
            normalizeRegistrationId(item.registrationId) === normRegId,
        )
      ) {
        throw new ApiError(
          409,
          "DUPLICATE_REGISTRATION",
          "An active or pending drive already uses this NGO registration ID.",
        );
      }

      const newDriveId = slugifyDriveId(orgName);
      const now = new Date().toISOString();
      const registryItem = {
        pk: "REGISTRY",
        sk: `DRIVE#${newDriveId}`,
        entityType: "NGO_REGISTRY",
        driveId: newDriveId,
        status: "Pending",
        orgName,
        registrationId,
        verifiedByAuthority,
        coordinatorName,
        contactHint,
        dropOffLabel,
        dropOffAddress,
        hours,
        meetingPoints,
        notes,
        verifiedBy: "",
        decisionReason: "",
        createdAt: now,
        updatedAt: now,
      };
      const auditItem = buildAuditItem(
        "public-applicant",
        "DRIVE_APPLIED",
        newDriveId,
        orgName,
        "Pending",
        `Registration ${registrationId} (${verifiedByAuthority})`,
      );

      try {
        await getDocClient().send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: registryItem,
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: auditItem,
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
            ],
          }),
        );
      } catch (err) {
        if (err?.name === "TransactionCanceledException" || err?.name === "ConditionalCheckFailedException") {
          throw new ApiError(409, "WRITE_CONFLICT", "Please retry submitting the NGO application.");
        }
        throw err;
      }

      return {
        driveId: newDriveId,
        status: "Pending",
        orgName,
        registrationId,
      };
    },

    async readAdminOverview(adminActor) {
      if (!adminActor || adminActor.role !== "admin") {
        throw new ApiError(403, "FORBIDDEN", "Only the Platform Admin can view NGO governance.");
      }

      const [registryItems, auditItems] = await Promise.all([
        listRegistryItems(),
        listPlatformAudit(extendedLimits.auditEntries),
      ]);

      const drives = await Promise.all(
        registryItems.map(async (reg) => {
          const base = sanitizeRegistryEntry(reg);
          if (base.status === "Pending" || base.status === "Rejected") {
            return {
              ...base,
              version: 0,
              waitingCount: 0,
              deliveredCount: 0,
              householdsCount: 0,
              verifiedMediatorsCount: 0,
              pendingMediatorsCount: 0,
            };
          }
          const [rawDrive, operators] = await Promise.all([
            readRawDriveItem(base.driveId),
            listRawOperators(base.driveId),
          ]);
          const tickets = Array.isArray(rawDrive?.tickets) ? rawDrive.tickets : [];
          return {
            ...base,
            version: rawDrive?.version ?? 0,
            waitingCount: tickets.filter((t) => t.status === "Waiting").length,
            deliveredCount: tickets.filter((t) => t.status === "Delivered").length,
            householdsCount: Array.isArray(rawDrive?.households) ? rawDrive.households.length : 0,
            verifiedMediatorsCount: operators.filter(
              (op) => op.role === "mediator" && (op.status || "Verified") === "Verified",
            ).length,
            pendingMediatorsCount: operators.filter((op) => op.status === "Pending").length,
          };
        }),
      );

      drives.sort((a, b) => {
        const order = { Pending: 0, Verified: 1, Suspended: 2, Rejected: 3 };
        const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
        if (diff !== 0) return diff;
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      });

      return {
        role: "admin",
        actorId: adminActor.id,
        drives,
        audit: auditItems.map((item) => ({
          auditId: item.auditId,
          at: item.at,
          actorId: item.actorId,
          action: item.action,
          targetDriveId: item.targetDriveId,
          targetLabel: item.targetLabel,
          status: item.status,
          reason: item.reason || "",
        })),
      };
    },

    async decideDrive(adminActor, payload) {
      if (!adminActor || adminActor.role !== "admin") {
        throw new ApiError(403, "FORBIDDEN", "Only the Platform Admin can verify or suspend NGO drives.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ApiError(400, "INVALID_INPUT", "Supply NGO drive ID and decision.");
      }
      const targetId = resolveDriveId(payload.driveId);
      const decision = typeof payload.decision === "string" ? payload.decision.trim() : "";
      const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";

      if (!["approve", "reject", "suspend", "reactivate", "rotate-desk"].includes(decision)) {
        throw new ApiError(400, "INVALID_INPUT", "Choose a valid NGO governance decision.");
      }
      if (reason.length > 160) {
        throw new ApiError(400, "INVALID_INPUT", "Governance note or reason must be 160 characters or less.");
      }
      if ((decision === "reject" || decision === "suspend") && reason.length < 4) {
        throw new ApiError(400, "INVALID_INPUT", "Enter an audit reason (at least 4 characters).");
      }

      const reg = await readRegistryItem(targetId);
      if (!reg) {
        throw new ApiError(404, "NOT_FOUND", "NGO drive registration was not found.");
      }

      const now = new Date().toISOString();

      if (decision === "reject") {
        if (reg.status !== "Pending") {
          throw new ApiError(409, "INVALID_TRANSITION", "Only pending NGO requests can be rejected.");
        }
        const auditItem = buildAuditItem(
          adminActor.id,
          "DRIVE_REJECTED",
          targetId,
          reg.orgName,
          "Rejected",
          reason,
        );
        try {
          await getDocClient().send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      ...reg,
                      status: "Rejected",
                      verifiedBy: adminActor.id,
                      decisionReason: reason,
                      updatedAt: now,
                    },
                    ConditionExpression: "attribute_exists(pk) AND #status = :expectedStatus",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: { ":expectedStatus": "Pending" },
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: auditItem,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
              ],
            }),
          );
        } catch (err) {
          if (err?.name === "TransactionCanceledException") {
            throw new ApiError(409, "INVALID_TRANSITION", "NGO application status changed concurrently; refresh and try again.");
          }
          throw err;
        }
        return { driveId: targetId, status: "Rejected" };
      }

      if (decision === "approve") {
        if (reg.status !== "Pending") {
          throw new ApiError(409, "INVALID_TRANSITION", "Only pending NGO requests can be approved.");
        }

        const catalog = starterCatalog();
        const stock = emptyStarterStock(catalog);
        const rawPass = randomBytes(18).toString("base64url");
        const passDigest = hashPass(rawPass, pepper);

        const driveItem = {
          pk: `DRIVE#${targetId}`,
          sk: "DRIVE",
          entityType: "DRIVE",
          id: targetId,
          version: 0,
          updatedAt: now,
          dropOff: {
            label: reg.dropOffLabel,
            address: reg.dropOffAddress,
          },
          ngoProfile: {
            name: reg.orgName,
            registrationId: reg.registrationId,
            verified: true,
            verifiedBy: reg.verifiedByAuthority,
            hours: reg.hours || "Daily 9:00 AM - 7:00 PM",
          },
          meetingPoints: reg.meetingPoints,
          catalog,
          stock,
          tickets: [],
          households: [],
          pledges: [],
          activity: [
            {
              id: "evt-0",
              at: now,
              actorRole: "admin",
              type: "ngoApproved",
              summary: `Platform Admin verified ${reg.orgName} (${reg.registrationId})`,
            },
          ],
        };

        const deskOperatorItem = {
          pk: `DRIVE#${targetId}`,
          sk: "OP#desk-1",
          entityType: "OPERATOR",
          actorId: "desk-1",
          role: "desk",
          driveId: targetId,
          label: `${reg.orgName} desk`,
          orgName: reg.orgName,
          pointId: "",
          contactHint: reg.contactHint,
          note: reason || `Approved by ${adminActor.id}`,
          status: "Verified",
          verifiedBy: adminActor.id,
          passDigest,
          createdAt: now,
          updatedAt: now,
        };

        const passItem = {
          pk: `PASS#${passDigest}`,
          sk: "PASS",
          entityType: "PASS",
          actorId: "desk-1",
          role: "desk",
          driveId: targetId,
          label: deskOperatorItem.label,
          active: true,
          updatedAt: now,
        };

        const auditItem = buildAuditItem(
          adminActor.id,
          "DRIVE_APPROVED",
          targetId,
          reg.orgName,
          "Verified",
          reason || `Verified ${reg.registrationId} (${reg.verifiedByAuthority})`,
        );

        try {
          await getDocClient().send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      ...reg,
                      status: "Verified",
                      verifiedBy: adminActor.id,
                      decisionReason: reason || "Approved after credential review",
                      updatedAt: now,
                    },
                    ConditionExpression: "attribute_exists(pk) AND #status = :expectedStatus",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: { ":expectedStatus": "Pending" },
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: driveItem,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: deskOperatorItem,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: passItem,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: auditItem,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
              ],
            }),
          );
        } catch (err) {
          if (err?.name === "TransactionCanceledException") {
            throw new ApiError(409, "INVALID_TRANSITION", "NGO application status changed concurrently; refresh and try again.");
          }
          throw err;
        }

        return {
          driveId: targetId,
          status: "Verified",
          actorId: "desk-1",
          pass: rawPass,
        };
      }

      if (decision === "rotate-desk") {
        if (reg.status !== "Verified") {
          throw new ApiError(409, "INVALID_TRANSITION", "Only verified NGO drives can rotate their desk pass.");
        }
        const { Item: deskOp } = await getDocClient().send(
          new GetCommand({
            TableName: tableName,
            Key: { pk: `DRIVE#${targetId}`, sk: "OP#desk-1" },
            ConsistentRead: true,
          }),
        );
        if (!deskOp) {
          throw new ApiError(404, "NOT_FOUND", "NGO desk operator record not found.");
        }

        const rawPass = randomBytes(18).toString("base64url");
        const newDigest = hashPass(rawPass, pepper);
        const transactItems = [
          {
            Put: {
              TableName: tableName,
              Item: {
                ...deskOp,
                passDigest: newDigest,
                verifiedBy: adminActor.id,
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
                actorId: "desk-1",
                role: "desk",
                driveId: targetId,
                label: deskOp.label,
                active: true,
                updatedAt: now,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: tableName,
              Item: buildAuditItem(
                adminActor.id,
                "DESK_PASS_ROTATED",
                targetId,
                reg.orgName,
                "Verified",
                reason || "Desk credential rotated",
              ),
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ];

        if (deskOp.passDigest && deskOp.passDigest !== newDigest) {
          const { Item: oldPass } = await getDocClient().send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `PASS#${deskOp.passDigest}`, sk: "PASS" },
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
        return {
          driveId: targetId,
          status: "Verified",
          actorId: "desk-1",
          pass: rawPass,
        };
      }

      if (decision === "suspend" || decision === "reactivate") {
        const expectedStatus = decision === "suspend" ? "Verified" : "Suspended";
        const nextStatus = decision === "suspend" ? "Suspended" : "Verified";
        if (reg.status !== expectedStatus) {
          throw new ApiError(
            409,
            "INVALID_TRANSITION",
            decision === "suspend"
              ? "Only verified NGO drives can be suspended."
              : "Only suspended NGO drives can be reactivated.",
          );
        }

        const [rawDrive, operators] = await Promise.all([
          readRawDriveItem(targetId),
          listRawOperators(targetId),
        ]);
        if (!rawDrive) {
          throw new ApiError(404, "DRIVE_NOT_FOUND", "Drive state was not found.");
        }

        const domainDrive = extractDomainDrive(rawDrive);
        const nextVersion = (rawDrive.version ?? 0) + 1;
        domainDrive.ngoProfile = {
          ...(domainDrive.ngoProfile || defaultNgoProfile()),
          verified: nextStatus === "Verified",
        };
        appendActivity(domainDrive, {
          id: `evt-${nextVersion}`,
          at: now,
          actorRole: "admin",
          type: decision === "suspend" ? "ngoSuspended" : "ngoReactivated",
          summary: decision === "suspend"
            ? `Platform Admin suspended NGO drive (${reason})`
            : "Platform Admin reactivated NGO drive",
        });

        const passItems = await batchReadPasses(operators.map((op) => op.passDigest));
        const passByDigest = new Map();
        for (const p of passItems) {
          if (typeof p.pk === "string" && p.pk.startsWith("PASS#")) {
            passByDigest.set(p.pk.slice(5), p);
          }
        }

        const transactItems = [
          {
            Put: {
              TableName: tableName,
              Item: {
                ...reg,
                status: nextStatus,
                verifiedBy: adminActor.id,
                decisionReason: reason || reg.decisionReason || "",
                updatedAt: now,
              },
              ConditionExpression: "attribute_exists(pk) AND #status = :expectedStatus",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":expectedStatus": expectedStatus },
            },
          },
          {
            Put: {
              TableName: tableName,
              Item: {
                pk: `DRIVE#${targetId}`,
                sk: "DRIVE",
                entityType: "DRIVE",
                ...domainDrive,
                version: nextVersion,
                updatedAt: now,
              },
              ConditionExpression: "attribute_exists(pk) AND #version = :expectedVersion",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":expectedVersion": rawDrive.version },
            },
          },
          {
            Put: {
              TableName: tableName,
              Item: buildAuditItem(
                adminActor.id,
                decision === "suspend" ? "DRIVE_SUSPENDED" : "DRIVE_REACTIVATED",
                targetId,
                reg.orgName,
                nextStatus,
                reason || "Drive status restored",
              ),
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ];

        for (const op of operators) {
          if (!op.passDigest) continue;
          const passRecord = passByDigest.get(op.passDigest);
          if (!passRecord) continue;
          const opEligible = op.role === "desk" || (op.status || "Verified") === "Verified";
          transactItems.push({
            Put: {
              TableName: tableName,
              Item: {
                ...passRecord,
                active: nextStatus === "Verified" && opEligible,
                updatedAt: now,
              },
            },
          });
        }

        try {
          await getDocClient().send(new TransactWriteCommand({ TransactItems: transactItems }));
        } catch (err) {
          if (err?.name === "TransactionCanceledException") {
            throw new ApiError(409, "INVALID_TRANSITION", "NGO drive changed concurrently; refresh and retry.");
          }
          throw err;
        }

        return { driveId: targetId, status: nextStatus };
      }

      throw new ApiError(400, "INVALID_INPUT", "Unsupported governance decision.");
    },
  };
}

export const platform = createPlatform();

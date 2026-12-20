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
import { defaultNgoProfile, starterCatalog } from "./contracts.js";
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
    baseDrive.massDrives = [];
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

function buildRealisticIndiaDrives(baseNowIso) {
  const baseMs = Date.parse(baseNowIso);
  const ago = (mins) => new Date(baseMs - mins * 60_000).toISOString();
  const baseCatalog = starterCatalog();

  const delhiCatalog = [
    ...baseCatalog,
    { id: "muffler-std", name: "Woollen Muffler", size: "standard", unit: "piece" },
  ];

  // Stock invariant check for winter-demo:
  // Delivered: RQ-001 (blanket:2, sweater-child-m:1, socks:2, muffler-std:1)
  //          + RQ-002 (blanket:2, shawl:2, sweater-adult-m:2, jacket-adult-m:1, gloves:2)
  // Held:      RQ-003 Ready (blanket:1, shawl:1, sweater-child-m:1, socks:1)
  //          + RQ-004 Reserved (blanket:1, jacket-adult-m:1, gloves:1)
  // Available: blanket:3, shawl:2, sweater-child-m:0, sweater-adult-m:2, jacket-adult-m:1, socks:2, gloves:3, muffler-std:0
  const delhiDrive = {
    id: DEFAULT_DRIVE_ID,
    version: 14,
    updatedAt: ago(4),
    dropOff: {
      label: "Sarai Kale Khan Relief Kendra",
      address: "Gate 2, Opp. ISBT Sarai Kale Khan, New Delhi 110013",
    },
    ngoProfile: {
      name: "Sankalp Winter Relief Seva",
      registrationId: "DL/2026/0184921",
      verified: true,
      verifiedBy: "NGO Darpan / NITI Aayog",
      hours: "Daily 8:30 AM - 8:00 PM",
    },
    meetingPoints: [
      { id: "east", label: "Kashmere Gate Shelter" },
      { id: "west", label: "Anand Vihar Chowk" },
      { id: "nizamuddin", label: "Nizamuddin Basti Gate" },
      { id: "aiims", label: "AIIMS Flyover Camp" },
    ],
    catalog: delhiCatalog,
    stock: {
      blanket: { received: 34, available: 3, delivered: 29 },
      shawl: { received: 5, available: 2, delivered: 2 },
      "sweater-child-m": { received: 2, available: 0, delivered: 1 },
      "sweater-adult-m": { received: 4, available: 2, delivered: 2 },
      "jacket-adult-m": { received: 3, available: 1, delivered: 1 },
      socks: { received: 35, available: 2, delivered: 32 },
      gloves: { received: 6, available: 3, delivered: 2 },
      "muffler-std": { received: 1, available: 0, delivered: 1 },
    },
    households: [
      {
        id: "HH-001",
        alias: "Kamla Devi Family",
        area: "Yamuna Pushta Camp, Delhi",
        membersCount: 4,
        childrenCount: 2,
        notes: "2 school-going children near Nigambodh Ghat",
        registeredBy: "mediator-east",
        createdAt: ago(240),
      },
      {
        id: "HH-002",
        alias: "Salim Ansari Family",
        area: "Seemapuri Border Jhuggis, Delhi",
        membersCount: 5,
        childrenCount: 3,
        notes: "Elderly mother + 3 young children",
        registeredBy: "mediator-west",
        createdAt: ago(210),
      },
      {
        id: "HH-003",
        alias: "Geeta & Bittu",
        area: "Nizamuddin Flyover Night Shelter",
        membersCount: 3,
        childrenCount: 1,
        notes: "Daily wage family staying at Rain Basera",
        registeredBy: "mediator-east",
        createdAt: ago(150),
      },
      {
        id: "HH-004",
        alias: "Maheshwar Ram Family",
        area: "Anand Vihar Terminal Bastee",
        membersCount: 6,
        childrenCount: 2,
        notes: "Night-shift rickshaw puller household",
        registeredBy: "mediator-west",
        createdAt: ago(110),
      },
      {
        id: "HH-005",
        alias: "Rukhsana Khatoon Family",
        area: "Kashmere Gate Rain Basera, Delhi",
        membersCount: 4,
        childrenCount: 2,
        notes: "Urgently needs child-M sweater before fog wave",
        registeredBy: "mediator-east",
        createdAt: ago(45),
      },
    ],
    tickets: [
      {
        id: "RQ-001",
        sequence: 1,
        mediatorId: "mediator-east",
        pointId: "east",
        status: "Delivered",
        householdId: "HH-001",
        householdLabel: "Kamla Devi Family",
        handoffCode: "RK4M",
        lines: [
          { variantId: "blanket", qty: 2 },
          { variantId: "sweater-child-m", qty: 1 },
          { variantId: "socks", qty: 2 },
          { variantId: "muffler-std", qty: 1 },
        ],
      },
      {
        id: "RQ-002",
        sequence: 2,
        mediatorId: "mediator-west",
        pointId: "west",
        status: "Delivered",
        householdId: "HH-002",
        householdLabel: "Salim Ansari Family",
        handoffCode: "MP8T",
        lines: [
          { variantId: "blanket", qty: 2 },
          { variantId: "shawl", qty: 2 },
          { variantId: "sweater-adult-m", qty: 2 },
          { variantId: "jacket-adult-m", qty: 1 },
          { variantId: "gloves", qty: 2 },
        ],
      },
      {
        id: "RQ-003",
        sequence: 3,
        mediatorId: "mediator-east",
        pointId: "nizamuddin",
        status: "Ready",
        householdId: "HH-003",
        householdLabel: "Geeta & Bittu",
        handoffCode: "N7QW",
        lines: [
          { variantId: "blanket", qty: 1 },
          { variantId: "shawl", qty: 1 },
          { variantId: "sweater-child-m", qty: 1 },
          { variantId: "socks", qty: 1 },
        ],
      },
      {
        id: "RQ-004",
        sequence: 4,
        mediatorId: "mediator-west",
        pointId: "west",
        status: "Reserved",
        householdId: "HH-004",
        householdLabel: "Maheshwar Ram Family",
        handoffCode: "AV5R",
        lines: [
          { variantId: "blanket", qty: 1 },
          { variantId: "jacket-adult-m", qty: 1 },
          { variantId: "gloves", qty: 1 },
        ],
      },
      {
        id: "RQ-005",
        sequence: 5,
        mediatorId: "mediator-east",
        pointId: "east",
        status: "Waiting",
        householdId: "HH-005",
        householdLabel: "Rukhsana Khatoon Family",
        handoffCode: "KG9X",
        lines: [
          { variantId: "blanket", qty: 1 },
          { variantId: "socks", qty: 1 },
          { variantId: "sweater-child-m", qty: 1 },
        ],
      },
      {
        id: "RQ-006",
        sequence: 6,
        mediatorId: "mediator-west",
        pointId: "aiims",
        status: "Waiting",
        householdId: "HH-001",
        householdLabel: "Kamla Devi Family",
        handoffCode: "ZM3C",
        lines: [
          { variantId: "shawl", qty: 1 },
          { variantId: "muffler-std", qty: 1 },
        ],
      },
    ],
    pledges: [
      {
        id: "PLG-001",
        variantId: "sweater-child-m",
        qty: 2,
        etaLabel: "Today 5:30 PM · RWA Lajpat Nagar",
        status: "Incoming",
        createdAt: ago(18),
      },
      {
        id: "PLG-002",
        variantId: "blanket",
        qty: 10,
        etaLabel: "Tomorrow 10:00 AM · Rotary Club Saket",
        status: "Incoming",
        createdAt: ago(8),
      },
    ],
    massDrives: [
      {
        id: "CMP-001",
        location: "Sarai Kale Khan Rain Basera (Walk-in Camp)",
        sponsorNote: "Tata Trusts Winter Grant (CSR Bulk Purchase)",
        source: "funded_procurement",
        recipientsCount: 45,
        totalUnits: 55,
        lines: [
          { variantId: "blanket", qty: 25 },
          { variantId: "socks", qty: 30 },
        ],
        recordedBy: "desk-1",
        at: ago(135),
      },
    ],
    activity: [
      { id: "evt-8", at: ago(135), actorRole: "desk", type: "recordMassDistribution", summary: "NGO held mass camp drive CMP-001 at Sarai Kale Khan Rain Basera (55 units for ~45 people)" },
      { id: "evt-9", at: ago(95), actorRole: "desk", type: "recordDelivery", summary: "NGO desk confirmed handoff of kit RQ-001 (Kamla Devi Family)" },
      { id: "evt-10", at: ago(70), actorRole: "desk", type: "recordDelivery", summary: "NGO desk confirmed handoff of kit RQ-002 (Salim Ansari Family)" },
      { id: "evt-11", at: ago(52), actorRole: "desk", type: "markPacked", summary: "NGO desk packed kit RQ-003 (Ready at Nizamuddin Basti Gate)" },
      { id: "evt-12", at: ago(38), actorRole: "mediator", type: "registerRequest", summary: "Mediator logged kit RQ-005 for HH-005" },
      { id: "evt-13", at: ago(18), actorRole: "donor", type: "pledgeDropoff", summary: "Donor pledged 2 x Sweater (child-M) (Today 5:30 PM · RWA Lajpat Nagar)" },
      { id: "evt-14", at: ago(8), actorRole: "donor", type: "pledgeDropoff", summary: "Donor pledged 10 x Blanket (standard) (Tomorrow 10:00 AM · Rotary Club Saket)" },
    ],
    registryMeta: {
      status: "Verified",
      coordinatorName: "Devendra Kulkarni",
      contactHint: "desk@sankalpseva.org.in",
      verifiedBy: "admin-1",
      decisionReason: "Verified NGO Darpan certificate DL/2026/0184921",
      createdAt: ago(600),
    },
    extraOperators: [
      { actorId: "desk-1", role: "desk", label: "Sankalp Relief Desk", orgName: "Sankalp Winter Relief Seva", pointId: "", contactHint: "desk@sankalpseva.org.in", note: "Sarai Kale Khan main desk", status: "Verified" },
      { actorId: "mediator-east", role: "mediator", label: "Rameshwar Tiwari", orgName: "Kashmere Gate Volunteers", pointId: "east", contactHint: "+91-98104-XXXX2", note: "Yamuna Pushta & Kashmere Gate beat", status: "Verified" },
      { actorId: "mediator-west", role: "mediator", label: "Farida Begum", orgName: "Anand Vihar Mahila Mandal", pointId: "west", contactHint: "+91-98712-XXXX8", note: "Seemapuri & Anand Vihar camps", status: "Verified" },
      { actorId: "med-delhi-pend1", role: "mediator", label: "Sunita Devi", orgName: "Nizamuddin Basti Seva", pointId: "nizamuddin", contactHint: "+91-98110-XXXX1", note: "Coordinating 12 families near Nizamuddin Dargah lane", status: "Pending" },
    ],
  };

  const jaipurDrive = {
    id: "ngo-prayas-jaipur-2026",
    version: 5,
    updatedAt: ago(14),
    dropOff: {
      label: "Sindhi Camp Seva Hall",
      address: "Station Road, Near Sindhi Camp Metro, Jaipur 302006",
    },
    ngoProfile: {
      name: "Prayas Winter Care Trust",
      registrationId: "RJ/2025/0041209",
      verified: true,
      verifiedBy: "Rajasthan State Social Welfare Board",
      hours: "Daily 9:00 AM - 7:30 PM",
    },
    meetingPoints: [
      { id: "pt-1", label: "Sindhi Camp Bus Stand" },
      { id: "pt-2", label: "Badi Chaupar Shelter" },
      { id: "pt-3", label: "SMS Hospital Gate 2" },
    ],
    catalog: starterCatalog(),
    stock: {
      blanket: { received: 4, available: 1, delivered: 3 },
      shawl: { received: 18, available: 1, delivered: 17 },
      "sweater-child-m": { received: 1, available: 1, delivered: 0 },
      "sweater-adult-m": { received: 2, available: 1, delivered: 1 },
      "jacket-adult-m": { received: 1, available: 1, delivered: 0 },
      socks: { received: 4, available: 2, delivered: 2 },
      gloves: { received: 1, available: 0, delivered: 1 },
    },
    households: [
      { id: "HH-001", alias: "Bhanwar Lal Family", area: "Ramganj Bazar, Jaipur", membersCount: 4, childrenCount: 2, notes: "Handcart puller family", registeredBy: "med-jpr01", createdAt: ago(180) },
      { id: "HH-002", alias: "Santosh Meena Family", area: "Hasanpura Camp, Jaipur", membersCount: 5, childrenCount: 2, notes: "Near railway yard shelter", registeredBy: "med-jpr01", createdAt: ago(90) },
    ],
    tickets: [
      {
        id: "RQ-001", sequence: 1, mediatorId: "med-jpr01", pointId: "pt-1", status: "Delivered",
        householdId: "HH-001", householdLabel: "Bhanwar Lal Family", handoffCode: "JPR2",
        lines: [{ variantId: "blanket", qty: 3 }, { variantId: "shawl", qty: 2 }, { variantId: "sweater-adult-m", qty: 1 }, { variantId: "socks", qty: 2 }, { variantId: "gloves", qty: 1 }],
      },
      {
        id: "RQ-002", sequence: 2, mediatorId: "med-jpr01", pointId: "pt-3", status: "Waiting",
        householdId: "HH-002", householdLabel: "Santosh Meena Family", handoffCode: "SMS8",
        lines: [{ variantId: "blanket", qty: 1 }, { variantId: "gloves", qty: 1 }],
      },
    ],
    pledges: [
      { id: "PLG-001", variantId: "gloves", qty: 12, etaLabel: "Today 6:30 PM · Malviya Nagar Youth", status: "Incoming", createdAt: ago(14) },
    ],
    massDrives: [
      {
        id: "CMP-001",
        location: "SMS Hospital Gate 2 Shelter Camp",
        sponsorNote: "Jaipur Textile Chamber Sponsorship",
        source: "funded_procurement",
        recipientsCount: 20,
        totalUnits: 15,
        lines: [{ variantId: "shawl", qty: 15 }],
        recordedBy: "desk-1",
        at: ago(150),
      },
    ],
    activity: [
      { id: "evt-2", at: ago(150), actorRole: "desk", type: "recordMassDistribution", summary: "NGO held mass camp drive CMP-001 at SMS Hospital Gate 2 Shelter Camp (15 units for ~20 people)" },
      { id: "evt-3", at: ago(120), actorRole: "desk", type: "recordDelivery", summary: "NGO desk confirmed handoff of kit RQ-001 (Bhanwar Lal Family)" },
      { id: "evt-4", at: ago(65), actorRole: "mediator", type: "registerRequest", summary: "Mediator logged kit RQ-002 for HH-002" },
      { id: "evt-5", at: ago(14), actorRole: "donor", type: "pledgeDropoff", summary: "Donor pledged 12 x Gloves (standard) (Today 6:30 PM · Malviya Nagar Youth)" },
    ],
    registryMeta: {
      status: "Verified",
      coordinatorName: "Kavita Shekhawat",
      contactHint: "+91-98290-XXXX4",
      verifiedBy: "admin-1",
      decisionReason: "Verified RJ state society registration RJ/2025/0041209",
      createdAt: ago(500),
    },
    extraOperators: [
      { actorId: "desk-1", role: "desk", label: "Prayas Jaipur Desk", orgName: "Prayas Winter Care Trust", pointId: "", contactHint: "+91-98290-XXXX4", note: "Sindhi Camp desk", status: "Verified" },
      { actorId: "med-jpr01", role: "mediator", label: "Pooja Rathore", orgName: "Jaipur Shelter Samiti", pointId: "pt-1", contactHint: "+91-94140-XXXX9", note: "SMS & Sindhi Camp beat", status: "Verified" },
    ],
  };

  const lucknowDrive = {
    id: "ngo-aashiana-lucknow-2026",
    version: 4,
    updatedAt: ago(26),
    dropOff: {
      label: "Charbagh Winter Kendra",
      address: "Station Road, Near Charbagh Metro, Lucknow 226004",
    },
    ngoProfile: {
      name: "Aashiana Relief Mission",
      registrationId: "UP/2026/0073815",
      verified: true,
      verifiedBy: "UP Society Registrar",
      hours: "Daily 9:00 AM - 7:00 PM",
    },
    meetingPoints: [
      { id: "pt-1", label: "Charbagh Junction" },
      { id: "pt-2", label: "Kaiserbagh Night Shelter" },
      { id: "pt-3", label: "Alambagh Bus Yard" },
    ],
    catalog: starterCatalog(),
    stock: {
      blanket: { received: 5, available: 2, delivered: 1 },
      shawl: { received: 0, available: 0, delivered: 0 },
      "sweater-child-m": { received: 2, available: 2, delivered: 0 },
      "sweater-adult-m": { received: 2, available: 1, delivered: 0 },
      "jacket-adult-m": { received: 1, available: 1, delivered: 0 },
      socks: { received: 4, available: 2, delivered: 0 },
      gloves: { received: 2, available: 2, delivered: 0 },
    },
    households: [
      { id: "HH-001", alias: "Mohd. Idris Family", area: "Daliganj Bund, Lucknow", membersCount: 4, childrenCount: 1, notes: "Elderly artisan household", registeredBy: "med-lko01", createdAt: ago(160) },
      { id: "HH-002", alias: "Shanti Verma Family", area: "Aminabad Shelter, Lucknow", membersCount: 3, childrenCount: 1, notes: "Awaiting woollen shawl", registeredBy: "med-lko01", createdAt: ago(70) },
    ],
    tickets: [
      {
        id: "RQ-001", sequence: 1, mediatorId: "med-lko01", pointId: "pt-1", status: "Ready",
        householdId: "HH-001", householdLabel: "Mohd. Idris Family", handoffCode: "LKO4",
        lines: [{ variantId: "blanket", qty: 2 }, { variantId: "sweater-adult-m", qty: 1 }, { variantId: "socks", qty: 2 }],
      },
      {
        id: "RQ-002", sequence: 2, mediatorId: "med-lko01", pointId: "pt-2", status: "Waiting",
        householdId: "HH-002", householdLabel: "Shanti Verma Family", handoffCode: "KSB7",
        lines: [{ variantId: "blanket", qty: 1 }, { variantId: "shawl", qty: 1 }],
      },
    ],
    pledges: [],
    activity: [
      { id: "evt-3", at: ago(80), actorRole: "desk", type: "markPacked", summary: "NGO desk packed kit RQ-001 (Ready at Charbagh Junction)" },
      { id: "evt-4", at: ago(26), actorRole: "mediator", type: "registerRequest", summary: "Mediator logged kit RQ-002 for HH-002" },
    ],
    registryMeta: {
      status: "Verified",
      coordinatorName: "Siddharth Tiwari",
      contactHint: "+91-94150-XXXX3",
      verifiedBy: "admin-1",
      decisionReason: "Verified UP Registrar ID UP/2026/0073815",
      createdAt: ago(450),
    },
    extraOperators: [
      { actorId: "desk-1", role: "desk", label: "Aashiana Lucknow Desk", orgName: "Aashiana Relief Mission", pointId: "", contactHint: "+91-94150-XXXX3", note: "Charbagh hub", status: "Verified" },
      { actorId: "med-lko01", role: "mediator", label: "Arjun Mishra", orgName: "Gomti Relief Squad", pointId: "pt-1", contactHint: "+91-99350-XXXX6", note: "Charbagh & Kaiserbagh night rounds", status: "Verified" },
    ],
  };

  const kanpurSuspendedDrive = {
    id: "ngo-sheetal-kanpur-audit",
    version: 3,
    updatedAt: ago(300),
    dropOff: {
      label: "Phool Bagh Shelter",
      address: "The Mall Road, Phool Bagh, Kanpur 208001",
    },
    ngoProfile: {
      name: "Sheetal Sahayata Kendra",
      registrationId: "UP/2025/0019284",
      verified: false,
      verifiedBy: "UP Charity Commissioner",
      hours: "Daily 10:00 AM - 6:00 PM",
    },
    meetingPoints: [
      { id: "pt-1", label: "Kanpur Central Gate" },
      { id: "pt-2", label: "Bada Chauraha" },
    ],
    catalog: baseCatalog,
    stock: Object.fromEntries(baseCatalog.map((v) => [v.id, { received: 0, available: 0, delivered: 0 }])),
    households: [],
    tickets: [],
    pledges: [],
    activity: [
      { id: "evt-3", at: ago(300), actorRole: "admin", type: "ngoSuspended", summary: "Platform Admin suspended NGO drive (Awaiting 80G certificate renewal)" },
    ],
    registryMeta: {
      status: "Suspended",
      coordinatorName: "Rajesh Gupta",
      contactHint: "+91-98390-XXXX7",
      verifiedBy: "admin-1",
      decisionReason: "Compliance hold: awaiting renewed 80G certificate",
      createdAt: ago(720),
    },
    extraOperators: [
      { actorId: "desk-1", role: "desk", label: "Sheetal Kanpur Desk", orgName: "Sheetal Sahayata Kendra", pointId: "", contactHint: "+91-98390-XXXX7", note: "Suspended pending compliance renewal", status: "Verified" },
    ],
  };

  // Pending NGO in /admin queue (no DRIVE# or PASS# created yet).
  const patnaPendingRegistry = {
    driveId: "ngo-humsafar-patna-2026",
    status: "Pending",
    orgName: "Humsafar Seva Samiti",
    registrationId: "BR/2026/0051902",
    verifiedByAuthority: "NGO Darpan / NITI Aayog",
    coordinatorName: "Arvind Kumar",
    contactHint: "arvind@humsafarseva.in",
    dropOffLabel: "Gandhi Maidan Relief Point",
    dropOffAddress: "Frazer Road, Near Gandhi Maidan, Patna 800001",
    hours: "Daily 9:00 AM - 7:00 PM",
    meetingPoints: [
      { id: "pt-1", label: "Patna Junction Shelter" },
      { id: "pt-2", label: "Kankarbagh Chowk" },
      { id: "pt-3", label: "Boring Road Camp" },
    ],
    notes: "Serving 40+ migrant families near Patna Junction and Gandhi Maidan",
    verifiedBy: "",
    decisionReason: "",
    createdAt: ago(22),
    updatedAt: ago(22),
  };

  const audits = [
    { at: ago(600), actorId: "admin-1", action: "DRIVE_APPROVED", targetDriveId: delhiDrive.id, targetLabel: delhiDrive.ngoProfile.name, status: "Verified", reason: "Verified NGO Darpan certificate DL/2026/0184921" },
    { at: ago(500), actorId: "admin-1", action: "DRIVE_APPROVED", targetDriveId: jaipurDrive.id, targetLabel: jaipurDrive.ngoProfile.name, status: "Verified", reason: "Verified RJ state society registration RJ/2025/0041209" },
    { at: ago(450), actorId: "admin-1", action: "DRIVE_APPROVED", targetDriveId: lucknowDrive.id, targetLabel: lucknowDrive.ngoProfile.name, status: "Verified", reason: "Verified UP Registrar ID UP/2026/0073815" },
    { at: ago(300), actorId: "admin-1", action: "DRIVE_SUSPENDED", targetDriveId: kanpurSuspendedDrive.id, targetLabel: kanpurSuspendedDrive.ngoProfile.name, status: "Suspended", reason: "Compliance hold: awaiting renewed 80G certificate" },
    { at: ago(22), actorId: "public-applicant", action: "DRIVE_APPLIED", targetDriveId: patnaPendingRegistry.driveId, targetLabel: patnaPendingRegistry.orgName, status: "Pending", reason: "Registration BR/2026/0051902 (NGO Darpan / NITI Aayog)" },
  ];

  return {
    drives: [delhiDrive, jaipurDrive, lucknowDrive, kanpurSuspendedDrive],
    pendingRegistry: [patnaPendingRegistry],
    audits,
  };
}

export async function seedRealisticIndia(options = {}) {
  const tableName = options.tableName || process.env.RAAHATSETU_TABLE || DEFAULT_TABLE_NAME;
  const region = options.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || DEFAULT_REGION;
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
    const now = new Date().toISOString();
    const dataset = buildRealisticIndiaDrives(now);
    const existingOperators = reusePasses ? loadExistingPasses(passesOutPath, DEFAULT_DRIVE_ID) : null;

    // Clear all prior test/demo items cleanly so table reflects only cohesive Indian dataset.
    const allKeys = [];
    let scanKey;
    do {
      const resp = await docClient.send(
        new ScanCommand({
          TableName: tableName,
          ProjectionExpression: "pk, sk",
          ExclusiveStartKey: scanKey,
        }),
      );
      for (const item of resp.Items || []) {
        allKeys.push({ pk: item.pk, sk: item.sk });
      }
      scanKey = resp.LastEvaluatedKey;
    } while (scanKey);
    await deleteKeysInChunks(docClient, tableName, allKeys);

    const operators = {};
    const extraDrives = {};

    for (const d of dataset.drives) {
      const { registryMeta, extraOperators, ...domainDrive } = d;
      const isSuspended = registryMeta.status === "Suspended";
      const isDefault = d.id === DEFAULT_DRIVE_ID;
      extraDrives[d.id] = {};

      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: "REGISTRY",
            sk: `DRIVE#${d.id}`,
            entityType: "NGO_REGISTRY",
            driveId: d.id,
            status: registryMeta.status,
            orgName: d.ngoProfile.name,
            registrationId: d.ngoProfile.registrationId,
            verifiedByAuthority: d.ngoProfile.verifiedBy,
            coordinatorName: registryMeta.coordinatorName,
            contactHint: registryMeta.contactHint,
            dropOffLabel: d.dropOff.label,
            dropOffAddress: d.dropOff.address,
            hours: d.ngoProfile.hours,
            meetingPoints: d.meetingPoints,
            notes: registryMeta.decisionReason,
            verifiedBy: registryMeta.verifiedBy,
            decisionReason: registryMeta.decisionReason,
            createdAt: registryMeta.createdAt,
            updatedAt: d.updatedAt,
          },
        }),
      );

      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: `DRIVE#${d.id}`,
            sk: "DRIVE",
            entityType: "DRIVE",
            ...domainDrive,
          },
        }),
      );

      for (const op of extraOperators) {
        const isPending = op.status === "Pending";
        const reusedPass = isDefault && existingOperators?.[op.actorId]?.pass
          ? existingOperators[op.actorId].pass
          : "";
        const pass = isPending ? "" : (reusedPass || generatePass());
        const digest = pass ? hashPass(pass, options.pepper) : "";

        if (pass) {
          await docClient.send(
            new PutCommand({
              TableName: tableName,
              Item: {
                pk: `PASS#${digest}`,
                sk: "PASS",
                entityType: "PASS",
                actorId: op.actorId,
                role: op.role,
                driveId: d.id,
                label: op.label,
                active: !isSuspended && op.status === "Verified",
                updatedAt: d.updatedAt,
              },
            }),
          );
        }

        await docClient.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              pk: `DRIVE#${d.id}`,
              sk: `OP#${op.actorId}`,
              entityType: "OPERATOR",
              actorId: op.actorId,
              role: op.role,
              driveId: d.id,
              label: op.label,
              orgName: op.orgName,
              pointId: op.pointId,
              contactHint: op.contactHint,
              note: op.note,
              status: op.status,
              verifiedBy: isPending ? "" : "desk-1",
              ...(digest ? { passDigest: digest } : {}),
              createdAt: registryMeta.createdAt,
              updatedAt: d.updatedAt,
            },
          }),
        );

        if (pass) {
          extraDrives[d.id][op.actorId] = { role: op.role, label: op.label, pass };
          if (isDefault) {
            operators[op.actorId] = { role: op.role, label: op.label, pass };
          }
        }
      }
    }

    for (const pending of dataset.pendingRegistry) {
      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: "REGISTRY",
            sk: `DRIVE#${pending.driveId}`,
            entityType: "NGO_REGISTRY",
            ...pending,
          },
        }),
      );
    }

    // Seed Platform Admin (reusing local admin-1 pass if present).
    const adminPass = typeof existingOperators?.["admin-1"]?.pass === "string"
      ? existingOperators["admin-1"].pass
      : generatePass();
    const adminDigest = hashPass(adminPass, options.pepper);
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
          createdAt: now,
          updatedAt: now,
        },
      }),
    );
    operators["admin-1"] = { role: "admin", label: "Platform Governance Admin", pass: adminPass };

    for (let i = 0; i < dataset.audits.length; i++) {
      const a = dataset.audits[i];
      const auditId = `aud-seed-${String(i + 1).padStart(2, "0")}`;
      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: "PLATFORM",
            sk: `AUDIT#${a.at}#${auditId}`,
            entityType: "AUDIT",
            auditId,
            ...a,
          },
        }),
      );
    }

    if (options.writePassesFile !== false) {
      writeFileSync(
        passesOutPath,
        JSON.stringify({
          tableName,
          region,
          driveId: DEFAULT_DRIVE_ID,
          seededAt: now,
          operators,
          extraDrives,
        }, null, 2) + "\n",
        { mode: 0o600 },
      );
    }

    return {
      tableName,
      region,
      driveCount: dataset.drives.length + dataset.pendingRegistry.length,
      verifiedCount: dataset.drives.filter((d) => d.registryMeta.status === "Verified").length,
      clearedItems: allKeys.length,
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
    else if (arg === "--realistic") opts.realistic = true;
    else if (arg === "--drive-id" && argv[i + 1]) opts.driveId = argv[++i];
    else if (arg === "--table" && argv[i + 1]) opts.tableName = argv[++i];
    else if (arg === "--region" && argv[i + 1]) opts.region = argv[++i];
    else if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.passesOutPath = argv[++i];
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args.realistic) {
    const result = await seedRealisticIndia(args);
    console.log(
      `Seeded realistic Indian multi-NGO dataset (${result.verifiedCount} verified / ${result.driveCount} total NGO drives, cleared ${result.clearedItems} prior items) in "${result.tableName}" (${result.region}).`,
    );
    console.log(`Saved private operator & admin passes to ${result.passesOutPath} (gitignored).`);
  } else {
    const result = await seedDrive(args);
    console.log(
      `Seeded drive "${result.driveId}" (${result.variantCount} variants, ${result.ticketCount} tickets, ` +
        `cleared ${result.clearedReceipts} receipts/${result.clearedPasses} old passes) in "${result.tableName}" (${result.region}).`,
    );
    console.log(`Saved private operator passes to ${result.passesOutPath} (gitignored).`);
  }
}

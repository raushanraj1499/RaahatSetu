import { randomBytes } from "node:crypto";
import { ApiError, extendedLimits, limits } from "./contracts.js";

function generateHandoffCode() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(4);
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

function validateLines(lines, catalogIds) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > limits.linesPerTicket) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      `A household request must include 1 to ${limits.linesPerTicket} items.`,
    );
  }

  const seenVariants = new Set();
  const normalized = [];

  for (const line of lines) {
    if (!line || typeof line !== "object" || Array.isArray(line)) {
      throw new ApiError(400, "INVALID_INPUT", "Each request line must be an item and quantity.");
    }
    const { variantId, qty } = line;
    if (typeof variantId !== "string" || !catalogIds.has(variantId)) {
      throw new ApiError(400, "INVALID_INPUT", "Choose known catalog items only.");
    }
    if (seenVariants.has(variantId)) {
      throw new ApiError(400, "INVALID_INPUT", "List each item variant only once per household.");
    }
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw new ApiError(400, "INVALID_INPUT", "Enter a positive whole quantity for each item.");
    }
    seenVariants.add(variantId);
    normalized.push({ variantId, qty });
  }

  return normalized;
}

function requireMediator(actor) {
  if (!actor || typeof actor.id !== "string" || actor.id.length === 0) {
    throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
  }
  if (actor.role !== "mediator") {
    throw new ApiError(403, "FORBIDDEN", "Only mediators can register households or requests.");
  }
}

export function registerHousehold(drive, actor, payload) {
  requireMediator(actor);
  if (!drive || !Array.isArray(drive.tickets)) {
    throw new ApiError(500, "INTERNAL", "Invalid drive structure.");
  }
  const existingHouseholds = Array.isArray(drive.households) ? drive.households : [];
  if (existingHouseholds.length >= extendedLimits.households) {
    throw new ApiError(
      409,
      "CAPACITY_EXCEEDED",
      `This drive has reached the ${extendedLimits.households}-household registry limit.`,
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ApiError(400, "INVALID_INPUT", "Supply a valid household profile.");
  }

  const alias = typeof payload.alias === "string" ? payload.alias.trim() : "";
  const area = typeof payload.area === "string" ? payload.area.trim() : "";
  const notes = typeof payload.notes === "string" ? payload.notes.trim() : "";
  const membersCount = payload.membersCount;
  const childrenCount = payload.childrenCount ?? 0;

  if (alias.length < 2 || alias.length > 48) {
    throw new ApiError(400, "INVALID_INPUT", "Enter a household label or reference (2 to 48 characters).");
  }
  if (area.length < 2 || area.length > 64) {
    throw new ApiError(400, "INVALID_INPUT", "Enter a neighborhood or gate area (2 to 64 characters).");
  }
  if (notes.length > 120) {
    throw new ApiError(400, "INVALID_INPUT", "Keep household notes within 120 characters.");
  }
  if (!Number.isSafeInteger(membersCount) || membersCount < 1 || membersCount > 20) {
    throw new ApiError(400, "INVALID_INPUT", "Household size must be between 1 and 20 members.");
  }
  if (!Number.isSafeInteger(childrenCount) || childrenCount < 0 || childrenCount > membersCount) {
    throw new ApiError(400, "INVALID_INPUT", "Children count must be between 0 and household size.");
  }

  const duplicateKey = `${alias.toLowerCase()}\u0000${area.toLowerCase()}`;
  if (existingHouseholds.some((hh) => `${hh.alias.toLowerCase()}\u0000${hh.area.toLowerCase()}` === duplicateKey)) {
    throw new ApiError(409, "DUPLICATE_HOUSEHOLD", "This household is already registered in this area.");
  }

  if (!Array.isArray(drive.households)) {
    drive.households = [];
  }
  const nextNum = drive.households.reduce((max, hh) => {
    const match = /^HH-(\d+)$/.exec(hh.id || "");
    return Math.max(max, match ? Number(match[1]) : 0);
  }, 0) + 1;
  const householdId = `HH-${String(nextNum).padStart(3, "0")}`;

  const household = {
    id: householdId,
    alias,
    area,
    membersCount,
    childrenCount,
    notes,
    registeredBy: actor.id,
    createdAt: new Date().toISOString(),
  };
  drive.households.push(household);

  return { householdId };
}

// Owner 2. Validate the lines, append one ticket, and return { ticketId }.
export function registerRequest(drive, actor, payload) {
  requireMediator(actor);
  if (!drive || !Array.isArray(drive.tickets) || !Array.isArray(drive.meetingPoints) || !Array.isArray(drive.catalog)) {
    throw new ApiError(500, "INTERNAL", "Invalid drive structure.");
  }
  if (drive.tickets.length >= limits.tickets) {
    throw new ApiError(
      409,
      "CAPACITY_EXCEEDED",
      `This drive has reached the ${limits.tickets}-ticket limit.`,
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ApiError(400, "INVALID_INPUT", "Supply a valid request payload.");
  }

  const { pointId, lines, householdId } = payload;
  const validPoints = new Set(drive.meetingPoints.map((point) => point.id));
  if (typeof pointId !== "string" || !validPoints.has(pointId)) {
    throw new ApiError(400, "INVALID_INPUT", "Choose a valid meeting point.");
  }

  let linkedHousehold = null;
  if (householdId !== undefined && householdId !== null && householdId !== "") {
    if (typeof householdId !== "string") {
      throw new ApiError(400, "INVALID_INPUT", "Choose a valid registered household.");
    }
    linkedHousehold = (drive.households || []).find((hh) => hh.id === householdId) || null;
    if (!linkedHousehold) {
      throw new ApiError(400, "INVALID_INPUT", "Register the household before linking a request.");
    }
  }

  const catalogIds = new Set(drive.catalog.map((variant) => variant.id));
  const normalizedLines = validateLines(lines, catalogIds);

  const nextSequence = drive.tickets.reduce(
    (max, ticket) => Math.max(max, Number.isInteger(ticket.sequence) ? ticket.sequence : 0),
    0,
  ) + 1;
  const ticketId = `RQ-${String(nextSequence).padStart(3, "0")}`;

  const ticket = {
    id: ticketId,
    sequence: nextSequence,
    mediatorId: actor.id,
    pointId,
    status: "Waiting",
    lines: normalizedLines,
  };

  if (linkedHousehold) {
    ticket.householdId = linkedHousehold.id;
    ticket.householdLabel = linkedHousehold.alias;
    ticket.handoffCode = generateHandoffCode();
  }

  drive.tickets.push(ticket);

  return ticket.handoffCode
    ? { ticketId, householdId: linkedHousehold.id, handoffCode: ticket.handoffCode }
    : { ticketId };
}

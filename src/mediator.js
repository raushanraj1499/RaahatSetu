import { ApiError, limits } from "./contracts.js";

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

// Owner 2. Validate the lines, append one ticket, and return { ticketId }.
export function registerRequest(drive, actor, payload) {
  if (!actor || typeof actor.id !== "string" || actor.id.length === 0) {
    throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
  }
  if (actor.role !== "mediator") {
    throw new ApiError(403, "FORBIDDEN", "Only mediators can register household requests.");
  }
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

  const { pointId, lines } = payload;
  const validPoints = new Set(drive.meetingPoints.map((point) => point.id));
  if (typeof pointId !== "string" || !validPoints.has(pointId)) {
    throw new ApiError(400, "INVALID_INPUT", "Choose a valid meeting point.");
  }

  const catalogIds = new Set(drive.catalog.map((variant) => variant.id));
  const normalizedLines = validateLines(lines, catalogIds);

  const nextSequence = drive.tickets.reduce(
    (max, ticket) => Math.max(max, Number.isInteger(ticket.sequence) ? ticket.sequence : 0),
    0,
  ) + 1;
  const ticketId = `RQ-${String(nextSequence).padStart(3, "0")}`;

  drive.tickets.push({
    id: ticketId,
    sequence: nextSequence,
    mediatorId: actor.id,
    pointId,
    status: "Waiting",
    lines: normalizedLines,
  });

  return { ticketId };
}

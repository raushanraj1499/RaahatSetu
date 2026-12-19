import { createHash } from "node:crypto";
import { ApiError, limits, unfinished } from "./contracts.js";
import { variantKey } from "./matching.js";

const maxVariantLabelLength = 64;

function addVariant(drive, payload) {
  const labels = [payload?.name, payload?.size, payload?.unit]
    .map((label) => typeof label === "string" ? label.trim() : "");
  if (labels.some((label) => !label || label.length > maxVariantLabelLength)) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      `Enter a name, size, and unit of 1 to ${maxVariantLabelLength} characters each.`,
    );
  }

  const [name, size, unit] = labels;
  const variant = { name, size, unit };
  const key = variantKey(variant);
  if (drive.catalog.some((entry) => variantKey(entry) === key)) {
    throw new ApiError(409, "DUPLICATE_VARIANT", "This item, size, and unit already exist in the catalog.");
  }
  if (drive.catalog.length >= limits.variants) {
    throw new ApiError(409, "CAPACITY_EXCEEDED", `This drive has reached the ${limits.variants}-variant limit.`);
  }

  const variantId = `variant-${createHash("sha256").update(key).digest("base64url")}`;
  if (Object.hasOwn(drive.stock, variantId) || drive.catalog.some((entry) => entry.id === variantId)) {
    throw new ApiError(409, "VARIANT_ID_CONFLICT", "The generated variant ID is already in use.");
  }

  drive.catalog.push({ id: variantId, ...variant });
  drive.stock[variantId] = { received: 0, available: 0, delivered: 0 };
  return { variantId };
}

function findTicket(drive, payload) {
  const { ticketId } = payload ?? {};
  if (typeof ticketId !== "string" || !ticketId.trim()) {
    throw new ApiError(400, "INVALID_INPUT", "Supply a ticket ID.");
  }

  const ticket = drive.tickets.find((entry) => entry.id === ticketId);
  if (!ticket) {
    throw new ApiError(400, "INVALID_INPUT", "Choose a known ticket.");
  }
  return ticket;
}

function markPacked(drive, payload) {
  const ticket = findTicket(drive, payload);
  if (ticket.status !== "Reserved") {
    throw new ApiError(409, "INVALID_TRANSITION", "Only Reserved tickets can be marked packed.");
  }

  ticket.status = "Ready";
  return { ticketId: ticket.id };
}

function addKitToStock(drive, ticket, countField, errorMessage) {
  const updatedCounts = new Map();
  for (const { variantId, qty } of ticket.lines) {
    const stock = Object.hasOwn(drive.stock, variantId) ? drive.stock[variantId] : undefined;
    const current = updatedCounts.get(stock) ?? stock?.[countField];
    if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(qty) || qty <= 0 ||
        !Number.isSafeInteger(current + qty)) {
      throw new ApiError(409, "INVALID_TRANSITION", errorMessage);
    }
    updatedCounts.set(stock, current + qty);
  }

  for (const [stock, count] of updatedCounts) {
    stock[countField] = count;
  }
}

function recordDelivery(drive, payload) {
  const ticket = findTicket(drive, payload);
  if (ticket.status !== "Ready") {
    throw new ApiError(409, "INVALID_TRANSITION", "Only Ready tickets can be delivered.");
  }

  addKitToStock(drive, ticket, "delivered", "The kit's stock counts prevent delivery.");
  ticket.status = "Delivered";
  return { ticketId: ticket.id };
}

function cancelTicket(drive, payload) {
  const ticket = findTicket(drive, payload);
  if (ticket.status !== "Waiting") {
    if (ticket.status !== "Reserved" && ticket.status !== "Ready") {
      throw new ApiError(409, "INVALID_TRANSITION", "Only Waiting, Reserved, or Ready tickets can be cancelled.");
    }
    if (payload.returnCounted !== true) {
      throw new ApiError(409, "INVALID_TRANSITION", "Confirm that the full kit was counted back before cancelling.");
    }
    addKitToStock(drive, ticket, "available", "The kit's stock counts prevent a return.");
  }

  ticket.status = "Cancelled";
  return { ticketId: ticket.id };
}

// Owner 3. Validate and apply one desk action to the draft.
// Return the changed ticketId or variantId for the operation receipt.
export function applyDeskAction(drive, actor, type, payload) {
  if (!actor || typeof actor.id !== "string" || actor.id.length === 0) {
    throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
  }
  if (actor.role !== "desk") {
    throw new ApiError(403, "FORBIDDEN", "Only NGO desk operators can perform this action.");
  }
  if (type === "addVariant") {
    return addVariant(drive, payload);
  }
  if (type === "markPacked") {
    return markPacked(drive, payload);
  }
  if (type === "recordDelivery") {
    return recordDelivery(drive, payload);
  }
  if (type === "cancelTicket") {
    return cancelTicket(drive, payload);
  }
  if (type !== "confirmIntake") {
    throw unfinished("NGO desk actions");
  }

  const { variantId, qty } = payload ?? {};
  if (!drive.catalog.some((variant) => variant.id === variantId) ||
      !Object.hasOwn(drive.stock, variantId)) {
    throw new ApiError(400, "INVALID_INPUT", "Choose a known catalog variant.");
  }
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new ApiError(400, "INVALID_INPUT", "Enter a positive whole quantity.");
  }

  const stock = drive.stock[variantId];
  const received = stock.received + qty;
  const available = stock.available + qty;
  if (!Number.isSafeInteger(received) || !Number.isSafeInteger(available)) {
    throw new ApiError(400, "INVALID_INPUT", "The resulting stock counts are too large.");
  }

  stock.received = received;
  stock.available = available;
  return { variantId };
}

import { ApiError, unfinished } from "./contracts.js";

// Owner 3. Validate and apply one desk action to the draft.
// Return the changed ticketId or variantId for the operation receipt.
export function applyDeskAction(drive, actor, type, payload) {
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

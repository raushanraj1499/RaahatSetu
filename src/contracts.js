export const limits = Object.freeze({ variants: 30, tickets: 30, linesPerTicket: 6 });

export const ticketStatuses = Object.freeze([
  "Waiting", "Reserved", "Ready", "Delivered", "Cancelled",
]);

// The authenticated operator supplies the role. The request body never does.
export const actionRoles = Object.freeze({
  addVariant: "desk",
  registerRequest: "mediator",
  confirmIntake: "desk",
  markPacked: "desk",
  recordDelivery: "desk",
  cancelTicket: "desk",
});

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function unfinished(feature) {
  return new ApiError(501, "NOT_IMPLEMENTED", feature + " is not implemented in the starter.");
}

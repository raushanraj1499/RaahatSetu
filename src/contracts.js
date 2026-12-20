export const limits = Object.freeze({ variants: 30, tickets: 30, linesPerTicket: 6 });

export const extendedLimits = Object.freeze({
  households: 60,
  pledges: 25,
  activity: 30,
  applications: 25,
});

export const ticketStatuses = Object.freeze([
  "Waiting", "Reserved", "Ready", "Delivered", "Cancelled",
]);

// The authenticated operator supplies the role. The request body never does.
export const actionRoles = Object.freeze({
  addVariant: "desk",
  registerRequest: "mediator",
  registerHousehold: "mediator",
  confirmIntake: "desk",
  markPacked: "desk",
  recordDelivery: "desk",
  cancelTicket: "desk",
  clearPledge: "desk",
  updateNgoProfile: "desk",
});

export function defaultNgoProfile() {
  return {
    name: "RaahatSetu Winter Relief Collective",
    registrationId: "NGO-REG-2026-RS01",
    verified: true,
    verifiedBy: "District Winter Relief Desk",
    hours: "Daily 9:00 AM - 7:00 PM",
  };
}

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

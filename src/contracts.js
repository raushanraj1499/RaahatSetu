export const limits = Object.freeze({ variants: 30, tickets: 30, linesPerTicket: 6 });

export const extendedLimits = Object.freeze({
  households: 60,
  pledges: 25,
  activity: 30,
  applications: 25,
  pendingNgos: 30,
  mediatorsPerDrive: 30,
  auditEntries: 50,
  massDrives: 25,
});

export const driveStatuses = Object.freeze([
  "Pending", "Verified", "Suspended", "Rejected",
]);

export function isValidDriveId(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{1,39}$/.test(value);
}

export function normalizeRegistrationId(value) {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

export const ticketStatuses = Object.freeze([
  "Waiting", "Reserved", "Ready", "Delivered", "Cancelled",
]);

// The authenticated operator supplies the role. The request body never does.
export const actionRoles = Object.freeze({
  addVariant: "desk",
  registerRequest: "mediator",
  registerHousehold: "mediator",
  confirmIntake: "desk",
  confirmBatchIntake: "desk",
  markPacked: "desk",
  recordDelivery: "desk",
  deliverPartial: "desk",
  recordMassDistribution: "desk",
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

export function starterCatalog() {
  return [
    { id: "blanket", name: "Blanket", size: "standard", unit: "piece" },
    { id: "shawl", name: "Shawl", size: "standard", unit: "piece" },
    { id: "sweater-child-m", name: "Sweater", size: "child-M", unit: "piece" },
    { id: "sweater-adult-m", name: "Sweater", size: "adult-M", unit: "piece" },
    { id: "jacket-adult-m", name: "Jacket", size: "adult-M", unit: "piece" },
    { id: "socks", name: "Socks", size: "standard", unit: "pair" },
    { id: "gloves", name: "Gloves", size: "standard", unit: "pair" },
  ];
}

export function emptyStarterStock(catalog = starterCatalog()) {
  return Object.fromEntries(
    catalog.map((variant) => [variant.id, { received: 0, available: 0, delivered: 0 }]),
  );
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

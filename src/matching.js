import { defaultNgoProfile } from "./contracts.js";

// Owner 1. Variant equality, kit allocation, and public donor recommendations.

function normalizePart(value) {
  return String(value ?? "").trim().toLowerCase();
}

// Canonical key for case-insensitive, trimmed comparison of { name, size, unit }.
export function variantKey(variant) {
  return JSON.stringify([
    normalizePart(variant?.name),
    normalizePart(variant?.size),
    normalizePart(variant?.unit),
  ]);
}

function requiredByVariant(ticket) {
  const required = new Map();
  for (const line of ticket.lines ?? []) {
    if (!line || typeof line.variantId !== "string") return null;
    if (!Number.isInteger(line.qty) || line.qty <= 0) return null;
    required.set(line.variantId, (required.get(line.variantId) ?? 0) + line.qty);
  }
  return required.size > 0 ? required : null;
}

function canFill(stock, required) {
  for (const [variantId, qty] of required) {
    const entry = stock?.[variantId];
    if (!entry || entry.available < qty) return false;
  }
  return true;
}

function sortWaitingBySequence(tickets) {
  return (tickets ?? [])
    .filter((ticket) => ticket.status === "Waiting")
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

// Mutates only this draft. Visits Waiting tickets in server-assigned sequence order,
// reserves every fillable complete kit, and leaves existing non-Waiting tickets untouched.
export function allocateWaiting(drive) {
  const reservedIds = [];
  const waiting = sortWaitingBySequence(drive?.tickets);

  for (const ticket of waiting) {
    const required = requiredByVariant(ticket);
    if (!required || !canFill(drive.stock, required)) continue;

    for (const [variantId, qty] of required) {
      drive.stock[variantId].available -= qty;
    }
    ticket.status = "Reserved";
    reservedIds.push(ticket.id);
  }

  return reservedIds;
}

function findNearestGap(drive) {
  const waiting = sortWaitingBySequence(drive?.tickets);
  let best = null;

  for (const ticket of waiting) {
    const required = requiredByVariant(ticket);
    if (!required) continue;

    const deficits = [];
    let totalMissing = 0;
    for (const [variantId, qty] of required) {
      const available = drive.stock?.[variantId]?.available ?? 0;
      const missing = Math.max(0, qty - available);
      if (missing > 0) {
        deficits.push({ variantId, qty: missing });
        totalMissing += missing;
      }
    }

    if (totalMissing > 0 && (!best || totalMissing < best.totalMissing)) {
      best = { totalMissing, deficits };
    }
  }

  return best ? best.deficits : [];
}

// Returns the public projection for GET /needs using isolated copies for every simulation.
// Never mutates the input drive and excludes tickets, meeting points, stock counts, actors, and passes.
export function buildNeeds(drive) {
  const baseline = structuredClone(drive);
  const baselineReserved = allocateWaiting(baseline).length;
  const waitingCount = sortWaitingBySequence(baseline.tickets).length;

  const variants = (drive.catalog ?? []).map(({ id, name, size, unit }) => {
    let additionalKits = 0;
    if (waitingCount > 0) {
      const simulation = structuredClone(drive);
      if (!simulation.stock) simulation.stock = {};
      if (!simulation.stock[id]) {
        simulation.stock[id] = { received: 0, available: 0, delivered: 0 };
      }
      simulation.stock[id].received += 1;
      simulation.stock[id].available += 1;

      const withOneExtra = allocateWaiting(simulation).length;
      additionalKits = Math.max(0, withOneExtra - baselineReserved);
    }
    return { id, name, size, unit, additionalKits };
  });

  const allEffectsZero = variants.every((variant) => variant.additionalKits === 0);
  const nearestGap = waitingCount > 0 && allEffectsZero
    ? findNearestGap(baseline)
    : [];

  return {
    dropOff: structuredClone(drive.dropOff),
    waitingCount,
    variants,
    nearestGap,
  };
}

// Extended anonymized public relay projection for /relay (never mutates drive).
export function buildPublicRelay(drive, extras = {}) {
  const needs = buildNeeds(drive);
  const tickets = drive.tickets ?? [];
  const deliveredKits = tickets.filter((t) => t.status === "Delivered").length;
  const activeKits = tickets.filter((t) => t.status === "Reserved" || t.status === "Ready").length;
  const pledges = (drive.pledges ?? [])
    .filter((p) => p.status === "Incoming")
    .map(({ id, variantId, qty, etaLabel, createdAt }) => ({
      id,
      variantId,
      qty,
      etaLabel,
      createdAt,
    }));

  const massDrives = (drive.massDrives ?? []).map(
    ({ id, location, sponsorNote, source, recipientsCount, totalUnits, lines, at }) => ({
      id,
      location,
      sponsorNote,
      source,
      recipientsCount,
      totalUnits,
      lines: structuredClone(lines ?? []),
      at,
    }),
  );
  const massUnitsDelivered = massDrives.reduce((acc, c) => acc + (c.totalUnits ?? 0), 0);
  const massRecipientsCount = massDrives.reduce((acc, c) => acc + (c.recipientsCount ?? 0), 0);

  return {
    version: drive.version ?? 0,
    updatedAt: drive.updatedAt ?? null,
    ngoProfile: structuredClone(drive.ngoProfile || defaultNgoProfile()),
    meetingPoints: structuredClone(drive.meetingPoints ?? []),
    needs,
    stats: {
      waitingKits: needs.waitingCount,
      activeKits,
      deliveredKits,
      householdsCount: (drive.households ?? []).length,
      incomingPledgesCount: pledges.length,
      verifiedMediatorsCount: extras.verifiedMediatorsCount ?? 2,
      massDrivesCount: massDrives.length,
      massUnitsDelivered,
      massRecipientsCount,
    },
    pledges,
    massDrives: [...massDrives].reverse(),
    activity: [...(drive.activity ?? [])].slice(-15).reverse(),
  };
}

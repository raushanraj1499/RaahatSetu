import express from "express";
import { fileURLToPath } from "node:url";
import { actionRoles, ApiError, isValidDriveId } from "./contracts.js";
import { allocateWaiting, buildNeeds, buildPublicRelay } from "./matching.js";
import { registerHousehold, registerRequest } from "./mediator.js";
import { applyDeskAction } from "./desk.js";
import { DEFAULT_DRIVE_ID, platform } from "./platform.js";

const publicFiles = fileURLToPath(new URL("../public/", import.meta.url));
const MAX_SSE_TOTAL = 250;
const MAX_SSE_PER_IP = 24;

function applyAction(draft, command) {
  const { actor, type, payload } = command;
  let result;
  if (type === "registerRequest") {
    result = registerRequest(draft, actor, payload);
  } else if (type === "registerHousehold") {
    result = registerHousehold(draft, actor, payload);
  } else {
    result = applyDeskAction(draft, actor, type, payload);
  }
  if (["registerRequest", "confirmIntake", "confirmBatchIntake", "deliverPartial", "cancelTicket"].includes(type)) {
    allocateWaiting(draft);
  }
  return result;
}

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function createRateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map();
  return function checkLimit(req, _res, next) {
    const key = getClientIp(req);
    const now = Date.now();
    const record = hits.get(key);
    if (!record || now - record.start >= windowMs) {
      hits.set(key, { start: now, count: 1 });
      if (hits.size > 500) {
        for (const [k, v] of hits) {
          if (now - v.start >= windowMs) hits.delete(k);
        }
      }
      return next();
    }
    record.count += 1;
    if (record.count > max) {
      throw new ApiError(429, "RATE_LIMITED", "Too many requests; wait a moment and try again.");
    }
    next();
  };
}

function createAuthFailureTracker({ windowMs = 60_000, max = 20 } = {}) {
  const failures = new Map();
  return {
    checkAllowed(req) {
      const key = getClientIp(req);
      const record = failures.get(key);
      if (!record) return;
      if (Date.now() - record.start >= windowMs) {
        failures.delete(key);
        return;
      }
      if (record.count >= max) {
        throw new ApiError(429, "RATE_LIMITED", "Too many failed pass attempts; wait a minute before retrying.");
      }
    },
    recordFailure(req) {
      const key = getClientIp(req);
      const now = Date.now();
      const record = failures.get(key);
      if (!record || now - record.start >= windowMs) {
        failures.set(key, { start: now, count: 1 });
        if (failures.size > 500) {
          for (const [k, v] of failures) {
            if (now - v.start >= windowMs) failures.delete(k);
          }
        }
        return;
      }
      record.count += 1;
    },
    clear(req) {
      failures.delete(getClientIp(req));
    },
  };
}

function parseQueryDriveId(req) {
  const raw = req.query?.drive;
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new ApiError(400, "INVALID_INPUT", "Invalid NGO drive parameter.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!isValidDriveId(trimmed)) {
    throw new ApiError(400, "INVALID_INPUT", "Invalid NGO drive identifier.");
  }
  return trimmed;
}

export function createApp(services = platform) {
  const app = express();
  const sseClients = new Set();
  const publicWriteLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
  const authFailures = createAuthFailureTracker({ windowMs: 60_000, max: 20 });
  const defaultDriveId = process.env.RAAHATSETU_DRIVE_ID || DEFAULT_DRIVE_ID;

  function broadcastUpdate(driveId, detail = {}) {
    if (sseClients.size === 0) return;
    const room = driveId || defaultDriveId;
    const payload = JSON.stringify({ ...detail, driveId: room, at: new Date().toISOString() });
    for (const client of sseClients) {
      if (client.driveId !== room) continue;
      try {
        client.res.write(`event: drive-updated\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  app.locals.closeSseStreams = () => {
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // Ignore already-closed client sockets.
      }
    }
    sseClients.clear();
  };

  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    next();
  });

  app.get("/health", (_req, res) => res.json({ service: "raahatsetu", status: "up" }));

  app.get("/drives", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    if (typeof services.listPublicDrives === "function") {
      const drives = await services.listPublicDrives();
      return res.json({ defaultDriveId, drives });
    }
    const drive = await services.readPublicDrive();
    res.json({
      defaultDriveId: drive.id || defaultDriveId,
      drives: [{
        driveId: drive.id || defaultDriveId,
        ngoProfile: drive.ngoProfile,
        dropOff: drive.dropOff,
        meetingPoints: drive.meetingPoints,
        waitingCount: (drive.tickets || []).filter((t) => t.status === "Waiting").length,
        reservedOrReadyCount: (drive.tickets || []).filter((t) => t.status === "Reserved" || t.status === "Ready").length,
        deliveredCount: (drive.tickets || []).filter((t) => t.status === "Delivered").length,
        verifiedMediatorsCount: 2,
        version: drive.version ?? 0,
        updatedAt: drive.updatedAt || null,
      }],
    });
  });

  app.post("/drives/apply", publicWriteLimiter, express.json({ limit: "8kb", strict: true }), async (req, res) => {
    if (typeof services.applyDrive !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "NGO drive onboarding is not configured.");
    }
    const application = await services.applyDrive(req.body);
    res.status(201).set("Cache-Control", "no-store").json(application);
  });

  app.get("/needs", async (req, res) => {
    const requestedDrive = parseQueryDriveId(req);
    const drive = await services.readPublicDrive(requestedDrive);
    res.set("Cache-Control", "no-store").json(buildNeeds(drive));
  });

  app.get("/pulse", async (req, res) => {
    const requestedDrive = parseQueryDriveId(req);
    const drive = await services.readPublicDrive(requestedDrive);
    const waitingCount = (drive.tickets || []).filter((t) => t.status === "Waiting").length;
    res.set("Cache-Control", "no-store").json({
      driveId: drive.id || requestedDrive || defaultDriveId,
      version: drive.version ?? 0,
      updatedAt: drive.updatedAt || null,
      waitingCount,
    });
  });

  app.get("/relay", async (req, res) => {
    const requestedDrive = parseQueryDriveId(req);
    const [drive, verifiedMediatorsCount] = await Promise.all([
      services.readPublicDrive(requestedDrive),
      services.countVerifiedMediators ? services.countVerifiedMediators(requestedDrive) : Promise.resolve(2),
    ]);
    res.set("Cache-Control", "no-store").json(buildPublicRelay(drive, { verifiedMediatorsCount }));
  });

  app.get("/events", (req, res) => {
    const room = parseQueryDriveId(req) || defaultDriveId;
    const ip = getClientIp(req);
    if (sseClients.size >= MAX_SSE_TOTAL) {
      throw new ApiError(429, "RATE_LIMITED", "Live sync capacity reached; using pulse fallback.");
    }
    let ipCount = 0;
    for (const c of sseClients) {
      if (c.ip === ip) ipCount += 1;
    }
    if (ipCount >= MAX_SSE_PER_IP) {
      throw new ApiError(429, "RATE_LIMITED", "Too many concurrent live streams open from this address.");
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, driveId: room })}\n\n`);

    const client = { res, driveId: room, ip };
    sseClients.add(client);
    const keepalive = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        clearInterval(keepalive);
        sseClients.delete(client);
      }
    }, 25_000);
    keepalive.unref?.();

    const cleanup = () => {
      clearInterval(keepalive);
      sseClients.delete(client);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.post("/pledges", publicWriteLimiter, express.json({ limit: "8kb", strict: true }), async (req, res) => {
    if (typeof services.createPledge !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Donor pledges are not configured.");
    }
    const requestedDrive = parseQueryDriveId(req);
    const pledge = await services.createPledge(req.body, requestedDrive);
    broadcastUpdate(pledge.driveId || requestedDrive || defaultDriveId, {
      type: "pledgeDropoff",
      pledgeId: pledge.pledgeId,
    });
    res.status(201).set("Cache-Control", "no-store").json(pledge);
  });

  app.post("/apply", publicWriteLimiter, express.json({ limit: "8kb", strict: true }), async (req, res) => {
    if (typeof services.applyMediator !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Mediator applications are not configured.");
    }
    const requestedDrive = parseQueryDriveId(req);
    const application = await services.applyMediator(req.body, requestedDrive);
    broadcastUpdate(application.driveId || requestedDrive || defaultDriveId, {
      type: "mediatorApply",
      applicationId: application.applicationId,
    });
    res.status(201).set("Cache-Control", "no-store").json(application);
  });

  async function requireOperator(req, res, next) {
    res.set("Cache-Control", "no-store");
    authFailures.checkAllowed(req);
    const pass = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const actor = pass && await services.authenticate(pass);
    if (!actor) {
      authFailures.recordFailure(req);
      throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
    }
    authFailures.clear(req);
    res.locals.actor = actor;
    next();
  }

  function assertDriveScope(req, actor) {
    if (actor.role === "admin") {
      throw new ApiError(403, "FORBIDDEN", "Platform admin uses /admin governance routes.");
    }
    const requestedDrive = parseQueryDriveId(req) ?? (typeof req.body?.driveId === "string" && req.body.driveId.trim() ? req.body.driveId.trim() : undefined);
    if (requestedDrive && requestedDrive !== actor.driveId) {
      throw new ApiError(403, "FORBIDDEN", "Operator pass is scoped to a different NGO drive.");
    }
  }

  function requireAdmin(req, res, next) {
    if (res.locals.actor?.role !== "admin") {
      throw new ApiError(403, "FORBIDDEN", "Only the Platform Admin can manage NGO verification.");
    }
    next();
  }

  app.get("/admin/overview", requireOperator, requireAdmin, async (_req, res) => {
    if (typeof services.readAdminOverview !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Platform admin overview is not configured.");
    }
    res.json(await services.readAdminOverview(res.locals.actor));
  });

  app.post(
    "/admin/drives/decision",
    requireOperator,
    requireAdmin,
    express.json({ limit: "8kb", strict: true }),
    async (req, res) => {
      if (typeof services.decideDrive !== "function") {
        throw new ApiError(501, "NOT_IMPLEMENTED", "NGO verification governance is not configured.");
      }
      const outcome = await services.decideDrive(res.locals.actor, req.body);
      broadcastUpdate(outcome.driveId, { type: "ngoDecision", status: outcome.status });
      res.json(outcome);
    },
  );

  app.get("/work", requireOperator, async (req, res) => {
    assertDriveScope(req, res.locals.actor);
    res.json(await services.readWork(res.locals.actor));
  });

  app.post("/operators/decision", requireOperator, express.json({ limit: "8kb", strict: true }), async (req, res) => {
    assertDriveScope(req, res.locals.actor);
    if (res.locals.actor.role !== "desk") {
      throw new ApiError(403, "FORBIDDEN", "Only NGO desk can verify or manage mediators.");
    }
    if (typeof services.decideOperator !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Operator verification is not configured.");
    }
    const outcome = await services.decideOperator(res.locals.actor, req.body);
    broadcastUpdate(res.locals.actor.driveId, {
      type: "operatorDecision",
      actorId: outcome.actorId,
      status: outcome.status,
    });
    res.json(outcome);
  });

  app.post("/actions", requireOperator, express.json({ limit: "16kb", strict: true }), async (req, res) => {
    assertDriveScope(req, res.locals.actor);
    const { type, operationId, payload } = req.body ?? {};
    if (typeof type !== "string" || !Object.hasOwn(actionRoles, type)) {
      throw new ApiError(400, "INVALID_ACTION", "Choose a supported action.");
    }
    const actor = res.locals.actor;
    if (actor.role !== actionRoles[type]) {
      throw new ApiError(403, "FORBIDDEN", "This action requires a different operator role.");
    }
    if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(operationId) ||
        !payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new ApiError(400, "INVALID_INPUT", "Supply an operation ID and a payload object.");
    }
    const receipt = await services.commitAction({ actor, operationId, type, payload }, applyAction);
    broadcastUpdate(actor.driveId, { type, operationId });
    res.json(receipt);
  });

  app.use(express.static(publicFiles, { extensions: ["html"], dotfiles: "deny", maxAge: 0 }));
  app.use((_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Unknown route." } }));
  app.use((err, _req, res, _next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
      return res.status(err.status).json({ error: { code: "INVALID_INPUT", message: "Invalid JSON body or body size." } });
    }
    console.error("Unhandled request error:", err?.name || "Error", err?.message || "");
    res.status(500).json({ error: { code: "INTERNAL", message: "The request could not be completed." } });
  });
  return app;
}

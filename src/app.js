import express from "express";
import { fileURLToPath } from "node:url";
import { actionRoles, ApiError } from "./contracts.js";
import { allocateWaiting, buildNeeds, buildPublicRelay } from "./matching.js";
import { registerHousehold, registerRequest } from "./mediator.js";
import { applyDeskAction } from "./desk.js";
import { platform } from "./platform.js";

const publicFiles = fileURLToPath(new URL("../public/", import.meta.url));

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
  if (["registerRequest", "confirmIntake", "cancelTicket"].includes(type)) {
    allocateWaiting(draft);
  }
  return result;
}

function createRateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map();
  return function checkLimit(req, _res, next) {
    const key = req.ip || req.socket?.remoteAddress || "unknown";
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

export function createApp(services = platform) {
  const app = express();
  const sseClients = new Set();
  const publicWriteLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });

  function broadcastUpdate(detail = {}) {
    if (sseClients.size === 0) return;
    const payload = JSON.stringify({ ...detail, at: new Date().toISOString() });
    for (const res of sseClients) {
      try {
        res.write(`event: drive-updated\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.get("/health", (_req, res) => res.json({ service: "raahatsetu", status: "up" }));

  app.get("/needs", async (_req, res) => {
    const drive = await services.readPublicDrive();
    res.set("Cache-Control", "no-store").json(buildNeeds(drive));
  });

  app.get("/pulse", async (_req, res) => {
    const drive = await services.readPublicDrive();
    const waitingCount = (drive.tickets || []).filter((t) => t.status === "Waiting").length;
    res.set("Cache-Control", "no-store").json({
      version: drive.version ?? 0,
      updatedAt: drive.updatedAt || null,
      waitingCount,
    });
  });

  app.get("/relay", async (_req, res) => {
    const [drive, verifiedMediatorsCount] = await Promise.all([
      services.readPublicDrive(),
      services.countVerifiedMediators ? services.countVerifiedMediators() : Promise.resolve(2),
    ]);
    res.set("Cache-Control", "no-store").json(buildPublicRelay(drive, { verifiedMediatorsCount }));
  });

  app.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    sseClients.add(res);
    const keepalive = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        clearInterval(keepalive);
        sseClients.delete(res);
      }
    }, 25_000);
    keepalive.unref?.();

    req.on("close", () => {
      clearInterval(keepalive);
      sseClients.delete(res);
    });
  });

  app.post("/pledges", publicWriteLimiter, express.json({ limit: "8kb" }), async (req, res) => {
    if (typeof services.createPledge !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Donor pledges are not configured.");
    }
    const pledge = await services.createPledge(req.body);
    broadcastUpdate({ type: "pledgeDropoff", pledgeId: pledge.pledgeId });
    res.status(201).set("Cache-Control", "no-store").json(pledge);
  });

  app.post("/apply", publicWriteLimiter, express.json({ limit: "8kb" }), async (req, res) => {
    if (typeof services.applyMediator !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Mediator applications are not configured.");
    }
    const application = await services.applyMediator(req.body);
    broadcastUpdate({ type: "mediatorApply", applicationId: application.applicationId });
    res.status(201).set("Cache-Control", "no-store").json(application);
  });

  async function requireOperator(req, res, next) {
    res.set("Cache-Control", "no-store");
    const pass = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const actor = pass && await services.authenticate(pass);
    if (!actor) throw new ApiError(401, "UNAUTHORIZED", "Enter a valid operator pass.");
    res.locals.actor = actor;
    next();
  }

  app.get("/work", requireOperator, async (_req, res) => {
    res.json(await services.readWork(res.locals.actor));
  });

  app.post("/operators/decision", requireOperator, express.json({ limit: "8kb" }), async (req, res) => {
    if (res.locals.actor.role !== "desk") {
      throw new ApiError(403, "FORBIDDEN", "Only NGO desk can verify or manage mediators.");
    }
    if (typeof services.decideOperator !== "function") {
      throw new ApiError(501, "NOT_IMPLEMENTED", "Operator verification is not configured.");
    }
    const outcome = await services.decideOperator(res.locals.actor, req.body);
    broadcastUpdate({ type: "operatorDecision", actorId: outcome.actorId, status: outcome.status });
    res.json(outcome);
  });

  app.post("/actions", requireOperator, express.json({ limit: "16kb" }), async (req, res) => {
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
    broadcastUpdate({ type, operationId });
    res.json(receipt);
  });

  app.use(express.static(publicFiles, { extensions: ["html"] }));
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

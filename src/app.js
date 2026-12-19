import express from "express";
import { fileURLToPath } from "node:url";
import { actionRoles, ApiError } from "./contracts.js";
import { allocateWaiting, buildNeeds } from "./matching.js";
import { registerRequest } from "./mediator.js";
import { applyDeskAction } from "./desk.js";
import { platform } from "./platform.js";

const publicFiles = fileURLToPath(new URL("../public/", import.meta.url));

function applyAction(draft, command) {
  const { actor, type, payload } = command;
  const result = type === "registerRequest"
    ? registerRequest(draft, actor, payload)
    : applyDeskAction(draft, actor, type, payload);
  if (["registerRequest", "confirmIntake", "cancelTicket"].includes(type)) {
    allocateWaiting(draft);
  }
  return result;
}

export function createApp(services = platform) {
  const app = express();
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

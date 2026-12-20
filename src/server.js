import { createApp } from "./app.js";

// Lambda Web supplies host:port. Local runs listen only on this computer.
const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "127.0.0.1:" + (process.env.PORT || "3000");
const address = new URL("http://" + endpoint);
const host = address.hostname.replace(/^\[|\]$/g, "");
const app = createApp();
const server = app.listen(Number(address.port || 80), host, () => {
  console.log("RaahatSetu is listening on " + host + ":" + server.address().port);
});

// Keep HTTP timeouts aligned with CloudFront/ALB keep-alive windows and bound slow-header attacks.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing SSE streams and HTTP server.`);
  app.locals.closeSseStreams?.();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(0);
  }, 5_000).unref();
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

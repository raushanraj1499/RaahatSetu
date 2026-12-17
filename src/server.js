import { createApp } from "./app.js";

// Lambda Web supplies host:port. Local runs listen only on this computer.
const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "127.0.0.1:" + (process.env.PORT || "3000");
const address = new URL("http://" + endpoint);
const host = address.hostname.replace(/^\[|\]$/g, "");
const server = createApp().listen(Number(address.port || 80), host, () => {
  console.log("RaahatSetu is listening on " + host + ":" + server.address().port);
});

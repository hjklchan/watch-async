// Development-only TLS/WSS endpoint. Supply an already trusted test certificate.
// This is not the Rust room service and does not authenticate or store rooms.
import https from "node:https";
import { readFile } from "node:fs/promises";
import { WebSocketServer } from "ws";

const [certPath, keyPath, portText = "9443"] = process.argv.slice(2);
if (!certPath || !keyPath) {
  console.error("Usage: npm run probe:https -- <certificate.pem> <private-key.pem> [port]");
  process.exit(1);
}
const port = Number(portText);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
const server = https.createServer({ cert: await readFile(certPath), key: await readFile(keyPath) }, (req, res) => {
  if (req.url !== "/healthz" || req.method !== "GET") { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ status: "ok", service: "watch-sync-p0-probe" }));
});
const sockets = new WebSocketServer({ server, path: "/v1/ws", maxPayload: 8192 });
sockets.on("connection", (socket, request) => {
  // Only extension Origin is logged. Never log credentials or room messages.
  console.info("WSS connection Origin:", request.headers.origin ?? "missing");
  socket.on("error", () => socket.terminate());
});
server.listen(port, "127.0.0.1", () => console.info(`P0 probe listening on https://localhost:${port}`));
process.on("SIGINT", () => {
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  server.close();
});

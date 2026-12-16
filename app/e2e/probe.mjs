import { existsSync } from "node:fs";
import { createServer } from "node:http";

createServer((request, response) => {
  // Exercise real HTTP delivery without sending real Telegram messages or email.
  if (request.method === "POST" && request.url === "/bot123:test-telegram-token/sendMessage") {
    request.resume();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.method === "POST" && request.url === "/emails") {
    request.resume();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: "fake-email" }));
    return;
  }
  const failed = existsSync("/state/fail");
  response.writeHead(failed ? 503 : 200, { "Content-Type": "text/plain" });
  response.end(failed ? "unavailable\n" : "ready\n");
}).listen(8080, "0.0.0.0");

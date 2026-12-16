// Demo only: stands in for Tailscale Serve, which sets the owner identity header in production.
import { request, createServer } from "node:http";

const owner = process.env.POCKET_OWNER_LOGIN;
createServer((req, res) => {
  const headers = { ...req.headers, "tailscale-user-login": owner };
  const upstream = request(
    { host: "app", port: 8080, method: req.method, path: req.url, headers },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("Pocket is starting\n");
  });
  req.pipe(upstream);
}).listen(8080, "0.0.0.0");

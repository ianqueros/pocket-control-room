import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import { createInterface } from "node:readline";

const [keyFile, certFile] = process.argv.slice(2);
const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
const targets = {};
const zones = ["private", "public"];
const listeners = zones.map((zone) =>
  createServer({ key, cert }, (req, res) => {
    if (!targets[zone]) {
      res.writeHead(503).end();
      return;
    }
    const upstream = request(
      targets[zone],
      { path: req.url, method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode, response.rawHeaders);
        response.pipe(res);
      },
    );
    upstream.once("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  }).listen(0, "127.0.0.1"),
);
await Promise.all(listeners.map((listener) => once(listener, "listening")));

const control = createInterface({ input: process.stdin });
control.once("line", (line) => {
  const [privateTarget, publicTarget] = line.split(" ");
  targets.private = privateTarget;
  targets.public = publicTarget;
});
control.on("close", () => listeners.forEach((listener) => listener.close()));
console.log(listeners.map((listener) => `https://localhost:${listener.address().port}`).join(" "));

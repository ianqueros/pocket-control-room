import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createGateway } from "./gateway.mjs";

const owner = "owner@example.invalid";
const gatewayProof = "de".repeat(32);
const proofHeader = "x-pocket-gateway-proof";
const origins = { private: "https://localhost:8443", public: "https://localhost" };
const serveOwner = { "Tailscale-User-Login": owner };
const publicCookie = { Cookie: "other=fixture; pocket=public" };
const privateCookie = { Cookie: "pocket=private" };
const authPath = "/api/auth/session";
const cookies = [
  "access=fixture; Secure; HttpOnly; SameSite=Strict; Path=/",
  "refresh=fixture; Secure; HttpOnly; SameSite=Strict; Path=/; Expires=Wed, 16 Dec 2026 12:00:00 GMT",
];

async function listen(t, server, socketPath) {
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (socketPath) server.listen(socketPath);
  else server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (!socketPath) return new URL(`http://127.0.0.1:${server.address().port}/`);
}

function json(res, value) {
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

async function body(req) {
  return Buffer.concat(await Array.fromAsync(req)).toString();
}

function post(base, path, headers, payload = {}) {
  return fetch(new URL(path, base), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pocket-gateway-"));
  const dist = pathToFileURL(`${dir}/`);
  const agentsSocket = join(dir, "agents.sock");
  await mkdir(new URL("assets/", dist));
  await Promise.all([
    writeFile(new URL("index.html", dist), "<title>Pocket</title>"),
    writeFile(new URL("assets/shell.js", dist), "export {};"),
    writeFile(new URL("diagram.html", dist), "<title>Diagram</title>"),
    writeFile(new URL("manifest-public.webmanifest", dist), '{"short_name":"Pocket Public"}'),
    writeFile(new URL("manifest.webmanifest", dist), '{"short_name":"Pocket"}'),
  ]);
  const backend = [];
  const taskCalls = [];
  const agentCalls = [];
  const state = { publicSession: true, backendDown: false, throttleRefresh: false };
  const server = await listen(
    t,
    createServer(async (req, res) => {
      backend.push({ path: req.url, headers: req.headers, body: await body(req) });
      if (state.backendDown) return res.writeHead(503).end();
      const zone = req.headers["x-pocket-zone"];
      if (req.url === authPath) {
        const cookie = req.headers.cookie ?? "";
        if (cookie === "pocket=truthy") return json(res, { authenticated: "true", zone });
        if (cookie === "pocket=foreign") return json(res, { authenticated: true, zone: "private" });
        if (cookie === "pocket=unavailable") return res.writeHead(503).end();
        return json(res, {
          authenticated:
            zone === "private"
              ? cookie === privateCookie.Cookie || req.headers["tailscale-user-login"] === owner
              : cookie === publicCookie.Cookie && state.publicSession,
          zone,
        });
      }
      if (req.url.startsWith("/api/auth/")) {
        if (req.url.endsWith("/options")) return json(res, { challenge: "fixture" });
        if (req.url.endsWith("/refresh")) {
          if (state.throttleRefresh) return res.writeHead(429, { "Retry-After": "30" }).end();
          return res.writeHead(401, { "Set-Cookie": cookies }).end();
        }
        return res.writeHead(204, { "Set-Cookie": cookies }).end();
      }
      if (req.url === "/api/reports/backup") return res.writeHead(204).end();
      json(res, { status: "available" });
    }),
  );
  const tasks = await listen(
    t,
    createServer((req, res) => {
      taskCalls.push({ path: req.url, headers: req.headers });
      json(res, { tasks: ["fixture task"] });
    }),
  );
  await listen(
    t,
    createServer(async (req, res) => {
      agentCalls.push({ path: req.url, headers: req.headers, body: await body(req) });
      if (req.headers.authorization !== "Bearer fixture") {
        return res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      }
      if (req.method === "POST") return res.writeHead(204).end();
      json(res, { agents: [] });
    }),
    agentsSocket,
  );
  const config = { owner, gatewayProof, origins, dist, server, tasks, agentsSocket };
  const privateBase = await listen(t, createGateway("private", config));
  const publicBase = await listen(t, createGateway("public", config));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { privateBase, publicBase, backend, taskCalls, agentCalls, state };
}

test("the public listener serves only the shell before authentication and fails closed on its session check", async (t) => {
  const { publicBase, backend, taskCalls, state } = await fixture(t);
  const spoof = { ...serveOwner, "X-Pocket-Zone": "private" };
  const get = (path, headers = spoof) =>
    fetch(new URL(path, publicBase), { headers, redirect: "manual" });
  const shell = await get("/");
  assert.match(await shell.text(), /Pocket/);
  assert.match(shell.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(shell.headers.get("cache-control"), "no-store");
  assert.equal(await (await get("/assets/shell.js")).text(), "export {};");
  assert.deepEqual(await (await get("/manifest.webmanifest")).json(), {
    short_name: "Pocket Public",
  });
  assert.equal(backend.length, 0);

  const noCookie = await get(authPath);
  assert.deepEqual(await noCookie.json(), { authenticated: false, zone: "public" });
  assert.equal(noCookie.headers.get("x-pocket-refresh"), null);
  assert.equal(backend.at(-1).headers["tailscale-user-login"], undefined);
  assert.equal(backend.at(-1).headers["x-pocket-zone"], "public");
  for (const cookie of ["__Host-pocket-private-refresh=fixture", "__Host-pocket-public-refresh="]) {
    const session = await get(authPath, {
      ...spoof,
      Cookie: cookie,
      "X-Pocket-Refresh": "available",
    });
    assert.equal(session.headers.get("x-pocket-refresh"), null);
    assert.equal((await session.json()).authenticated, false);
  }
  const refreshable = await get(authPath, {
    Cookie: "other=fixture; __Host-pocket-public-refresh=fixture",
  });
  assert.equal(refreshable.headers.get("x-pocket-refresh"), "available");
  assert.equal((await refreshable.json()).authenticated, false);
  const navigation = await get("/tasks?view=completed", { ...spoof, Accept: "text/html" });
  assert.equal(navigation.status, 303);
  assert.equal(navigation.headers.get("location"), "/?next=%2Ftasks%3Fview%3Dcompleted");
  for (const path of ["/diagram.html", "/api/tasks", "/api/checks", "/api/agents"]) {
    const denied = await get(path);
    assert.equal(denied.status, 401, path);
    assert.equal(denied.headers.get("x-pocket-session"), "required");
  }
  for (const cookie of [privateCookie.Cookie, "pocket=truthy", "pocket=foreign"]) {
    assert.equal((await get("/api/tasks", { ...spoof, Cookie: cookie })).status, 401);
  }
  assert.equal((await get("/api/tasks", { Cookie: "pocket=unavailable" })).status, 503);
  assert.equal(taskCalls.length, 0);

  const headers = { ...spoof, ...publicCookie };
  assert.deepEqual(await (await get("/api/tasks?view=completed", headers)).json(), {
    tasks: ["fixture task"],
  });
  assert.equal(taskCalls[0].path, "/api/tasks?view=completed");
  assert.equal(taskCalls[0].headers["tailscale-user-login"], owner);
  assert.equal(taskCalls[0].headers.cookie, undefined);
  await (await get("/api/checks", headers)).json();
  assert.equal(backend.at(-1).headers["tailscale-user-login"], undefined);
  assert.equal(backend.at(-1).headers["x-pocket-zone"], "public");
  assert.equal(backend.at(-1).headers.cookie, publicCookie.Cookie);
  const diagram = await get("/diagram.html", headers);
  assert.match(diagram.headers.get("content-security-policy"), /frame-ancestors 'self'/);
  assert.match(await diagram.text(), /Diagram/);

  state.publicSession = false;
  assert.equal((await get("/api/tasks", headers)).status, 401);
  assert.equal(taskCalls.length, 1);
});

test("auth routes enforce exact zone origins and preserve raw WebAuthn and separate cookies", async (t) => {
  const { privateBase, publicBase, backend, state } = await fixture(t);
  const publicHeaders = {
    Origin: origins.public,
    ...publicCookie,
    ...serveOwner,
    "X-Pocket-Zone": "private",
  };
  for (const headers of [
    serveOwner,
    { Origin: origins.private },
    { Origin: `${origins.public}/` },
  ]) {
    assert.equal((await post(publicBase, "/api/auth/login/options", headers)).status, 403);
  }
  assert.equal(
    (
      await post(publicBase, "/api/auth/login/options", {
        ...publicHeaders,
        "Content-Type": "text/plain",
      })
    ).status,
    415,
  );
  assert.equal(backend.length, 0);

  for (const headers of [{}, publicHeaders]) {
    for (const path of [
      "/api/auth/password",
      "/api/auth/register/options",
      "/api/auth/register/verify",
      "/api/reports/backup",
      "/internal/worker/checks",
    ]) {
      assert.equal((await post(publicBase, path, headers)).status, 404, path);
      assert.equal((await fetch(new URL(path, publicBase), { headers })).status, 404, path);
    }
  }
  assert.equal(backend.length, 0);

  const options = await post(publicBase, "/api/auth/login/options", publicHeaders);
  assert.deepEqual(await options.json(), { challenge: "fixture" });
  const credential = { id: "fixture", response: { clientDataJSON: "fixture" } };
  const verify = await post(publicBase, "/api/auth/login/verify", publicHeaders, credential);
  assert.equal(verify.status, 204);
  assert.deepEqual(verify.headers.getSetCookie(), cookies);
  assert.deepEqual(JSON.parse(backend.at(-1).body), credential);
  assert.equal(backend.at(-1).headers.origin, origins.public);
  assert.equal(backend.at(-1).headers.cookie, publicCookie.Cookie);
  assert.equal(backend.at(-1).headers["x-pocket-zone"], "public");
  assert.equal(backend.at(-1).headers["tailscale-user-login"], undefined);
  const refresh = await post(publicBase, "/api/auth/refresh", publicHeaders);
  assert.equal(refresh.status, 401);
  assert.deepEqual(refresh.headers.getSetCookie(), cookies);
  state.throttleRefresh = true;
  const limited = await post(publicBase, "/api/auth/refresh", publicHeaders);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "30");
  assert.equal((await post(publicBase, "/api/auth/logout", publicHeaders)).status, 204);

  const privateHeaders = { ...serveOwner, Origin: origins.private, "X-Pocket-Zone": "public" };
  assert.equal(
    (await post(privateBase, "/api/auth/password", { Origin: origins.public })).status,
    403,
  );
  assert.equal(
    (await post(privateBase, "/api/auth/password", { Origin: origins.private })).status,
    204,
  );
  assert.equal(backend.at(-1).headers["tailscale-user-login"], undefined);
  assert.deepEqual(
    await (await post(privateBase, "/api/auth/register/options", privateHeaders)).json(),
    { challenge: "fixture" },
  );
  assert.equal(
    (await post(privateBase, "/api/auth/register/verify", privateHeaders, credential)).status,
    204,
  );
  assert.equal(backend.at(-1).headers["x-pocket-zone"], "private");
  assert.equal(backend.at(-1).headers["tailscale-user-login"], owner);
});

test("the gateway replaces client proofs on server requests and never gives them to another service", async (t) => {
  const { privateBase, publicBase, backend, taskCalls } = await fixture(t);
  const forged = { [proofHeader]: "client supplied" };
  const health = await fetch(new URL("/api/health", publicBase), {
    headers: { ...publicCookie, ...forged },
  });
  assert.equal(health.status, 200);
  assert.deepEqual(
    backend.map(({ path, headers }) => [path, headers[proofHeader]]),
    [
      [authPath, gatewayProof],
      ["/api/health", gatewayProof],
    ],
  );
  assert.equal(
    (
      await post(privateBase, "/api/reports/backup", {
        Authorization: "Bearer test-report",
        ...forged,
      })
    ).status,
    204,
  );
  assert.equal(backend.at(-1).headers[proofHeader], gatewayProof);

  const tasks = await fetch(new URL("/api/tasks", privateBase), {
    headers: { ...serveOwner, ...forged },
  });
  assert.equal(tasks.status, 200);
  assert.equal(taskCalls.at(-1).headers[proofHeader], undefined);
});

test("private Serve owner, private cookie fallback, and bearer-only reports stay separate", async (t) => {
  const { privateBase, backend, taskCalls, state } = await fixture(t);
  const get = (path, headers) => fetch(new URL(path, privateBase), { headers });
  assert.equal((await get("/", {})).status, 403);
  const navigation = await fetch(new URL("/tasks", privateBase), {
    headers: { Accept: "text/html" },
    redirect: "manual",
  });
  assert.equal(navigation.status, 303);
  assert.equal(navigation.headers.get("location"), "/sign-in?next=%2Ftasks");
  assert.equal((await get("/sign-in", {})).status, 200);
  assert.equal((await get("/manifest.webmanifest", {})).status, 403);
  assert.deepEqual(await (await get("/manifest.webmanifest", serveOwner)).json(), {
    short_name: "Pocket",
  });
  assert.equal(
    (await get("/api/tasks", { "Tailscale-User-Login": "wrong@example.invalid" })).status,
    403,
  );
  assert.equal(
    (
      await get("/api/tasks", [
        ["Tailscale-User-Login", owner],
        ["Tailscale-User-Login", owner],
      ])
    ).status,
    403,
  );
  assert.equal((await get("/api/tasks", publicCookie)).status, 403);
  assert.equal((await get("/api/tasks", privateCookie)).status, 200);
  assert.equal((await get("/api/tasks", serveOwner)).status, 200);
  assert.equal(taskCalls.length, 2);
  assert.equal((await get("/api/agents", serveOwner)).status, 404);
  assert.equal((await get("/api/reports/backup", {})).status, 403);
  assert.equal((await post(privateBase, "/api/reports/backup/", {})).status, 403);
  const dotReport = await new Promise((resolve, reject) => {
    const upstream = request(
      privateBase,
      {
        method: "POST",
        path: "/api/reports/alias/../backup",
        headers: { Authorization: "Bearer test-report", "Content-Type": "application/json" },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    upstream.once("error", reject);
    upstream.end("{}");
  });
  assert.equal(dotReport, 403);
  const report = await post(
    privateBase,
    "/api/reports/backup",
    {
      Authorization: "Bearer test-report",
      ...publicCookie,
      "X-Pocket-Zone": "public",
    },
    { status: "ok" },
  );
  assert.equal(report.status, 204);
  assert.deepEqual(JSON.parse(backend.at(-1).body), { status: "ok" });
  assert.equal(backend.at(-1).headers.authorization, "Bearer test-report");
  assert.equal(backend.at(-1).headers["x-pocket-zone"], "private");
  assert.equal(backend.at(-1).headers["tailscale-user-login"], undefined);
  assert.equal(backend.at(-1).headers.cookie, undefined);

  state.backendDown = true;
  const calls = backend.length;
  assert.deepEqual(await (await get(authPath, serveOwner)).json(), {
    authenticated: true,
    zone: "private",
  });
  assert.equal((await get("/", serveOwner)).status, 200);
  assert.equal((await get("/api/tasks", serveOwner)).status, 200);
  assert.equal(backend.length, calls);
  assert.equal((await get(authPath, privateCookie)).status, 503);
});

test("public Agents pins routes and forwards only the separate bearer and intent to the Unix socket", async (t) => {
  const { publicBase, backend, agentCalls } = await fixture(t);
  const list = new URL("/api/agents", publicBase);
  assert.equal(
    (await fetch(list, { headers: { ...serveOwner, Authorization: "Bearer fixture" } })).status,
    401,
  );
  assert.equal(agentCalls.length, 0);
  const bearer = { ...publicCookie, Authorization: "Bearer fixture" };
  const rejected = await fetch(list, { headers: publicCookie });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get("www-authenticate"), "Bearer");
  assert.equal(rejected.headers.get("x-pocket-session"), null);
  const pane = "/api/agents/w1%3Ap2";
  for (const path of [
    "/api/agents/internal",
    "/api/agents/w1%2Fp2/messages",
    "/api/agents/panes/%5c/password",
  ]) {
    assert.equal((await fetch(new URL(path, publicBase), { headers: bearer })).status, 404);
  }
  assert.equal((await post(publicBase, list, bearer)).status, 405);
  assert.equal(
    (await post(publicBase, `${pane}/prompt`, { ...bearer, "X-Pocket-Intent": "send-prompt" }))
      .status,
    403,
  );
  assert.equal(
    (await post(publicBase, `${pane}/prompt`, { ...bearer, Origin: origins.public })).status,
    403,
  );
  assert.equal(agentCalls.length, 1);
  assert.equal(
    (
      await fetch(new URL(`${pane}/messages?before=first%2Bsecond`, publicBase), {
        headers: bearer,
      })
    ).status,
    200,
  );
  assert.equal(agentCalls.at(-1).path, `${pane}/messages?before=first%2Bsecond`);
  assert.equal(backend.at(-1).headers.authorization, undefined);

  for (const [path, intent] of [
    ["/api/agents/uploads", "upload-image"],
    [`${pane}/prompt`, "send-prompt"],
    ["/api/agents/panes/w1%3Ap2/password", "send-password"],
  ]) {
    const type = intent === "upload-image" ? "image/png" : "application/json";
    const payload = intent === "upload-image" ? "fixture image bytes" : '{"fixture":true}';
    const response = await fetch(new URL(path, publicBase), {
      method: "POST",
      headers: {
        ...bearer,
        Origin: origins.public,
        "Content-Type": type,
        "X-Pocket-Intent": intent,
        "Tailscale-User-Login": "spoof@example.invalid",
        "Tailscale-User-Name": "spoof",
        "X-Pocket-Zone": "private",
      },
      body: payload,
    });
    assert.equal(response.status, 204);
    const call = agentCalls.at(-1);
    assert.equal(call.path, path);
    assert.equal(call.body, payload);
    assert.equal(call.headers.authorization, bearer.Authorization);
    assert.equal(call.headers["tailscale-user-login"], owner);
    assert.equal(call.headers["x-pocket-intent"], intent);
    assert.equal(call.headers["content-type"], type);
    for (const name of ["cookie", "origin", "x-pocket-zone", "tailscale-user-name"]) {
      assert.equal(call.headers[name], undefined);
    }
  }
});

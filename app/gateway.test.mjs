import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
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
  const groupAssets = join(dir, "group-assets");
  const subscriptionUsage = join(dir, ".config/pocket/subscription-usage");
  await Promise.all([mkdir(new URL("assets/", dist)), mkdir(groupAssets)]);
  await Promise.all([
    writeFile(new URL("index.html", dist), "<head><title>Pocket</title></head>"),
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
  const config = {
    owner,
    gatewayProof,
    origins,
    dist,
    server,
    tasks,
    agentsSocket,
    groupAssets,
    subscriptionUsage,
  };
  const privateBase = await listen(t, createGateway("private", config));
  const publicBase = await listen(t, createGateway("public", config));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    privateBase,
    publicBase,
    backend,
    taskCalls,
    agentCalls,
    state,
    groupAssets,
    subscriptionUsage,
    dir,
  };
}

test("the host snapshot exposes only quota data, retains it on failure, and requires Pocket access", async (t) => {
  const { dir, subscriptionUsage, privateBase, publicBase } = await fixture(t);
  const path = "/api/subscription-usage";
  const get = (base, headers, method = "GET") => fetch(new URL(path, base), { headers, method });
  assert.deepEqual(await (await get(privateBase, serveOwner)).json(), { reports: [] });
  const source = join(dir, "fixture.json");
  // Stand in for omp's remote provider responses; the real host script, file and gateway run.
  await writeFile(join(dir, "omp"), '#!/bin/sh\ncat -- "$USAGE_FIXTURE"\n', { mode: 0o700 });
  const collect = () =>
    promisify(execFile)(
      "bash",
      [fileURLToPath(new URL("../scripts/host/pocket-usage-snapshot", import.meta.url))],
      {
        env: {
          ...process.env,
          HOME: dir,
          PATH: `${dir}:${process.env.PATH}`,
          USAGE_FIXTURE: source,
        },
      },
    );
  const secret = "fixture-private@example.invalid";
  const fetchedAt = 1_800_000_000_000;
  const limit = (id, usedFraction, resetsAt) => ({
    scope: { windowId: id },
    window: { id, resetsAt },
    amount: { usedFraction },
  });
  const raw = {
    reports: [
      {
        provider: "openai-codex",
        fetchedAt,
        metadata: { planType: "Plus", accountId: secret, orgName: secret, email: secret },
        resetCredits: { availableCount: 2, credits: [{ id: secret }] },
        limits: [
          limit("5h", 0.58, fetchedAt + 60_000),
          limit("7d", 1.07),
          limit("7d-sonnet", 0.34),
        ],
      },
      {
        provider: "anthropic",
        fetchedAt,
        metadata: { subscriptionPlan: secret },
        limits: [limit("5h", 0.69), limit("7d", 0.9)],
      },
      { provider: "other", fetchedAt, metadata: { email: secret }, limits: [limit("5h", 0.7)] },
    ],
  };
  await writeFile(source, JSON.stringify(raw));
  await collect();
  const file = join(subscriptionUsage, "snapshot.json");
  const snapshot = {
    reports: [
      {
        provider: "anthropic",
        fetchedAt,
        plan: null,
        savedResets: null,
        windows: [
          { id: "5h", usedPercent: 69, resetsAt: null },
          { id: "7d", usedPercent: 90, resetsAt: null },
        ],
      },
      {
        provider: "openai-codex",
        fetchedAt,
        plan: "plus",
        savedResets: 2,
        windows: [
          { id: "5h", usedPercent: 58, resetsAt: fetchedAt + 60_000 },
          { id: "7d", usedPercent: 100, resetsAt: null },
        ],
      },
    ],
  };
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), snapshot);
  assert.equal((await get(privateBase, {})).status, 403);
  assert.equal((await get(publicBase, serveOwner)).status, 401);
  for (const [base, headers] of [
    [privateBase, serveOwner],
    [publicBase, publicCookie],
  ]) {
    const response = await get(base, headers);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), snapshot);
    const head = await get(base, headers, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal((await get(base, headers, "POST")).status, 405);
  }

  await writeFile(source, JSON.stringify({ reports: [] }));
  await assert.rejects(collect(), /keeping the previous snapshot/);
  assert.deepEqual(await (await get(privateBase, serveOwner)).json(), snapshot);

  await writeFile(file, JSON.stringify(raw));
  const failed = await get(publicBase, publicCookie);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /fixture-private/);
  await rm(file);
  await symlink(source, file);
  assert.equal((await get(privateBase, serveOwner)).status, 503);
});

test("runtime group images stay private and cannot read unlisted or symlinked files", async (t) => {
  const { groupAssets, publicBase, privateBase } = await fixture(t);
  const mapPath = join(groupAssets, "groups.json");
  const images = "/api/group-images";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  await Promise.all([
    writeFile(join(groupAssets, "example.svg"), svg),
    writeFile(join(groupAssets, "unlisted.svg"), svg),
    symlink(join(groupAssets, "example.svg"), join(groupAssets, "link.svg")),
    writeFile(
      mapPath,
      JSON.stringify({
        Local: { file: "example.svg" },
        Remote: { url: "https://images.example.invalid/logo.png" },
        Link: { file: "link.svg" },
        Traversal: { file: "../index.html" },
        Plaintext: { url: "http://images.example.invalid/plain.png" },
        Credentials: { url: "https://user:password@other.example.invalid/logo.png" },
      }),
    ),
  ]);
  const get = (base, path, headers = {}) => fetch(new URL(path, base), { headers });
  for (const path of [images, `${images}/example.svg`]) {
    assert.equal((await get(publicBase, path)).status, 401);
    assert.equal((await get(privateBase, path)).status, 403);
  }
  const shell = await get(publicBase, "/");
  assert.match(await shell.text(), /pocket-sign-in-shell/);
  assert.doesNotMatch(shell.headers.get("content-security-policy"), /images\.example/);
  const page = await get(publicBase, "/", publicCookie);
  assert.doesNotMatch(await page.text(), /pocket-sign-in-shell/);
  assert.match(
    page.headers.get("content-security-policy"),
    /img-src 'self' blob: https:\/\/images\.example\.invalid;/,
  );
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const mapping = await get(publicBase, images, publicCookie);
  assert.equal(mapping.headers.get("cache-control"), "no-store");
  assert.deepEqual(await mapping.json(), {
    Local: `${images}/example.svg`,
    Remote: "https://images.example.invalid/logo.png",
    Link: `${images}/link.svg`,
  });
  const file = await get(privateBase, `${images}/example.svg`, serveOwner);
  assert.equal(await file.text(), svg);
  assert.equal(file.headers.get("content-type"), "image/svg+xml");
  assert.match(file.headers.get("content-security-policy"), /^sandbox;/);
  for (const name of ["link.svg", "unlisted.svg", "%2Fexample.svg", "%65xample.svg"]) {
    assert.equal((await get(publicBase, `${images}/${name}`, publicCookie)).status, 404, name);
  }
  const next = join(groupAssets, "groups.next");
  await writeFile(next, '{"Local":{"url":"https://new.example.invalid/logo.png"}}');
  await rename(next, mapPath);
  assert.deepEqual(await (await get(privateBase, images, serveOwner)).json(), {
    Local: "https://new.example.invalid/logo.png",
  });
  assert.equal((await get(privateBase, `${images}/example.svg`, serveOwner)).status, 404);
});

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

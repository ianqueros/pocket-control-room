import { timingSafeEqual } from "node:crypto";
import { open } from "node:fs/promises";
import { createServer, request } from "node:http";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const loginHeader = "tailscale-user-login";
const zoneHeader = "x-pocket-zone";
const sessionPath = "/api/auth/session";
const dist = new URL("./dist/", import.meta.url);
const authPosts = new Set([
  "/api/auth/register/options",
  "/api/auth/register/verify",
  "/api/auth/login/options",
  "/api/auth/login/verify",
  "/api/auth/password",
  "/api/auth/refresh",
  "/api/auth/logout",
]);

function origin(name, fallback) {
  const value = process.env[name] || fallback;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== value)
    throw new Error(`${name} must be an exact HTTP(S) origin without a trailing slash`);
  return value;
}

function upstream(name, fallback) {
  const url = new URL(process.env[name] || fallback);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} must be an HTTP(S) base URL without credentials, query or fragment`);
  }
  return url.href.endsWith("/") ? url : new URL(`${url.href}/`);
}

const mediaTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webmanifest", "application/manifest+json"],
  [".woff2", "font/woff2"],
]);

function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function isOwner(req, owner) {
  const provided = singleHeader(req, loginHeader);
  if (provided === undefined) return false;
  const login = Buffer.from(provided);
  return owner.length === login.length && timingSafeEqual(owner, login);
}

function error(res, status, detail) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ detail }));
}

function backendHeaders(req, zone, privateOwner) {
  const headers = { [zoneHeader]: zone, Accept: "application/json" };
  const origin = singleHeader(req, "origin");
  if (origin !== undefined) headers.Origin = origin;
  if (req.headers.cookie !== undefined) headers.Cookie = req.headers.cookie;
  if (privateOwner) headers[loginHeader] = privateOwner;
  return headers;
}

function fetchBackend(res, target, init) {
  return fetch(target, {
    ...init,
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(4500), clientClosed(res)]),
  });
}

async function proxy(req, res, target, init, auth = false) {
  const response = await fetchBackend(res, target, { ...init, method: req.method });
  if (auth) {
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader("Set-Cookie", cookies);
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter !== null) res.setHeader("Retry-After", retryAfter);
  }
  const json = response.headers.get("content-type")?.startsWith("application/json");
  if (response.status === 204 || (auth && response.ok && !json)) {
    await response.body?.cancel();
    res.writeHead(response.status);
    return res.end();
  }
  if (!json) {
    await response.body?.cancel();
    return error(res, response.ok ? 502 : response.status, "Service did not return JSON");
  }
  res.writeHead(response.status, { "Content-Type": "application/json" });
  if (response.body) await pipeline(Readable.fromWeb(response.body), res);
  else res.end();
}

async function hasSession(req, res, server, zone) {
  const response = await fetchBackend(res, new URL(`.${sessionPath}`, server), {
    headers: backendHeaders(req, zone),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Session check unavailable");
  }
  const session = await response.json();
  return session?.authenticated === true && session.zone === zone;
}

function proxyAuth(req, res, config, zone, privateOwner, path) {
  const headers = backendHeaders(req, zone, privateOwner);
  const target = new URL(`.${path}`, config.server);
  if (req.method === "GET") {
    if (privateOwner) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ authenticated: true, zone }));
    }
    // Let the shell skip an otherwise doomed refresh without exposing the HttpOnly cookie.
    const cookie = `__Host-pocket-${zone}-refresh=`;
    if (
      req.headers.cookie?.split(";").some((pair) => {
        const value = pair.trim();
        return value.startsWith(cookie) && value.length > cookie.length;
      })
    )
      res.setHeader("X-Pocket-Refresh", "available");
    return proxy(req, res, target, { headers }, true);
  }
  if (headers.Origin !== config.origins[zone]) return error(res, 403, "Origin not allowed");
  const type = singleHeader(req, "content-type");
  if (type?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
    return error(res, 415, "Expected application/json");
  headers["Content-Type"] = type;
  return proxy(req, res, target, { headers, body: req, duplex: "half" }, true);
}

const imageTypes = new Set(["image/gif", "image/jpeg", "image/png", "image/svg+xml", "image/webp"]);

// URL parsing resolves "." and ".." segments (also encoded ones) before routing, so a raw path
// outside the image route could be normalized into it. Check the raw request path instead: it must
// be in the route and have no dot segments.
function unsafeImagePath(rawUrl) {
  const rawPath = rawUrl.split("?", 1)[0];
  if (!rawPath.startsWith("/api/task-images/")) return true;
  let path;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  return (
    path.includes("\\") || path.split("/").some((segment) => segment === "." || segment === "..")
  );
}

// Task images from the tasks service. Only image types pass; an SVG opened on its own cannot run scripts.
async function proxyImage(req, res, url, config, zone) {
  if (unsafeImagePath(req.url)) return error(res, 404, "Not found");
  const response = await fetch(new URL(`.${url.pathname}`, config.tasks), {
    method: req.method,
    headers: { [loginHeader]: config.owner, [zoneHeader]: zone, Accept: "image/*" },
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(30_000), clientClosed(res)]),
  });
  const type = response.headers.get("content-type");
  if (!response.ok || !imageTypes.has(type)) {
    await response.body?.cancel();
    return error(res, response.ok ? 502 : response.status, "Image not available");
  }
  const headers = {
    "Content-Type": type,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  };
  const length = response.headers.get("content-length");
  if (length) headers["Content-Length"] = length;
  res.writeHead(200, headers);
  if (response.body) await pipeline(Readable.fromWeb(response.body), res);
  else res.end();
}

function proxyReport(req, res, server, path) {
  const headers = { [zoneHeader]: "private", Accept: "application/json" };
  const authorization = singleHeader(req, "authorization");
  const type = singleHeader(req, "content-type");
  if (authorization !== undefined) headers.Authorization = authorization;
  if (type !== undefined) headers["Content-Type"] = type;
  return proxy(req, res, new URL(`.${path}`, server), { headers, body: req, duplex: "half" });
}

function agentsRoute(path) {
  switch (path) {
    case "/api/agents":
    case "/api/agents/":
    case "/api/agents/password-prompts":
      return { method: "GET" };
    case "/api/agents/uploads":
      return { method: "POST", intent: "upload-image" };
  }
  const match = /^\/api\/agents\/([^/]+)\/(messages|prompt)$/.exec(path);
  const pane = match?.[1] ?? /^\/api\/agents\/panes\/([^/]+)\/password$/.exec(path)?.[1];
  if (!pane) return null;
  let id;
  try {
    id = decodeURIComponent(pane);
  } catch {
    return null;
  }
  if (id === "." || id === ".." || /[/\\\p{Cc}]/u.test(id)) return null;
  if (match?.[2] === "messages") return { method: "GET" };
  return { method: "POST", intent: match ? "send-prompt" : "send-password" };
}

async function proxyAgents(req, res, config, url, intent) {
  const headers = { [loginHeader]: config.owner, Accept: "application/json" };
  const authorization = singleHeader(req, "authorization");
  if (authorization !== undefined) headers.Authorization = authorization;
  if (intent) {
    const type = singleHeader(req, "content-type");
    if (type === undefined) return error(res, 415, "Expected one Content-Type");
    headers["Content-Type"] = type;
    headers["X-Pocket-Intent"] = intent;
  }
  const response = await new Promise((resolve, reject) => {
    const upstream = request(
      {
        socketPath: config.agentsSocket,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers,
        signal: AbortSignal.any([AbortSignal.timeout(30_000), clientClosed(res)]),
      },
      resolve,
    );
    upstream.once("error", reject);
    if (intent) req.pipe(upstream);
    else upstream.end();
  });
  for (const name of ["content-type", "www-authenticate", "allow"]) {
    if (response.headers[name] !== undefined) res.setHeader(name, response.headers[name]);
  }
  res.writeHead(response.statusCode);
  await pipeline(response, res);
}

function clientClosed(res) {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  return abort.signal;
}

// The hidden Mermaid frame (see src/diagram-frame.ts). Mermaid writes inline styles while it draws;
// only this page allows them. It gets no data beyond the diagram text the app posts to it.
const diagramPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'";

function isAppPage(path) {
  return (
    path === "/" ||
    path === "/tasks" ||
    path === "/access" ||
    /^\/agents(?:\/[^/]+)?\/?$/.test(path) ||
    /^\/(?:tasks|checks)\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(path)
  );
}

const shellIcons = new Set([
  "/icons/pocket.svg",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable.png",
]);

async function staticFile(req, res, directory, path) {
  const type = mediaTypes.get(extname(path));
  if (!type || !/^\/(?:[\w-]+\/)*[\w.-]+$/.test(path)) return error(res, 404, "Not found");
  let file;
  try {
    file = await open(new URL(`.${path}`, directory), "r");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return error(res, 404, "Not found");
    throw err;
  }
  try {
    const { size } = await file.stat();
    if (path === "/diagram.html") res.setHeader("Content-Security-Policy", diagramPolicy);
    res.writeHead(200, { "Content-Type": type, "Content-Length": size });
    if (req.method === "HEAD") res.end();
    else await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}

async function route(req, res, config, zone, ownerBytes) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-src 'self'; manifest-src 'self'; worker-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (!req.url?.startsWith("/") || req.url.startsWith("//"))
    return error(res, 400, "Invalid request target");
  const rawPath = req.url.split("?", 1)[0];
  const url = new URL(req.url, "http://pocket.invalid");
  const path = url.pathname;
  const { method } = req;
  const notFound = () => error(res, 404, "Not found");
  const methodNotAllowed = (allow) => {
    res.setHeader("Allow", allow);
    return error(res, 405, "Method not allowed");
  };
  const privateOwner = zone === "private" && isOwner(req, ownerBytes) ? config.owner : undefined;
  const inNamespace = (prefix) =>
    path === prefix ||
    path.startsWith(`${prefix}/`) ||
    rawPath === prefix ||
    rawPath.startsWith(`${prefix}/`);
  if (zone === "public" && inNamespace("/internal")) return notFound();

  if (inNamespace("/api/reports")) {
    if (zone === "public") return notFound();
    if (method === "POST" && /^\/api\/reports\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawPath))
      return proxyReport(req, res, config.server, rawPath);
  }
  if (path.startsWith("/api/auth/")) {
    if (
      zone === "public" &&
      (path.startsWith("/api/auth/register") || path === "/api/auth/password")
    )
      return notFound();
    if (path !== rawPath) return notFound();
    if (path === sessionPath) {
      if (method !== "GET") return methodNotAllowed("GET");
    } else {
      if (!authPosts.has(path)) return notFound();
      if (method !== "POST") return methodNotAllowed("POST");
    }
    return proxyAuth(req, res, config, zone, privateOwner, path);
  }

  const read = method === "GET" || method === "HEAD";
  const page = path === "/sign-in" || isAppPage(path);
  if (
    read &&
    (path === "/sign-in" ||
      /^\/assets\/[\w.-]+\.(?:css|js|woff2)$/.test(path) ||
      shellIcons.has(path) ||
      (zone === "public" && (path === "/" || path === "/manifest.webmanifest")))
  ) {
    const file = page
      ? "/index.html"
      : path === "/manifest.webmanifest"
        ? "/manifest-public.webmanifest"
        : path;
    return staticFile(req, res, config.dist, file);
  }

  const denySession = () => {
    if (page && read && req.headers.accept?.includes("text/html")) {
      const signIn = zone === "public" ? "/" : "/sign-in";
      res.writeHead(303, {
        Location: `${signIn}?next=${encodeURIComponent(`${path}${url.search}`)}`,
      });
      return res.end();
    }
    res.setHeader("X-Pocket-Session", "required");
    return zone === "public" ? error(res, 401, "Sign in required") : error(res, 403, "Forbidden");
  };

  // Keep Serve owner authorization independent of FastAPI availability.
  if (
    zone === "private" &&
    !privateOwner &&
    !(req.headers.cookie && (await hasSession(req, res, config.server, zone)))
  )
    return denySession();

  let agent;
  let intent;
  const healthApi =
    /^\/api\/(?:health|checks|alerts)$/.test(path) ||
    /^\/api\/alerts\/test\/[0-9a-f-]{36}$/.test(path) ||
    /^\/api\/checks\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path);
  const tasksApi = path === "/api/tasks" || /^\/api\/tasks\/[^/]+$/.test(path);
  const imageApi = path.startsWith("/api/task-images/");
  if (path === "/api/agents" || path.startsWith("/api/agents/")) {
    // Private Serve mounts this namespace directly, not through the gateway.
    if (zone === "private" || path !== rawPath || !(agent = agentsRoute(path))) return notFound();
    if (method !== agent.method) return methodNotAllowed(agent.method);
    intent = agent.intent;
  } else if (method === "POST") {
    if (path === "/api/alerts/test") intent = "test-alert";
    else if (/^\/api\/checks\/[a-z0-9]+(?:-[a-z0-9]+)*\/baseline$/.test(path))
      intent = "accept-baseline";
    else return methodNotAllowed("GET, HEAD");
  } else if (!read) {
    return methodNotAllowed("GET, HEAD");
  }

  if (zone === "public" && !(await hasSession(req, res, config.server, zone))) return denySession();

  if (intent) {
    if (zone === "public" && singleHeader(req, "origin") !== config.origins.public)
      return error(res, 403, "Origin not allowed");
    if (singleHeader(req, "x-pocket-intent") !== intent)
      return error(res, 403, `Missing ${intent} intent`);
  }
  if (agent) return proxyAgents(req, res, config, url, intent);
  if (healthApi || intent) {
    const headers = backendHeaders(req, zone, privateOwner);
    if (intent) headers["x-pocket-intent"] = intent;
    return proxy(req, res, new URL(`.${path}${url.search}`, config.server), { headers });
  }
  if (tasksApi)
    return proxy(req, res, new URL(`.${path}${url.search}`, config.tasks), {
      headers: { [loginHeader]: config.owner, [zoneHeader]: zone, Accept: "application/json" },
    });
  if (imageApi) return proxyImage(req, res, url, config, zone);
  return staticFile(req, res, config.dist, page ? "/index.html" : path);
}

export function createGateway(zone, config) {
  const ownerBytes = Buffer.from(config.owner);
  return createServer((req, res) => {
    route(req, res, config, zone, ownerBytes).catch((err) => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy(err);
      else error(res, 503, "Service unavailable");
    });
  });
}

if (import.meta.main) {
  const owner = process.env.POCKET_OWNER_LOGIN;
  if (!owner) throw new Error("POCKET_OWNER_LOGIN must be set");
  const config = {
    owner,
    dist,
    server: upstream("POCKET_SERVER_BASE_URL", "http://server:8080"),
    tasks: upstream("POCKET_TASKS_BASE_URL", "http://tasks:8080"),
    agentsSocket: "/run/pocket-agents/agents.sock",
    origins: {
      private: origin("POCKET_PRIVATE_ORIGIN", "https://pocket.example.com:8443"),
      public: origin("POCKET_PUBLIC_ORIGIN", "https://pocket.example.com"),
    },
  };
  const listeners = [
    createGateway("private", config).listen(8080, "0.0.0.0"),
    createGateway("public", config).listen(8081, "0.0.0.0"),
  ];
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => listeners.forEach((listener) => listener.close()));
}

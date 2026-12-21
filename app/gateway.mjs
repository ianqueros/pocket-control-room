import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { groupImagesPath, readGroupImages, serveGroupImages } from "./gateway/group-images.mjs";
import { error, methodNotAllowed, singleHeader } from "./gateway/http.mjs";
import { proxyAgents, proxyImage, proxyJson, proxyReport } from "./gateway/proxy.mjs";
import {
  agentsRoute,
  authMethod,
  inNamespace,
  isHealthApi,
  isPage,
  isReport,
  isTasksApi,
  safeImagePath,
  serverIntent,
  shellFile,
} from "./gateway/routes.mjs";
import { hasSession, proxyAuth } from "./gateway/sessions.mjs";
import { staticFile } from "./gateway/static.mjs";
import { serveSubscriptionUsage } from "./gateway/subscription-usage.mjs";
import {
  backendHeaders,
  denySession,
  privateOwner,
  secureResponse,
  tasksHeaders,
} from "./gateway/zone-policy.mjs";

/** @import { Config, Incoming, Reply, Zone } from "./gateway/http.mjs" */

/** @param {string} name @param {string} fallback */
function origin(name, fallback) {
  const value = process.env[name] || fallback;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== value)
    throw new Error(`${name} must be an exact HTTP(S) origin without a trailing slash`);
  return value;
}

/** @param {string} name @param {string} fallback */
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

/** @param {Incoming} req @param {Reply} res @param {Config} config @param {Zone} zone @param {Buffer} ownerBytes */
async function route(req, res, config, zone, ownerBytes) {
  secureResponse(res);
  if (!req.url?.startsWith("/") || req.url.startsWith("//"))
    return error(res, 400, "Invalid request target");
  const query = req.url.indexOf("?");
  const rawPath = query < 0 ? req.url : req.url.slice(0, query);
  const url = new URL(req.url, "http://pocket.invalid");
  const path = url.pathname;
  const { method } = req;
  const notFound = () => error(res, 404, "Not found");
  const owner = privateOwner(req, zone, config, ownerBytes);
  if (zone === "public" && inNamespace(path, rawPath, "/internal")) return notFound();

  if (inNamespace(path, rawPath, "/api/reports")) {
    if (zone === "public") return notFound();
    if (method === "POST" && isReport(rawPath)) return proxyReport(req, res, config, rawPath);
  }
  if (path.startsWith("/api/auth/")) {
    if (
      zone === "public" &&
      (path.startsWith("/api/auth/register") || path === "/api/auth/password")
    )
      return notFound();
    const requiredMethod = authMethod(path);
    if (path !== rawPath || !requiredMethod) return notFound();
    if (method !== requiredMethod) return methodNotAllowed(res, requiredMethod);
    return proxyAuth(req, res, config, zone, path, owner);
  }

  const read = method === "GET" || method === "HEAD";
  const shell = read && shellFile(path, zone);
  if (shell) {
    if (shell !== "/index.html") return staticFile(req, res, config.dist, shell);
    // The sign-in shell is public, but the configured image origins are not.
    const authenticated =
      owner ||
      (req.headers.cookie && (await hasSession(req, res, config, zone).catch(() => false)));
    if (authenticated) {
      secureResponse(res, (await readGroupImages(config.groupAssets)).origins);
      return staticFile(req, res, config.dist, shell);
    }
    return staticFile(req, res, config.dist, shell, true);
  }
  const page = isPage(path);

  // Keep Serve owner authorization independent of FastAPI availability.
  if (
    zone === "private" &&
    !owner &&
    !(req.headers.cookie && (await hasSession(req, res, config, zone)))
  )
    return denySession(req, res, zone, `${path}${url.search}`, page && read);

  const agents = path === "/api/agents" || path.startsWith("/api/agents/");
  // Private Serve mounts this namespace directly, not through the gateway.
  const agent = agents && zone === "public" && path === rawPath ? agentsRoute(path) : null;
  if (agents && !agent) return notFound();
  if (agent && method !== agent.method) return methodNotAllowed(res, agent.method);
  const intent = agent ? agent.intent : method === "POST" ? serverIntent(path) : undefined;
  if (!agent && !read && !intent) return methodNotAllowed(res, "GET, HEAD");

  if (zone === "public" && !(await hasSession(req, res, config, zone)))
    return denySession(req, res, zone, `${path}${url.search}`, page && read);

  if (intent) {
    if (zone === "public" && singleHeader(req, "origin") !== config.origins.public)
      return error(res, 403, "Origin not allowed");
    if (singleHeader(req, "x-pocket-intent") !== intent)
      return error(res, 403, `Missing ${intent} intent`);
  }
  if (agent) return proxyAgents(req, res, config, url, agent.intent);
  if (path === "/api/subscription-usage" && rawPath === path)
    return serveSubscriptionUsage(req, res, config.subscriptionUsage);
  if (isHealthApi(path) || intent) {
    const headers = backendHeaders(req, config, zone, owner);
    if (intent) headers["x-pocket-intent"] = intent;
    return proxyJson(req, res, new URL(`.${path}${url.search}`, config.server), { headers });
  }
  if (isTasksApi(path))
    return proxyJson(req, res, new URL(`.${path}${url.search}`, config.tasks), {
      headers: tasksHeaders(config, zone, "application/json"),
    });
  if (inNamespace(path, rawPath, groupImagesPath)) {
    if (path !== rawPath) return notFound();
    return serveGroupImages(req, res, config.groupAssets, path);
  }
  if (path.startsWith("/api/task-images/")) {
    if (!safeImagePath(rawPath)) return notFound();
    return proxyImage(req, res, url, config, zone);
  }
  if (page) secureResponse(res, (await readGroupImages(config.groupAssets)).origins);
  return staticFile(req, res, config.dist, page ? "/index.html" : path);
}

/** @param {Zone} zone @param {Config} config */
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
  const gatewayProof = (await readFile("/run/pocket-gateway-proof", "utf8")).replace(/\n$/, "");
  if (gatewayProof.length !== 64 || /[^0-9a-f]/.test(gatewayProof))
    throw new Error("The gateway proof file must contain a 64-digit lowercase hex token");
  // The services network is for upstream connections, not trusted Tailscale ingress.
  const ingress = process.env.POCKET_INGRESS_HOST || "127.0.0.1";
  const config = {
    owner,
    gatewayProof,
    dist: new URL("./dist/", import.meta.url),
    server: upstream("POCKET_SERVER_BASE_URL", "http://server:8080"),
    tasks: upstream("POCKET_TASKS_BASE_URL", "http://tasks:8080"),
    agentsSocket: "/run/pocket-agents/agents.sock",
    groupAssets: "/run/pocket-group-assets",
    subscriptionUsage: process.env.POCKET_SUBSCRIPTION_USAGE_DIR,
    origins: {
      private: origin("POCKET_PRIVATE_ORIGIN", "https://pocket.example.com:8443"),
      public: origin("POCKET_PUBLIC_ORIGIN", "https://pocket.example.com"),
    },
  };
  const listeners = [
    createGateway("private", config).listen(8080, ingress),
    createGateway("public", config).listen(8081, ingress),
  ];
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => listeners.forEach((listener) => listener.close()));
}

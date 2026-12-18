/** @import { Zone } from "./http.mjs" */
/** @typedef {"upload-image" | "send-prompt" | "send-password"} AgentIntent */

export const sessionPath = "/api/auth/session";
const authPosts = new Set([
  "/api/auth/register/options",
  "/api/auth/register/verify",
  "/api/auth/login/options",
  "/api/auth/login/verify",
  "/api/auth/password",
  "/api/auth/refresh",
  "/api/auth/logout",
]);
const shellIcons = new Set([
  "/icons/pocket.svg",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable.png",
]);

/** @param {string} path @param {string} rawPath @param {string} prefix */
export function inNamespace(path, rawPath, prefix) {
  return (
    path === prefix ||
    path.startsWith(`${prefix}/`) ||
    rawPath === prefix ||
    rawPath.startsWith(`${prefix}/`)
  );
}

/** @param {string} rawPath */
export function isReport(rawPath) {
  return /^\/api\/reports\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawPath);
}

/** @param {string} path */
export function authMethod(path) {
  if (path === sessionPath) return "GET";
  if (authPosts.has(path)) return "POST";
}

/** @param {string} path */
export function isPage(path) {
  return (
    path === "/sign-in" ||
    path === "/" ||
    path === "/tasks" ||
    path === "/access" ||
    /^\/agents(?:\/[^/]+)?\/?$/.test(path) ||
    /^\/(?:tasks|checks)\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(path)
  );
}

/** @param {string} path @param {Zone} zone */
export function shellFile(path, zone) {
  if (path === "/sign-in" || (zone === "public" && path === "/")) return "/index.html";
  if (zone === "public" && path === "/manifest.webmanifest") return "/manifest-public.webmanifest";
  if (/^\/assets\/[\w.-]+\.(?:css|js|woff2)$/.test(path) || shellIcons.has(path)) return path;
}

/** @param {string} path */
export function isHealthApi(path) {
  return (
    /^\/api\/(?:health|checks|alerts)$/.test(path) ||
    /^\/api\/alerts\/test\/[0-9a-f-]{36}$/.test(path) ||
    /^\/api\/checks\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path)
  );
}

/** @param {string} path */
export function serverIntent(path) {
  if (path === "/api/alerts/test") return "test-alert";
  if (/^\/api\/checks\/[a-z0-9]+(?:-[a-z0-9]+)*\/baseline$/.test(path)) return "accept-baseline";
}

/** @param {string} path */
export function isTasksApi(path) {
  return path === "/api/tasks" || /^\/api\/tasks\/[^/]+$/.test(path);
}

// URL parsing normalizes dot segments, so check the raw route as well as the decoded segments.
/** @param {string} rawPath */
export function safeImagePath(rawPath) {
  if (!rawPath.startsWith("/api/task-images/")) return false;
  let path;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  return !path.includes("\\") && !path.split("/").some((part) => part === "." || part === "..");
}

/** @param {string} path @returns {{method: "GET", intent?: never} | {method: "POST", intent: AgentIntent} | null} */
export function agentsRoute(path) {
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

import { error, singleHeader } from "./http.mjs";
import { fetchUpstream, proxyJson } from "./proxy.mjs";
import { sessionPath } from "./routes.mjs";
import { backendHeaders } from "./zone-policy.mjs";

/** @import { Config, Incoming, Reply, Zone } from "./http.mjs" */

/** @param {Incoming} req @param {Reply} res @param {Config} config @param {Zone} zone */
export async function hasSession(req, res, config, zone) {
  const response = await fetchUpstream(res, new URL(`.${sessionPath}`, config.server), {
    headers: backendHeaders(req, config, zone),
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
  return (
    typeof session === "object" &&
    session !== null &&
    "authenticated" in session &&
    session.authenticated === true &&
    "zone" in session &&
    session.zone === zone
  );
}

/** @param {Incoming} req @param {Reply} res @param {Config} config @param {Zone} zone @param {string} path @param {string} [owner] */
export function proxyAuth(req, res, config, zone, path, owner) {
  if (req.method === "GET" && owner) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ authenticated: true, zone }));
  }
  const headers = backendHeaders(req, config, zone, owner);
  const target = new URL(`.${path}`, config.server);
  if (req.method === "GET") {
    // Let the shell skip an otherwise doomed refresh without exposing the HttpOnly cookie.
    const cookie = `__Host-pocket-${zone}-refresh=`;
    if (
      req.headers.cookie?.split(";").some((pair) => {
        const value = pair.trim();
        return value.startsWith(cookie) && value.length > cookie.length;
      })
    )
      res.setHeader("X-Pocket-Refresh", "available");
    return proxyJson(req, res, target, { headers }, true);
  }
  if (headers.Origin !== config.origins[zone]) return error(res, 403, "Origin not allowed");
  const type = singleHeader(req, "content-type");
  if (type === undefined || !/^\s*application\/json\s*(?:;|$)/i.test(type))
    return error(res, 415, "Expected application/json");
  headers["Content-Type"] = type;
  return proxyJson(req, res, target, { headers, body: req, duplex: "half" }, true);
}

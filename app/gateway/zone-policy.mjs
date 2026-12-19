import { timingSafeEqual } from "node:crypto";
import { error, singleHeader } from "./http.mjs";

/** @import { Config, Incoming, Reply, Zone } from "./http.mjs" */

const loginHeader = "tailscale-user-login";
const zoneHeader = "x-pocket-zone";
const gatewayProofHeader = "x-pocket-gateway-proof";

/** @param {Incoming} req @param {Zone} zone @param {Config} config @param {Buffer} ownerBytes */
export function privateOwner(req, zone, config, ownerBytes) {
  if (zone !== "private") return;
  const provided = singleHeader(req, loginHeader);
  if (provided === undefined) return;
  const login = Buffer.from(provided);
  if (ownerBytes.length === login.length && timingSafeEqual(ownerBytes, login)) return config.owner;
}

/** @param {Config} config @param {Zone} zone @returns {Record<string, string>} */
export function serverHeaders(config, zone) {
  return {
    [zoneHeader]: zone,
    [gatewayProofHeader]: config.gatewayProof,
    Accept: "application/json",
  };
}

/** @param {Incoming} req @param {Config} config @param {Zone} zone @param {string} [owner] */
export function backendHeaders(req, config, zone, owner) {
  const headers = serverHeaders(config, zone);
  const origin = singleHeader(req, "origin");
  if (origin !== undefined) headers.Origin = origin;
  if (req.headers.cookie !== undefined) headers.Cookie = req.headers.cookie;
  if (owner) headers[loginHeader] = owner;
  return headers;
}

/** @param {Config} config @param {Zone} zone @param {string} accept */
export function tasksHeaders(config, zone, accept) {
  return { [loginHeader]: config.owner, [zoneHeader]: zone, Accept: accept };
}

/** @param {Config} config @returns {Record<string, string>} */
export function agentsHeaders(config) {
  return { [loginHeader]: config.owner, Accept: "application/json" };
}

/** @param {Reply} res @param {Iterable<string>} [imageOrigins] */
export function secureResponse(res, imageOrigins) {
  const imgSrc = imageOrigins ? ["'self'", "blob:", ...imageOrigins].join(" ") : "'self' blob:";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src ${imgSrc}; frame-src 'self'; manifest-src 'self'; worker-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

/** @param {Incoming} req @param {Reply} res @param {Zone} zone @param {string} next @param {boolean} redirect */
export function denySession(req, res, zone, next, redirect) {
  if (redirect && req.headers.accept?.includes("text/html")) {
    const signIn = zone === "public" ? "/" : "/sign-in";
    res.writeHead(303, { Location: `${signIn}?next=${encodeURIComponent(next)}` });
    res.end();
    return;
  }
  res.setHeader("X-Pocket-Session", "required");
  return zone === "public" ? error(res, 401, "Sign in required") : error(res, 403, "Forbidden");
}

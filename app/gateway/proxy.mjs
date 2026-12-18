import { request } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { error, singleHeader, upstreamSignal } from "./http.mjs";
import { agentsHeaders, serverHeaders, tasksHeaders } from "./zone-policy.mjs";

/** @import { Config, Incoming, Reply, Zone } from "./http.mjs" */
/** @import { AgentIntent } from "./routes.mjs" */

/** @param {Reply} res @param {URL} target @param {RequestInit} init */
export function fetchUpstream(res, target, init) {
  return fetch(target, { ...init, redirect: "error", signal: upstreamSignal(res, 4500) });
}

/** @param {Incoming} req @param {Reply} res @param {URL} target @param {RequestInit} init @param {boolean} auth */
export async function proxyJson(req, res, target, init, auth = false) {
  const response = await fetchUpstream(res, target, { ...init, method: req.method });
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

const imageTypes = new Set(["image/gif", "image/jpeg", "image/png", "image/svg+xml", "image/webp"]);

// Only image types pass; an SVG opened on its own cannot run scripts.
/** @param {Incoming} req @param {Reply} res @param {URL} url @param {Config} config @param {Zone} zone */
export async function proxyImage(req, res, url, config, zone) {
  const response = await fetch(new URL(`.${url.pathname}`, config.tasks), {
    method: req.method,
    headers: tasksHeaders(config, zone, "image/*"),
    redirect: "error",
    signal: upstreamSignal(res, 30_000),
  });
  const type = response.headers.get("content-type");
  if (!response.ok || type === null || !imageTypes.has(type)) {
    await response.body?.cancel();
    return error(res, response.ok ? 502 : response.status, "Image not available");
  }
  /** @type {Record<string, string>} */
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

/** @param {Incoming} req @param {Reply} res @param {Config} config @param {string} path */
export function proxyReport(req, res, config, path) {
  const headers = serverHeaders(config, "private");
  const authorization = singleHeader(req, "authorization");
  const type = singleHeader(req, "content-type");
  if (authorization !== undefined) headers.Authorization = authorization;
  if (type !== undefined) headers["Content-Type"] = type;
  return proxyJson(req, res, new URL(`.${path}`, config.server), {
    headers,
    body: req,
    duplex: "half",
  });
}

/** @param {Incoming} req @param {Reply} res @param {Config} config @param {URL} url @param {AgentIntent} [intent] */
export async function proxyAgents(req, res, config, url, intent) {
  const headers = agentsHeaders(config);
  const authorization = singleHeader(req, "authorization");
  if (authorization !== undefined) headers.Authorization = authorization;
  if (intent) {
    const type = singleHeader(req, "content-type");
    if (type === undefined) return error(res, 415, "Expected one Content-Type");
    headers["Content-Type"] = type;
    headers["X-Pocket-Intent"] = intent;
  }
  /** @type {PromiseWithResolvers<Incoming>} */
  const { promise, resolve, reject } = Promise.withResolvers();
  const upstream = request(
    {
      socketPath: config.agentsSocket,
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers,
      signal: upstreamSignal(res, 30_000),
    },
    resolve,
  );
  upstream.once("error", reject);
  if (intent) req.pipe(upstream);
  else upstream.end();
  const response = await promise;
  for (const name of ["content-type", "www-authenticate", "allow"]) {
    const value = response.headers[name];
    if (value !== undefined) res.setHeader(name, value);
  }
  // Node provides the status code on client responses, not on server requests.
  res.writeHead(/** @type {number} */ (response.statusCode));
  await pipeline(response, res);
}

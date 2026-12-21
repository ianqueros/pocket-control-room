/** @typedef {import("node:http").IncomingMessage} Incoming */
/** @typedef {import("node:http").ServerResponse} Reply */
/** @typedef {"private" | "public"} Zone */
/**
 * @typedef {object} Config
 * @property {string} owner
 * @property {string} gatewayProof
 * @property {URL} dist
 * @property {URL} server
 * @property {URL} tasks
 * @property {string} agentsSocket
 * @property {string} [groupAssets]
 * @property {string} [subscriptionUsage]
 * @property {Record<Zone, string>} origins
 */

/** @param {Incoming} req @param {string} name */
export function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

/** @param {Reply} res @param {number} status @param {string} detail */
export function error(res, status, detail) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ detail }));
}

/** @param {Reply} res @param {string} allow */
export function methodNotAllowed(res, allow) {
  res.setHeader("Allow", allow);
  return error(res, 405, "Method not allowed");
}

/** @param {Reply} res @param {number} timeout */
export function upstreamSignal(res, timeout) {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  return AbortSignal.any([AbortSignal.timeout(timeout), abort.signal]);
}

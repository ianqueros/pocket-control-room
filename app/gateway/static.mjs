import { open } from "node:fs/promises";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { error } from "./http.mjs";

/** @import { Incoming, Reply } from "./http.mjs" */

const mediaTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webmanifest", "application/manifest+json"],
  [".woff2", "font/woff2"],
]);

// In the hidden diagram frame only, allow the inline styles Mermaid writes while drawing.
const diagramPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'";

/** @param {Incoming} req @param {Reply} res @param {URL} directory @param {string} path @param {boolean} [signInShell] */
export async function staticFile(req, res, directory, path, signInShell = false) {
  const type = mediaTypes.get(extname(path));
  if (!type || !/^\/(?:[\w-]+\/)*[\w.-]+$/.test(path)) return error(res, 404, "Not found");
  let file;
  try {
    file = await open(new URL(`.${path}`, directory), "r");
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT" || code === "ENOTDIR") return error(res, 404, "Not found");
    throw err;
  }
  try {
    if (signInShell) {
      const html = (await file.readFile("utf8")).replace(
        "</head>",
        '<meta name="pocket-sign-in-shell"></head>',
      );
      res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(html) });
      return res.end(req.method === "HEAD" ? undefined : html);
    }
    const { size } = await file.stat();
    if (path === "/diagram.html") res.setHeader("Content-Security-Policy", diagramPolicy);
    res.writeHead(200, { "Content-Type": type, "Content-Length": size });
    if (req.method === "HEAD") res.end();
    else await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}

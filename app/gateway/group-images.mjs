import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { error } from "./http.mjs";

/** @import { Incoming, Reply } from "./http.mjs" */

export const groupImagesPath = "/api/group-images";
const maxMappingBytes = 32 * 1024;
const maxImageBytes = 1024 * 1024;
const basename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const mediaTypes = new Map([
  [".avif", "image/avif"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);

/** @param {string} path @param {number} maxSize */
async function openAsset(path, maxSize) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (stat.isFile() && stat.size > 0 && stat.size <= maxSize) return { file, size: stat.size };
  } catch (err) {
    await file.close();
    throw err;
  }
  await file.close();
}

/** @param {string | undefined} directory */
export async function readGroupImages(directory) {
  /** @type {Map<string, string>} */
  const images = new Map();
  /** @type {Set<string>} */
  const origins = new Set();
  if (!directory) return { images, origins };

  /** @type {unknown} */
  let raw;
  try {
    const opened = await openAsset(join(directory, "groups.json"), maxMappingBytes);
    if (!opened) return { images, origins };
    const { file, size } = opened;
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
      raw = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    return { images, origins }; // Optional decoration must not stop the board.
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { images, origins };
  for (const [group, value] of Object.entries(raw)) {
    if (!group.trim() || !value || typeof value !== "object" || Object.keys(value).length !== 1)
      continue;
    if (
      typeof value.file === "string" &&
      basename.test(value.file) &&
      mediaTypes.has(extname(value.file))
    ) {
      images.set(group, `${groupImagesPath}/${value.file}`);
    } else if (typeof value.url === "string") {
      const url = URL.parse(value.url);
      if (url?.protocol !== "https:" || url.username || url.password || url.hash) continue;
      images.set(group, url.href);
      origins.add(url.origin);
    }
  }
  return { images, origins };
}

/** @param {Incoming} req @param {Reply} res @param {string | undefined} directory @param {string} path */
export async function serveGroupImages(req, res, directory, path) {
  const { images } = await readGroupImages(directory);
  if (path === groupImagesPath) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(req.method === "HEAD" ? undefined : JSON.stringify(Object.fromEntries(images)));
  }
  const name = path.slice(groupImagesPath.length + 1);
  const type = mediaTypes.get(extname(name));
  if (!directory || !basename.test(name) || !type) return error(res, 404, "Not found");
  let mapped = false;
  for (const source of images.values()) {
    if (source === path) {
      mapped = true;
      break;
    }
  }
  if (!mapped) return error(res, 404, "Not found");
  const opened = await openAsset(join(directory, name), maxImageBytes).catch(() => undefined);
  if (!opened) return error(res, 404, "Not found");
  const { file, size } = opened;
  try {
    // A directly opened SVG must not act as a same-origin script document.
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.writeHead(200, { "Content-Type": type, "Content-Length": size });
    if (req.method === "HEAD") res.end();
    else await pipeline(file.createReadStream({ autoClose: false, end: size - 1 }), res);
  } finally {
    await file.close();
  }
}

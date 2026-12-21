import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** @param {string} path @param {number} maxSize */
export async function openAsset(path, maxSize) {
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

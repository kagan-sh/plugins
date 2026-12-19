// @ts-check
// Node's fs/promises plus the `exists` helper kagan's fs/promises module provides.
import { access } from "node:fs/promises";

export * from "node:fs/promises";

/** @param {string} path */
export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

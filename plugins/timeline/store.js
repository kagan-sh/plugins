// @ts-check
// Which timeline file each thread shows, and reading that file.
// The plugin writes only its own links file; the timeline file belongs to the agent that keeps it.
import { exists, mkdir, readFile, stat, writeFile } from "fs/promises";
import { join, resolve } from "path";
import { homedir } from "os";
import process from "process";
import { settings } from "kagan/host";
import { parseTimeline } from "./timeline.js";

/** @typedef {ReturnType<typeof parseTimeline>} Parsed */

function linksFile() {
  if (!process.dataDir) throw new Error("kagan gave this plugin no data folder");
  return join(process.dataDir, "links.json");
}

/** @param {string} path */
async function readText(path) {
  const text = await readFile(path, "utf8");
  if (typeof text !== "string") throw new Error(`${path} is not UTF-8 text`);
  return text;
}

/** @returns {Promise<Record<string, string>>} */
async function readLinks() {
  const file = linksFile();
  return (await exists(file)) ? JSON.parse(await readText(file)) : {};
}

/** The timeline file a thread shows, or null when none is linked. */
export async function linkOf(/** @type {string} */ threadId) {
  return (await readLinks())[threadId] ?? null;
}

/** Points a thread at a timeline file. The file must already be readable and valid. */
export async function link(/** @type {string} */ threadId, /** @type {string} */ path) {
  const loaded = await load(path);
  if (!loaded.parsed.ok) throw new Error(`${path} is not a valid timeline:\n${loaded.parsed.errors.map(e => `  ${e}`).join("\n")}`);
  const links = await readLinks();
  links[threadId] = path;
  if (process.dataDir) await mkdir(process.dataDir, { recursive: true });
  await writeFile(linksFile(), JSON.stringify(links, null, 2));
}

/** An absolute path from what a person or agent typed, relative to where they typed it. */
export function absolute(/** @type {string} */ typed, /** @type {string} */ cwd) {
  if (typed === "~" || typed.startsWith("~/")) return join(homedir(), typed.slice(1));
  return resolve(cwd, typed);
}

/** Checks that a path is inside the Plans folder, returning it. */
export function inPlans(/** @type {string} */ path) {
  const root = settings().plansDir;
  if (typeof root !== "string" || !root) throw new Error("Set the Plans folder first: Settings → Plugins → Timeline → Plans folder. The plugin reads timeline files only inside it.");
  if (!path.startsWith(root.endsWith("/") ? root : `${root}/`)) throw new Error(`${path} is outside the Plans folder (${root}). Move the plan there, or pick a wider Plans folder in Settings.`);
  return path;
}

/**
 * Reads a timeline file. The person grants reads with the Plans folder setting, so a file
 * outside it is refused here with that reason, before the host refuses it with a vaguer one.
 * @returns {Promise<{ mtimeMs: number, parsed: Parsed }>}
 */
export async function load(/** @type {string} */ path) {
  inPlans(path);
  const [info, text] = await Promise.all([stat(path), readText(path)]);
  return { mtimeMs: info.mtimeMs, parsed: parseTimeline(text) };
}

/** The file's last change time, to decide whether to read it again. */
export async function changedAt(/** @type {string} */ path) {
  return (await stat(path)).mtimeMs;
}

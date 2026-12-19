// @ts-check
// `kg timeline use|check|show`: how agents link, check and read a timeline without guessing its format.
import { post } from "kagan/panel";
import { describe } from "./timeline.js";
import { current, PANEL, refresh } from "./panel.js";
import { absolute, link, linkOf, load } from "./store.js";

const USAGE = "kg timeline use <path> | check [path] | show [--json]";

/**
 * @param {{ command: string, argv: string[], cwd: string, threadId?: string }} job
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export async function cli(job) {
  try {
    return { exitCode: 0, stdout: `${await run(job)}\n`, stderr: "" };
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n` };
  }
}

/** @param {{ command: string, argv: string[], cwd: string, threadId?: string }} job */
async function run(job) {
  const [first, ...rest] = job.argv;
  if (rest.length || (first?.startsWith("--") && !(job.command === "show" && first === "--json"))) throw new Error(`Usage: ${USAGE}`);
  if (job.command === "use") {
    if (!first) throw new Error("Usage: kg timeline use <path>");
    const path = absolute(first, job.cwd);
    await link(thread(job), path);
    await refresh();
    await post(PANEL, current()).catch(() => {});
    return `This thread now shows ${path}.`;
  }
  if (job.command === "check") {
    const path = first ? absolute(first, job.cwd) : await linked(job);
    const { parsed } = await load(path);
    if (!parsed.ok) throw new Error(`${path} has ${parsed.errors.length} problem(s):\n${parsed.errors.map(e => `  ${e}`).join("\n")}`);
    return `${path} is a valid timeline.`;
  }
  if (job.command === "show") {
    const path = await linked(job);
    const { parsed } = await load(path);
    if (!parsed.ok) throw new Error(`${path} has problems; run kg timeline check:\n${parsed.errors.map(e => `  ${e}`).join("\n")}`);
    return first === "--json" ? JSON.stringify({ path, timeline: parsed.timeline }) : `${path}\n\n${describe(parsed.timeline)}`;
  }
  throw new Error(`Usage: ${USAGE}`);
}

function thread(/** @type {{ threadId?: string }} */ job) {
  if (!job.threadId) throw new Error("Run this inside a kagan thread: the timeline is linked to the thread that runs it.");
  return job.threadId;
}

async function linked(/** @type {{ threadId?: string }} */ job) {
  const path = await linkOf(thread(job));
  if (!path) throw new Error("This thread has no timeline yet. Write one, then run kg timeline use <path>.");
  return path;
}

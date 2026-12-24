// @ts-check
/** Evidence for a title: what was said, what changed, where it runs.
 *
 * Failure contract: every read is best effort. A thread that is not listed in
 * this window answers nothing; the failure is a debug log line, not a throw.
 */
import { log } from "kagan/host";
import { changes, events, environment, project } from "kagan/threads";
import { isPlaceholder, isUsefulPath } from "./name.js";
import { openFence } from "./text.js";

/** A folder name that is a generated id or placeholder slug, not a topic. */
const GENERATED_FOLDER =
  /^(thr_[a-f0-9]+|env_[a-f0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|agent(?:-\d+)?)$/i;

/** Default/trunk branch names that add no topic signal. */
const TRUNK_BRANCH =
  /^(main|master|develop|development|dev|trunk|default|release|staging|production)$/i;

/** Generic binary/cancel answers that carry no topic signal on their own. */
const TRIVIAL_ANSWER = /^(yes|no|ok|okay|cancel|skip|confirm|deny|allow|allow always|deny once)$/i;

/** Text caps keep one long paste from costing more than a 50 ms slice. */
const MAX_LINE_CHARS = 1000;
const MAX_PROMPT_CHARS = 2400;
const MAX_GOAL_CHARS = 1200;
const MAX_RECENT_CHARS = 600;
const MAX_PATHS = 60;
/** A line is only cut when this much of it can stay; a shorter scrap is noise. */
const MIN_CUT = 200;
/** Room between the two ends: a line break, and the two fence lines that may be needed. */
const CLIP_JOIN = 9;
/** A character of a Latin word, link or token. Scripts written without spaces are left alone. */
const LATIN = "[!-~\\u00a1-\\u024f]";
const STARTS_LATIN = new RegExp(`^${LATIN}`);
const LATIN_TAIL = new RegExp(`${LATIN}+$`);
const LATIN_HEAD = new RegExp(`^${LATIN}+`);

/**
 * Keep the start and end of a long message without cutting a Latin word in half.
 * The line break stops the two ends from joining into a phrase, and a code
 * fence the cut goes through is closed or opened again, so code stays code.
 * @param {unknown} value
 * @param {number} max
 */
function clipText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text.length <= max) return text;
  const room = max - CLIP_JOIN;
  if (room <= 0) return "";
  const headEnd = Math.ceil(room / 2);
  const tailStart = text.length - (room - headEnd);
  let head = text.slice(0, headEnd);
  if (STARTS_LATIN.test(text.charAt(headEnd))) head = head.replace(LATIN_TAIL, "");
  let tail = text.slice(tailStart);
  if (LATIN_TAIL.test(text.charAt(tailStart - 1))) tail = tail.replace(LATIN_HEAD, "");
  const pieces = [head.trim()];
  const headFence = openFence(head);
  const tailFence = openFence(text.slice(0, text.length - tail.length));
  if (headFence !== tailFence) {
    if (headFence) pieces.push(headFence.repeat(3));
    if (tailFence) pieces.push(tailFence.repeat(3));
  }
  pieces.push(tail.trim());
  return pieces.filter(Boolean).join("\n");
}

/**
 * Add a line to a zone: whole, or cut to the room when enough of it stays.
 * @param {string[]} zone
 * @param {string} line
 * @param {number} room
 * @returns {number} the characters used, 0 when the line does not belong here
 */
function addLine(zone, line, room) {
  if (line.length > room && room < MIN_CUT) return 0;
  const kept = clipText(line, room);
  if (!kept) return 0;
  zone.push(kept);
  return kept.length + 1;
}

/**
 * @typedef {{ goal: string[], recent: string[], prompt: string, paths: string[],
 *   project?: string, eventsRead?: boolean }} Signal
 */

/**
 * Normalize a file path for cross-platform deduplication.
 * @param {string} raw
 */
function normalizePath(raw) {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean, projects?: Map<string, unknown> }} [opts]
 * @returns {Promise<Signal>}
 */
export async function gatherSignal(thread, opts = {}) {
  const [changed, said, place] = await Promise.all([
    readChanges(thread, opts),
    readSaid(thread, opts),
    opts.deep ? readLocation(thread, opts.projects) : Promise.resolve({ goal: [], recent: [], project: "" }),
  ]);

  // Prioritize event paths alongside changed files so a large branch diff
  // never crowds out explicit file.changed paths before the path cap.
  const combinedPaths = [...new Set([...said.paths, ...changed])].slice(0, MAX_PATHS);

  return {
    goal: [...said.goal, ...place.goal],
    recent: [...said.recent, ...place.recent],
    // Only what the person said or answered; paths and tool lines are not a prompt.
    prompt: said.prompt,
    paths: combinedPaths,
    project: place.project,
    eventsRead: said.ok,
  };
}

/**
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean }} opts
 * @returns {Promise<string[]>}
 */
async function readChanges(thread, opts) {
  // Soft sweeps: uncommitted only. Deep sweeps: also the branch.
  const scopes = opts.deep
    ? /** @type {const} */ (["uncommitted", "branch"])
    : /** @type {const} */ (["uncommitted"]);
  const lists = await Promise.all(
    scopes.map(async (scope) => {
      /** @type {string[]} */
      const paths = [];
      try {
        const ch = await changes(thread.id, scope);
        const files = Array.isArray(ch?.files) ? ch.files : [];
        for (const f of files) {
          if (paths.length >= MAX_PATHS) break;
          if (!f || typeof f !== "object") continue;
          for (const raw of [f.path, f.oldPath]) {
            if (typeof raw !== "string" || !raw.trim()) continue;
            const path = normalizePath(raw);
            if (isUsefulPath(path)) paths.push(path);
          }
        }
      } catch (error) {
        // Missing branch/base or unlisted thread is expected; keep it at debug.
        log("debug", `changes ${thread.id} ${scope}: ${error}`);
      }
      return paths;
    }),
  );
  return lists.flat().slice(0, MAX_PATHS);
}

/**
 * Merge earliest and newest event windows in chronological order without duplicates.
 * @param {import("kagan/threads").Event[]} head
 * @param {import("kagan/threads").Event[]} tailDesc
 */
function mergeEventWindows(head, tailDesc) {
  const tail = tailDesc.slice().reverse();
  if (!head.length) return tail;
  const hasSeq =
    head.some((e) => e && typeof e.seq === "number") &&
    tail.some((e) => e && typeof e.seq === "number");
  if (!hasSeq) {
    // Test stubs without seq: avoid duplicating identical references/events.
    return tail.length >= head.length ? tail : head;
  }
  /** @type {Map<number, import("kagan/threads").Event>} */
  const bySeq = new Map();
  for (const ev of [...head, ...tail]) {
    if (ev && typeof ev === "object" && typeof ev.seq === "number") bySeq.set(ev.seq, ev);
  }
  return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, ev]) => ev);
}

/**
 * The opening lines are the goal, the rest is the latest state.
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean }} opts
 */
async function readSaid(thread, opts) {
  /** @type {string[]} */
  const goal = [];
  /** @type {string[]} */
  const recent = [];
  /** @type {string[]} */
  const later = [];
  /** @type {string[]} */
  const prompt = [];
  /** @type {string[]} */
  const paths = [];
  let ok = false;
  let promptChars = 0;
  let goalChars = 0;
  let recentChars = 0;
  try {
    // Read newest events for latest state, plus earliest events on deep reads so
    // the opening prompt is never lost on long threads.
    const tailDesc = await events(thread.id, { limit: opts.deep ? 100 : 40, order: "desc" });
    let head = [];
    if (opts.deep && Array.isArray(tailDesc) && tailDesc.length >= 25) {
      try {
        const earliest = await events(thread.id, { limit: 25, order: "asc" });
        if (Array.isArray(earliest)) head = earliest;
      } catch (error) {
        log("debug", `events head ${thread.id}: ${error}`);
      }
    }
    if (Array.isArray(tailDesc)) {
      ok = true;
      for (const ev of mergeEventWindows(head, tailDesc)) {
        if (!ev || typeof ev !== "object") continue;
        const data =
          ev.data && typeof ev.data === "object"
            ? /** @type {Record<string, unknown>} */ (ev.data)
            : {};
        const read = readEvent(String(ev.type || ""), data);
        if (read.paths.length && paths.length < MAX_PATHS) paths.push(...read.paths);
        if (!read.lines.length && !read.prompt.length) continue;
        for (const line of read.prompt) {
          promptChars += addLine(prompt, line, MAX_PROMPT_CHARS - promptChars);
        }
        for (const line of read.lines) {
          // After the opening message, a line takes at most half of what is left,
          // so a short task still fits behind a long message.
          const left = MAX_GOAL_CHARS - goalChars;
          const used = goal.length < 10 ? addLine(goal, line, goal.length ? left >> 1 : left) : 0;
          if (used) goalChars += used;
          else later.push(line);
        }
      }
    }
    // Newest first, so what was said last is kept when the room runs out.
    for (const line of later.reverse()) {
      const room = MAX_RECENT_CHARS - recentChars;
      recentChars += addLine(recent, line, line.length > MIN_CUT ? room >> 1 : room);
    }
    recent.reverse();
  } catch (error) {
    log("warn", `events ${thread.id}: ${error}`);
  }
  return { goal, recent, prompt: prompt.join("\n"), paths, ok };
}

/**
 * What one event says, and whether it is something the person said.
 * Host notices and tool names are excluded so system scaffolding never
 * crowds out the user's prompt.
 * @param {string} type
 * @param {Record<string, unknown>} data
 * @returns {{ lines: string[], prompt: string[], paths: string[] }}
 */
function readEvent(type, data) {
  /** @type {{ lines: string[], prompt: string[], paths: string[] }} */
  const out = { lines: [], prompt: [], paths: [] };
  if (type === "message" && typeof data.text === "string") {
    // Only explicit user messages count as the person's prompt.
    if (data.role !== "user") return out;
    const text = clipText(data.text, MAX_LINE_CHARS);
    if (!text) return out;
    out.lines.push(text);
    out.prompt.push(text);
  }
  if (type === "answered") {
    const answerText = clipText(data.text, MAX_LINE_CHARS);
    const option = clipText(data.option, MAX_LINE_CHARS);
    const declined = /^(no|cancel|deny|skip)$/i.test(option || answerText);

    if (answerText && !TRIVIAL_ANSWER.test(answerText)) {
      out.lines.push(answerText);
      out.prompt.push(answerText);
    } else if (option && !TRIVIAL_ANSWER.test(option)) {
      out.lines.push(option);
      out.prompt.push(option);
    }

    if (data.fields && typeof data.fields === "object") {
      for (const value of Object.values(/** @type {Record<string, unknown>} */ (data.fields))) {
        const text = clipText(value, MAX_LINE_CHARS);
        if (text && !TRIVIAL_ANSWER.test(text)) {
          out.lines.push(text);
          out.prompt.push(text);
        }
      }
    }

    if (!declined && typeof data.title === "string" && data.title.trim()) {
      const summarized = summarizeAnswered(data.title);
      if (summarized.length) {
        out.lines.push(...summarized);
        // Only treat an install/confirmation title as prompt evidence when no custom answer text was given.
        if (!out.prompt.length) out.prompt.push(summarized.join(" "));
      }
    }
  }
  if (type === "file.changed" && typeof data.path === "string" && data.path.trim()) {
    const path = normalizePath(clipText(data.path, 400));
    if (isUsefulPath(path)) out.paths.push(path);
  }
  if (type === "file.predicted" && typeof data.path === "string" && data.path.trim()) {
    const path = normalizePath(clipText(data.path, 400));
    if (isUsefulPath(path)) out.paths.push(path);
  }
  return out;
}

/**
 * Branch and folder, only on a deep sweep.
 * @param {import("kagan/threads").Thread} thread
 * @param {Map<string, unknown>} [projects] one sweep's project cache
 */
async function readLocation(thread, projects) {
  /** @type {string[]} */
  const goal = [];
  /** @type {string[]} */
  const recent = [];
  let branchSlug = "";
  let projectName = "";

  try {
    if (thread?.projectId) {
      const projectId = String(thread.projectId);
      /** @type {{ name?: unknown, kind?: unknown } | undefined} */
      let proj = /** @type {{ name?: unknown, kind?: unknown } | undefined} */ (projects?.get(projectId));
      if (!projects?.has(projectId)) {
        proj = await project(projectId);
        projects?.set(projectId, proj);
      }
      const name = typeof proj?.name === "string" ? proj.name.trim() : "";
      const isPersonal = proj?.kind === "personal" || /^personal$/i.test(name);
      if (name && !isPersonal) {
        projectName = name.toLowerCase();
        goal.push(name);
      }
    }
  } catch (error) {
    log("debug", `project ${thread?.projectId}: ${error}`);
  }

  try {
    if (thread?.environmentId) {
      const env = await environment(thread.environmentId);
      const isPersonalEnv = /** @type {{ provider?: unknown }} */ (env)?.provider === "personal";
      if (typeof env?.branch === "string") {
        const cleanedBranch = env.branch
          .trim()
          .replace(/^refs\/heads\//i, "")
          .replace(/^origin\//i, "");
        if (cleanedBranch && !TRUNK_BRANCH.test(cleanedBranch)) {
          const normalizedBranch = cleanedBranch.replace(/[-_/]+/g, " ").trim();
          if (normalizedBranch) {
            branchSlug = normalizedBranch.toLowerCase();
            recent.push(clipText(normalizedBranch, 200));
          }
        }
      }
      if (!isPersonalEnv && typeof env?.path === "string") {
        const folder = env.path.trim().split(/[/\\]/).filter(Boolean).pop() || "";
        const normalizedFolder = folder.replace(/[-_]+/g, " ").trim();
        if (
          folder &&
          normalizedFolder &&
          !GENERATED_FOLDER.test(folder) &&
          !isPlaceholder(folder) &&
          normalizedFolder.toLowerCase() !== branchSlug &&
          normalizedFolder.toLowerCase() !== projectName
        ) {
          recent.push(clipText(normalizedFolder, 200));
        }
      }
    }
  } catch (error) {
    log("debug", `environment ${thread?.environmentId}: ${error}`);
  }

  return { goal, recent, project: projectName };
}

/**
 * The useful words of a question the person answered.
 * @param {string} title
 */
function summarizeAnswered(title) {
  const head = (String(title || "").split(/\r?\n/)[0] || "").trim();
  const install = head.match(/^Install\s+(.+?)(?:\s+\d|\s+\(|$)/i);
  if (install) {
    /** @type {string[]} */
    const bits = [install[1].replace(/\s+\d+(\.\d+)*$/, "").trim()];
    const id = head.match(/\((dev\.[^)]+)\)/);
    if (id) bits.push(id[1].split(".").pop() || "");
    return [...new Set(bits.filter(Boolean))];
  }
  return head.length >= 8 && head.length < 120 ? [head] : [];
}

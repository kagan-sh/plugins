// @ts-check
// The Timeline tab's state: reading the thread's file and answering its page.
// The page draws HTML in the right sidebar; every read and host call stays in this script.
import { changed, unwatch, watch as watchFile } from "kagan/files";
import { context, onContextChanged, openUrl } from "kagan/host";
import { post } from "kagan/panel";
import { changedAt, inPlans, linkOf, load } from "./store.js";
import { viewModel } from "./view.js";

/** @typedef {import("./view.js").Shown} Shown */
/** @typedef {import("./view.js").ViewModel} ViewModel */

export const PANEL = "timeline";

let error = "";
/** @type {Shown | null} */
let shown = null;
/** Open things by id: a step's trace, or the `finished` and `decisions` folds. */
const open = new Set();
/** The one timeline file currently watched, or null. @type {string | null} */
let watched = null;
/** @type {Promise<unknown>} */
let queue = Promise.resolve();

/** Reads the thread's file again when the thread, the link or the file changed. Says whether anything did. */
export function refresh(force = false) {
  const run = queue.then(() => refreshOnce(force), () => refreshOnce(force));
  queue = run.then(() => undefined, () => undefined);
  return run;
}

async function refreshOnce(force = false) {
  const before = JSON.stringify(current());
  try {
    const threadId = threadOnScreen();
    const path = threadId ? await linkOf(threadId) : null;
    if (path) inPlans(path);
    await keepWatch(path);
    if (!path) {
      shown = null;
    } else if (force || path !== shown?.path || (await changedAt(path)) !== shown.mtimeMs) {
      const { mtimeMs, parsed } = await load(path);
      if (path !== shown?.path) open.clear();
      shown = parsed.ok
        ? { path, mtimeMs, timeline: parsed.timeline, problems: [] }
        : { path, mtimeMs, timeline: null, problems: parsed.errors };
    }
    error = "";
  } catch (reason) {
    error = reason instanceof Error ? reason.message : String(reason);
    if (watched) {
      unwatch(watched);
      watched = null;
    }
  }
  return before !== JSON.stringify(current());
}

/** @param {string | null} path */
async function keepWatch(path) {
  if (path === watched) return;
  if (watched) unwatch(watched);
  watched = null;
  if (path) {
    await watchFile(path);
    watched = path;
  }
}

/** @returns {ViewModel} */
export function current() {
  return viewModel({ error, shown }, open);
}

/**
 * Answers one page request.
 * @param {unknown} raw
 * @returns {Promise<ViewModel | null>}
 */
export async function message(raw) {
  const request = /** @type {{ type?: unknown, id?: unknown, url?: unknown }} */ (raw && typeof raw === "object" ? raw : {});
  if (request.type === "state") {
    await refresh();
    return current();
  }
  if (request.type === "toggle") {
    const id = typeof request.id === "string" ? request.id : "";
    if (!open.delete(id)) open.add(id);
    await refresh();
    return current();
  }
  if (request.type === "openUrl") {
    await openUrl(String(request.url ?? ""));
    return null;
  }
  throw new Error(`Unknown page message ${String(request.type)}`);
}

/** Pushes the current state whenever the thread on screen or the timeline file changes. */
export async function watch() {
  const push = async (force = false) => {
    if (await refresh(force)) await post(PANEL, current()).catch(() => {});
  };
  const contextLoop = (async () => {
    for (;;) {
      await onContextChanged();
      await push();
    }
  })();
  const fileLoop = (async () => {
    for (;;) {
      await changed();
      await push(true);
    }
  })();
  await Promise.all([contextLoop, fileLoop]);
}

function threadOnScreen() {
  const now = context();
  const props = /** @type {{ threadId?: unknown } | undefined} */ (now.props);
  return typeof props?.threadId === "string" ? props.threadId : now.threadId ?? null;
}

// @ts-check
// Applies the safe ACP mode "auto" to worker threads when a project's Kanban board is in auto mode.
// Never runs for supervisors or non-auto boards, never requests a sandbox bypass, and never throws.
import * as mode from "./mode.js";
import * as store from "./store.js";
import * as threads from "kagan/threads";
import { log as hostLog } from "kagan/host";

export const SAFE_MODE_OPTION = "mode";
export const SAFE_MODE_VALUE = "auto";

// A profile can never smuggle a sandbox bypass through the automatic path.
const UNSAFE_MODE_PATTERN = /approve[-_]?all|bypass|yolo|danger/i;

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {any} projectMode @param {any} threadId */
export function shouldApplyAutoMode(projectMode, threadId) {
  if (!projectMode || projectMode.mode !== "auto") return false;
  if (threadId === null || threadId === undefined || String(threadId) === "") return false;
  const supervisorId = projectMode.supervisorThreadId == null || projectMode.supervisorThreadId === ""
    ? null
    : String(projectMode.supervisorThreadId);
  if (supervisorId !== null && String(threadId) === supervisorId) return false;
  return true;
}

/**
 * Returns the spawn options to pass to threads.spawn for a project in auto mode.
 * Adds mode=auto only when no explicit mode is configured, and replaces any bypass mode with auto.
 * @param {any} projectMode
 * @param {any} options
 */
export function spawnOptions(projectMode, options) {
  const base = plainObject(options) ? { ...options } : null;
  if (!projectMode || projectMode.mode !== "auto") return base;
  const merged = base ?? {};
  const declared = merged.mode;
  const hasMode = declared !== undefined && declared !== null && String(declared).trim() !== "";
  if (!hasMode) {
    merged.mode = SAFE_MODE_VALUE;
  } else if (UNSAFE_MODE_PATTERN.test(String(declared))) {
    merged.mode = SAFE_MODE_VALUE;
  }
  return merged;
}

async function defaultProjectOfThread(threadId) {
  const ticket = await store.ticketOfThread(threadId).catch(() => null);
  if (ticket?.projectId) return String(ticket.projectId);
  const thread = await threads.get(threadId).catch(() => null);
  return thread?.projectId ? String(thread.projectId) : null;
}

/**
 * @param {{ getMode?: (projectId: string) => Promise<any>, projectOfThread?: (threadId: string) => Promise<string | null>, setOption?: ((threadId: string, key: string, value: string) => Promise<any>) | null, log?: (level: string, message: string) => void }} [deps]
 */
export function createAutoMode(deps = {}) {
  const getMode = typeof deps.getMode === "function" ? deps.getMode : (projectId) => mode.getMode(projectId);
  const projectOfThread = typeof deps.projectOfThread === "function" ? deps.projectOfThread : defaultProjectOfThread;
  const injectedSetOption = Object.prototype.hasOwnProperty.call(deps, "setOption");
  const customSetOption = injectedSetOption && typeof deps.setOption === "function" ? deps.setOption : null;
  const log = typeof deps.log === "function" ? deps.log : (level, message) => hostLog(level, message);
  const attempted = new Set();

  function resolveSetOption() {
    if (injectedSetOption) return customSetOption;
    return typeof threads.setOption === "function"
      ? (threadId, key, value) => threads.setOption(threadId, key, value)
      : null;
  }

  /** @param {any} threadId @param {{ projectId?: string }} [options] */
  async function applyForThread(threadId, options = {}) {
    const id = threadId === null || threadId === undefined ? "" : String(threadId);
    if (!id) return { applied: false, skipped: true, reason: "no-thread" };
    if (attempted.has(id)) return { applied: false, skipped: true, deduplicated: true, reason: "already-attempted", threadId: id };
    let projectId = options.projectId === null || options.projectId === undefined || options.projectId === ""
      ? null
      : String(options.projectId);
    if (!projectId) {
      try {
        projectId = await projectOfThread(id);
      } catch (error) {
        log("debug", `Couldn't find the project of thread ${id}: ${error}`);
        return { applied: false, failed: true, reason: "project-read-failed", threadId: id };
      }
    }
    if (!projectId) return { applied: false, skipped: true, reason: "no-project", threadId: id };
    if (attempted.has(id)) return { applied: false, skipped: true, deduplicated: true, reason: "already-attempted", threadId: id };
    let projectMode;
    try {
      projectMode = await getMode(projectId);
    } catch (error) {
      log("debug", `Couldn't read mode for ${projectId}: ${error}`);
      return { applied: false, failed: true, reason: "mode-read-failed", projectId, threadId: id };
    }
    if (!shouldApplyAutoMode(projectMode, id)) {
      const reason = projectMode?.mode !== "auto" ? "not-auto-mode" : "supervisor";
      return { applied: false, skipped: true, reason, projectId, threadId: id };
    }
    const setOption = resolveSetOption();
    if (!setOption) {
      log("debug", `Thread ${id} skipped: this host does not expose threads.setOption`);
      return { applied: false, skipped: true, reason: "set-option-unavailable", projectId, threadId: id };
    }
    // Mark before awaiting so concurrent events for the same thread cannot double-call.
    attempted.add(id);
    try {
      await setOption(id, SAFE_MODE_OPTION, SAFE_MODE_VALUE);
      log("debug", `Applied safe mode=${SAFE_MODE_VALUE} to thread ${id}`);
      return { applied: true, projectId, threadId: id, option: SAFE_MODE_OPTION, value: SAFE_MODE_VALUE };
    } catch (error) {
      log("debug", `Couldn't apply mode=${SAFE_MODE_VALUE} to thread ${id}: ${error}`);
      return { applied: false, failed: true, reason: "set-option-failed", projectId, threadId: id, error: String(error) };
    }
  }

  function reset() {
    attempted.clear();
  }

  function attemptedThreads() {
    return [...attempted];
  }

  return { applyForThread, reset, attemptedThreads };
}

const defaultAutoMode = createAutoMode();

export async function applyForThread(threadId, options = {}) {
  try {
    return await defaultAutoMode.applyForThread(threadId, options);
  } catch (error) {
    hostLog("debug", `Auto mode application failed for ${threadId}: ${error}`);
    return { applied: false, failed: true, reason: "unexpected-error", error: String(error) };
  }
}

export function resetAutoMode() {
  defaultAutoMode.reset();
}

export function attemptedThreads() {
  return defaultAutoMode.attemptedThreads();
}

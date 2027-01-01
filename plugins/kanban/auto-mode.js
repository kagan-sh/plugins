// @ts-check
// Applies the safe ACP mode "auto" to worker threads when a project's Kanban board is in auto mode.
// Never runs for supervisors or non-auto boards, never requests a sandbox bypass, and never throws.
// Spawn options never invent a provider mode: an omitted mode is left to the provider default and a
// profile bypass mode is stripped. Post-spawn applyForThread stays best-effort on thread events.
import * as mode from "./mode.js";
import * as store from "./store.js";
import * as threads from "kagan/threads";
import { log as hostLog } from "kagan/host";

export const SAFE_MODE_OPTION = "mode";
export const SAFE_MODE_VALUE = "auto";
export const MAX_ATTEMPTED = 512;

// A profile can never smuggle a sandbox bypass through the automatic path.
const UNSAFE_MODE_PATTERN = /approve[-_]?all|bypass|yolo|danger/i;

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

/** True when profile options declare a non-empty, safe explicit ACP mode. */
export function hasExplicitSafeMode(options) {
  if (!plainObject(options)) return false;
  if (!nonEmpty(options.mode)) return false;
  return !UNSAFE_MODE_PATTERN.test(String(options.mode));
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
 * Preserves explicit safe modes (for example mode=build on opencode or mode=auto on agy), leaves
 * an omitted mode to the provider default instead of injecting an unsupported value, and strips
 * any bypass mode. Post-spawn applyForThread remains best-effort.
 * @param {any} projectMode
 * @param {any} options
 */
export function spawnOptions(projectMode, options) {
  const base = plainObject(options) ? { ...options } : null;
  if (!projectMode || projectMode.mode !== "auto") return base;
  if (!base) return base;
  const declared = base.mode;
  if (nonEmpty(declared) && UNSAFE_MODE_PATTERN.test(String(declared))) {
    delete base.mode;
  }
  return base;
}

function supervisorMetadata(metadata) {
  if (!plainObject(metadata)) return false;
  if (metadata.kanbanRole === "supervisor") return true;
  if (metadata.kanbanOrchestrator === true || metadata.kanbanOrchestrator === "true") return true;
  if (metadata.role === "supervisor") return true;
  return false;
}

function explicitModeMetadata(metadata) {
  if (!plainObject(metadata)) return false;
  if (metadata.kanbanExplicitMode === true) return true;
  return nonEmpty(metadata.kanbanExplicitMode);
}

async function defaultMetadataOfThread(threadId) {
  if (typeof threads.metadata === "function") {
    try {
      const value = await threads.metadata(threadId);
      if (plainObject(value)) return value;
    } catch {
      // Fall back to the thread record below.
    }
  }
  const thread = await threads.get(threadId).catch(() => null);
  return plainObject(thread?.metadata) ? thread.metadata : null;
}

async function defaultRoleOfThread(threadId) {
  try {
    const role = await store.threadRole(threadId);
    return role == null ? null : String(role);
  } catch {
    return null;
  }
}

async function defaultProjectOfThread(threadId, knownMetadata) {
  const ticket = await store.ticketOfThread(threadId).catch(() => null);
  if (ticket?.projectId) return String(ticket.projectId);
  // A spawned ticket thread carries its ticket id in metadata before attach commits.
  // Loose user threads have neither and are never touched.
  const metadata = knownMetadata === undefined ? await defaultMetadataOfThread(threadId) : knownMetadata;
  if (supervisorMetadata(metadata)) return null;
  const ticketId = metadata?.kanbanTicketId;
  if (!nonEmpty(ticketId)) return null;
  const claimed = await store.ticketRow(String(ticketId)).catch(() => null);
  return claimed?.projectId ? String(claimed.projectId) : null;
}

/**
 * @param {{ getMode?: (projectId: string) => Promise<any>, projectOfThread?: (threadId: string, metadata?: any) => Promise<string | null>, metadataOfThread?: (threadId: string) => Promise<any>, roleOfThread?: (threadId: string) => Promise<string | null>, setOption?: ((threadId: string, key: string, value: string) => Promise<any>) | null, log?: (level: string, message: string) => void }} [deps]
 */
export function createAutoMode(deps = {}) {
  const getMode = typeof deps.getMode === "function" ? deps.getMode : (projectId) => mode.getMode(projectId);
  const projectOfThread = typeof deps.projectOfThread === "function" ? deps.projectOfThread : defaultProjectOfThread;
  const metadataOfThread = typeof deps.metadataOfThread === "function" ? deps.metadataOfThread : defaultMetadataOfThread;
  const roleOfThread = typeof deps.roleOfThread === "function" ? deps.roleOfThread : defaultRoleOfThread;
  const injectedSetOption = Object.prototype.hasOwnProperty.call(deps, "setOption");
  const customSetOption = injectedSetOption && typeof deps.setOption === "function" ? deps.setOption : null;
  const log = typeof deps.log === "function" ? deps.log : (level, message) => hostLog(level, message);
  const attempted = new Set();

  function rememberAttempt(id) {
    if (attempted.has(id)) return;
    attempted.add(id);
    while (attempted.size > MAX_ATTEMPTED) {
      const oldest = attempted.values().next().value;
      if (oldest === undefined) break;
      attempted.delete(oldest);
    }
  }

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

    let metadata = null;
    try {
      metadata = await metadataOfThread(id);
    } catch (error) {
      log("debug", `Couldn't read metadata for thread ${id}: ${error}`);
    }
    if (supervisorMetadata(metadata)) return { applied: false, skipped: true, reason: "supervisor", threadId: id };
    let storedRole = null;
    try {
      storedRole = await roleOfThread(id);
    } catch (error) {
      log("debug", `Couldn't read role for thread ${id}: ${error}`);
    }
    if (storedRole === "supervisor") return { applied: false, skipped: true, reason: "supervisor", threadId: id };
    if (explicitModeMetadata(metadata)) return { applied: false, skipped: true, reason: "explicit-mode", threadId: id };

    let projectId = options.projectId === null || options.projectId === undefined || options.projectId === ""
      ? null
      : String(options.projectId);
    if (!projectId) {
      try {
        projectId = await projectOfThread(id, metadata);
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
    // Re-check after every await: a concurrent thread.started / ticket attach may have claimed the thread.
    if (attempted.has(id)) return { applied: false, skipped: true, deduplicated: true, reason: "already-attempted", projectId, threadId: id };
    // Mark before awaiting setOption so concurrent events for the same thread cannot double-call.
    rememberAttempt(id);
    try {
      await setOption(id, SAFE_MODE_OPTION, SAFE_MODE_VALUE);
      log("debug", `Applied safe mode=${SAFE_MODE_VALUE} to thread ${id}`);
      return { applied: true, projectId, threadId: id, option: SAFE_MODE_OPTION, value: SAFE_MODE_VALUE };
    } catch (error) {
      log("debug", `Couldn't apply mode=${SAFE_MODE_VALUE} to thread ${id}: ${error}`);
      return { applied: false, failed: true, reason: "set-option-failed", projectId, threadId: id, error: String(error) };
    }
  }

  function forgetThread(threadId) {
    const id = threadId === null || threadId === undefined ? "" : String(threadId);
    if (!id) return false;
    return attempted.delete(id);
  }

  function reset() {
    attempted.clear();
  }

  function attemptedThreads() {
    return [...attempted];
  }

  return { applyForThread, forgetThread, reset, attemptedThreads };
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

export function forgetThread(threadId) {
  return defaultAutoMode.forgetThread(threadId);
}

export function resetAutoMode() {
  defaultAutoMode.reset();
}

export function attemptedThreads() {
  return defaultAutoMode.attemptedThreads();
}

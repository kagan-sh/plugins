// @ts-check
// Project supervisor mode, monotonic mode epoch and the ModeGate for autonomous actions.
import { query, run } from "kagan/database";
import * as store from "./store.js";

export const MODES = ["manual", "supervised", "auto"];
export const DEFAULT_MODE = "manual";
export const MODE_ACTIONS = {
  manual: ["read", "collect", "notify"],
  supervised: ["read", "collect", "notify", "rollover", "verify", "reparent", "wrap-up", "archive", "flag"],
  auto: ["read", "collect", "notify", "rollover", "verify", "reparent", "wrap-up", "archive", "flag", "dispatch", "create", "move"],
};

export function modeRecord(row, projectId = "") {
  if (!row) return { projectId, mode: DEFAULT_MODE, modeEpoch: 0, supervisorThreadId: null, updatedAt: 0 };
  return {
    projectId: String(row.project_id ?? projectId),
    mode: MODES.includes(String(row.mode)) ? String(row.mode) : DEFAULT_MODE,
    modeEpoch: Number(row.mode_epoch ?? 0),
    supervisorThreadId: row.supervisor_thread_id == null || row.supervisor_thread_id === "" ? null : String(row.supervisor_thread_id),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export async function getMode(projectId) {
  await store.ready();
  const rows = await query("SELECT * FROM project_mode WHERE project_id = ?", [projectId]);
  return modeRecord(rows[0], projectId);
}

async function writeModeTransition(projectId, change) {
  const current = await getMode(projectId);
  const mode = change.mode === undefined ? current.mode : String(change.mode);
  if (!MODES.includes(mode)) throw new Error("Mode must be manual, supervised, or auto");
  let supervisorThreadId = current.supervisorThreadId;
  if (change.supervisorThreadId !== undefined) {
    const raw = change.supervisorThreadId;
    supervisorThreadId = raw === null || raw === "" || raw === "none" ? null : String(raw);
    if (supervisorThreadId !== null && !/^[A-Za-z0-9_.:-]+$/.test(supervisorThreadId)) throw new Error("Supervisor must be a thread id, or none");
  }
  const expected = change.expectedEpoch;
  if (expected !== undefined && expected !== null && Number(expected) !== current.modeEpoch) {
    throw new Error(`Mode changed since this action was queued (epoch ${expected} -> ${current.modeEpoch})`);
  }
  return { current, mode, supervisorThreadId };
}

async function commitModeTransition(projectId, current, mode, supervisorThreadId, change) {
  const epoch = current.modeEpoch + 1;
  const now = Date.now();
  await run(
    `INSERT INTO project_mode (project_id, mode, mode_epoch, supervisor_thread_id, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET mode = excluded.mode, mode_epoch = excluded.mode_epoch, supervisor_thread_id = excluded.supervisor_thread_id, updated_at = excluded.updated_at`,
    [projectId, mode, epoch, supervisorThreadId, now],
  );
  await run(
    "INSERT INTO mode_transition (project_id, mode, mode_epoch, supervisor_thread_id, reason, actor_thread_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [projectId, mode, epoch, supervisorThreadId, change.reason ? String(change.reason).slice(0, 1000) : null, change.actorThreadId ? String(change.actorThreadId) : null, now],
  );
  await run(
    "DELETE FROM mode_transition WHERE project_id = ? AND id NOT IN (SELECT id FROM mode_transition WHERE project_id = ? ORDER BY id DESC LIMIT 50)",
    [projectId, projectId],
  );
  store.touch();
  return { ...current, projectId, mode, modeEpoch: epoch, supervisorThreadId, updatedAt: now };
}

/** Every mode transition increments mode_epoch and keeps only the last 50 transitions. */
export function setMode(projectId, change = {}) {
  return store.serial(async () => {
    await store.ready();
    const { current, mode, supervisorThreadId } = await writeModeTransition(projectId, change);
    return commitModeTransition(projectId, current, mode, supervisorThreadId, change);
  });
}

/**
 * Swaps the project supervisor for an autonomous rollover under the captured mode epoch.
 * Idempotent once the successor already holds the slot; refuses if the epoch moved on.
 */
export function replaceSupervisor(projectId, previousThreadId, nextThreadId, options = {}) {
  return store.serial(async () => {
    await store.ready();
    const current = await getMode(projectId);
    if (nextThreadId !== null && nextThreadId !== "" && !/^[A-Za-z0-9_.:-]+$/.test(String(nextThreadId))) {
      throw new Error("Supervisor must be a thread id, or none");
    }
    if (String(current.supervisorThreadId ?? "") === String(nextThreadId)) return { ...current, already: true };
    if (previousThreadId !== undefined && previousThreadId !== null && String(current.supervisorThreadId ?? "") !== String(previousThreadId)) {
      if (String(current.supervisorThreadId ?? "") !== String(nextThreadId)) {
        throw new Error(`Supervisor changed for project ${projectId}: expected ${previousThreadId}, found ${current.supervisorThreadId ?? "none"}`);
      }
      return { ...current, already: true };
    }
    const change = {
      supervisorThreadId: nextThreadId === null || nextThreadId === "" ? null : String(nextThreadId),
      reason: options.reason,
      actorThreadId: options.actorThreadId,
      expectedEpoch: options.expectedEpoch,
    };
    const written = await writeModeTransition(projectId, change);
    return commitModeTransition(projectId, written.current, written.mode, written.supervisorThreadId, change);
  });
}

export async function modeTransitions(projectId, limit = 50) {
  await store.ready();
  const rows = await query("SELECT * FROM mode_transition WHERE project_id = ? ORDER BY id DESC LIMIT ?", [projectId, Math.max(1, Math.min(50, Number(limit) || 50))]);
  return rows.map(row => ({
    id: Number(row.id), projectId: String(row.project_id), mode: String(row.mode), modeEpoch: Number(row.mode_epoch),
    supervisorThreadId: row.supervisor_thread_id == null ? null : String(row.supervisor_thread_id),
    reason: row.reason == null ? null : String(row.reason), actorThreadId: row.actor_thread_id == null ? null : String(row.actor_thread_id), at: Number(row.at),
  }));
}

/** Projects whose configured supervisor is this thread. */
export async function projectsWithSupervisor(threadId) {
  if (!threadId) return [];
  await store.ready();
  const rows = await query("SELECT project_id FROM project_mode WHERE supervisor_thread_id = ?", [String(threadId)]);
  return rows.map(row => String(row.project_id));
}

export async function isSupervisor(projectId, threadId) {
  if (!threadId) return false;
  const current = await getMode(projectId);
  return current.supervisorThreadId === String(threadId);
}

export function modeGate(mode) {
  const allowed = new Set(MODE_ACTIONS[mode] ?? MODE_ACTIONS.manual);
  return {
    mode,
    allows: (action) => allowed.has(String(action)),
    check(action) {
      return allowed.has(String(action))
        ? { allowed: true, reason: null }
        : { allowed: false, reason: `${String(mode)} mode does not allow autonomous action ${action}` };
    },
  };
}

export function modeAllows(mode, action) {
  return modeGate(mode).allows(action);
}

export async function captureEpoch(projectId) {
  return (await getMode(projectId)).modeEpoch;
}

export async function epochMatches(projectId, captured) {
  return (await getMode(projectId)).modeEpoch === Number(captured);
}

export async function assertModeEpoch(projectId, captured) {
  const current = await getMode(projectId);
  if (current.modeEpoch !== Number(captured)) throw new Error(`Mode changed since this action was queued (epoch ${captured} -> ${current.modeEpoch})`);
  return current;
}

/** Runs an autonomous callback only when the captured epoch is still current. */
export async function runQueuedAction(projectId, capturedEpoch, fn) {
  const current = await getMode(projectId);
  if (current.modeEpoch !== Number(capturedEpoch)) {
    return { executed: false, refused: true, reason: `Mode changed since this action was queued (epoch ${capturedEpoch} -> ${current.modeEpoch})` };
  }
  return { executed: true, refused: false, value: await fn(current) };
}

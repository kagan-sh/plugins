// @ts-check
// Ticket environment recovery: keep ticket.environment_id on a live environment and fall back
// to an attached thread's ready environment when the stored one is missing or destroyed.
import { query, run } from "kagan/database";
import * as threads from "kagan/threads";
import { log } from "kagan/host";

const DEAD_STATUSES = new Set(["destroyed", "error"]);

/** @param {any} env */
export function environmentUsable(env) {
  return Boolean(env && !DEAD_STATUSES.has(String(env.status ?? "")));
}

/** @param {any} env */
export function environmentReady(env) {
  return Boolean(env && String(env.status ?? "") === "ready");
}

/** @param {string | null | undefined} role */
export function writerRole(role) {
  return role == null || role === "writer" || role === "implementer";
}

/** @param {string | null | undefined} environmentId */
export async function readEnvironment(environmentId) {
  if (!environmentId) return null;
  try {
    return await threads.environment(String(environmentId));
  } catch {
    return null;
  }
}

/** @param {string} ticketId */
export async function readTicketEnvironmentId(ticketId) {
  const rows = await query("SELECT environment_id FROM ticket WHERE id = ?", [String(ticketId)]).catch(() => []);
  const value = rows[0]?.environment_id;
  return value == null || String(value) === "" ? null : String(value);
}

/** @param {string} ticketId */
async function ticketThreadLinks(ticketId) {
  const rows = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ? ORDER BY rowid", [String(ticketId)]).catch(() => []);
  return rows.map((row) => ({ threadId: String(row.thread_id), role: row.role == null ? "writer" : String(row.role) }));
}

/**
 * Best ready environment held by an attached thread: active writers win over archived writers
 * and non-writers.
 * @param {string} ticketId
 */
export async function bestAttachedEnvironment(ticketId) {
  const links = await ticketThreadLinks(ticketId);
  /** @type {Array<{ environmentId: string, threadId: string, role: string, env: any, thread: any, rank: number, order: number }>} */
  const candidates = [];
  for (const link of links) {
    let thread;
    try {
      thread = await threads.get(link.threadId);
    } catch (error) {
      if (!/no thread|not found|missing/i.test(String(error))) log("warn", `Couldn't read thread ${link.threadId}: ${error}`);
      continue;
    }
    if (!thread?.environmentId) continue;
    const environmentId = String(thread.environmentId);
    const env = await readEnvironment(environmentId);
    if (!environmentReady(env)) continue;
    const writer = writerRole(link.role);
    const active = thread.archivedAt == null && thread.status !== "error";
    const rank = active ? (writer ? 0 : 1) : (writer ? 2 : 3);
    candidates.push({ environmentId, threadId: link.threadId, role: link.role, env, thread, rank, order: candidates.length });
  }
  candidates.sort((left, right) => left.rank - right.rank || left.order - right.order);
  return candidates[0] ?? null;
}

/**
 * Persist a replacement environment only when the ticket has no usable environment.
 * A live environment (including a live writer's) is never clobbered.
 * @param {string} ticketId
 * @param {string | null | undefined} environmentId
 */
export async function repairTicketEnvironment(ticketId, environmentId) {
  const targetId = environmentId == null || String(environmentId) === "" ? null : String(environmentId);
  if (!targetId) return false;
  const targetEnv = await readEnvironment(targetId);
  if (!environmentUsable(targetEnv)) return false;
  const currentId = await readTicketEnvironmentId(ticketId);
  if (currentId === targetId) return false;
  if (currentId) {
    const currentEnv = await readEnvironment(currentId);
    if (environmentUsable(currentEnv)) return false;
  }
  const { changes } = await run(
    "UPDATE ticket SET environment_id = ? WHERE id = ? AND environment_id IS ?",
    [targetId, String(ticketId), currentId],
  );
  return changes > 0;
}

/**
 * Repair a missing/dead ticket environment from an optional preferred environment (for example
 * the thread just attached or settled), preferring an active writer when the preferred thread
 * is a non-writer.
 * @param {string} ticketId
 * @param {string | null} [preferredEnvironmentId]
 * @param {string | null} [preferredRole]
 */
export async function repairTicketEnvironmentFromAttached(ticketId, preferredEnvironmentId = null, preferredRole = null) {
  const currentId = await readTicketEnvironmentId(ticketId);
  if (currentId) {
    const currentEnv = await readEnvironment(currentId);
    if (environmentUsable(currentEnv)) return { repaired: false, environmentId: currentId };
  }
  if (preferredEnvironmentId) {
    const preferredId = String(preferredEnvironmentId);
    const preferredEnv = await readEnvironment(preferredId);
    if (environmentUsable(preferredEnv)) {
      if (!writerRole(preferredRole)) {
        const best = await bestAttachedEnvironment(ticketId);
        if (best && writerRole(best.role) && best.environmentId !== preferredId) {
          const repaired = await repairTicketEnvironment(ticketId, best.environmentId);
          return { repaired, environmentId: best.environmentId };
        }
      }
      const repaired = await repairTicketEnvironment(ticketId, preferredId);
      return { repaired, environmentId: preferredId };
    }
  }
  const best = await bestAttachedEnvironment(ticketId);
  if (!best) return { repaired: false, environmentId: currentId };
  const repaired = await repairTicketEnvironment(ticketId, best.environmentId);
  return { repaired, environmentId: best.environmentId };
}

/**
 * Resolve the ticket's environment, falling back to an attached thread's ready environment when
 * the stored id is null, missing or points to a destroyed/error environment.
 * @param {{ id?: string, environmentId?: string | null }} ticket
 * @param {{ repair?: boolean }} [options]
 */
export async function resolveTicketEnvironment(ticket, options = {}) {
  const ticketId = String(ticket?.id ?? "");
  const currentId = ticket?.environmentId == null || String(ticket.environmentId) === "" ? null : String(ticket.environmentId);
  const currentEnv = await readEnvironment(currentId);
  if (currentId && environmentUsable(currentEnv)) {
    return { environmentId: currentId, env: currentEnv, repaired: false, previousId: currentId, attached: null };
  }
  const attached = await bestAttachedEnvironment(ticketId);
  if (attached) {
    const repaired = options.repair === false ? false : await repairTicketEnvironment(ticketId, attached.environmentId);
    return { environmentId: attached.environmentId, env: attached.env, repaired, previousId: currentId, attached };
  }
  return { environmentId: null, env: null, repaired: false, previousId: currentId, attached: null };
}

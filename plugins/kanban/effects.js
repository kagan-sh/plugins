// @ts-check
// Crash-idempotent effect ledger keyed by ticketId:windowId:step.
import { query, run } from "kagan/database";
import * as store from "./store.js";

export const EFFECT_STATUSES = ["pending", "running", "done", "failed"];

export function effectId(ticketId, windowId, step) {
  return `${ticketId}:${windowId}:${step}`;
}

function parse(resultJson) {
  if (resultJson == null || resultJson === "") return null;
  try { return JSON.parse(String(resultJson)); } catch { return null; }
}

export function effectRecord(row) {
  if (!row) return null;
  return {
    effectId: String(row.effect_id), ticketId: row.ticket_id == null ? null : String(row.ticket_id),
    projectId: String(row.project_id), kind: String(row.kind),
    modeEpoch: row.mode_epoch == null ? null : Number(row.mode_epoch),
    status: String(row.status), attempts: Number(row.attempts ?? 0),
    lastAttemptAt: row.last_attempt_at == null ? null : Number(row.last_attempt_at),
    result: parse(row.result_json), error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

export async function readEffect(id) {
  await store.ready();
  const rows = await query("SELECT * FROM effect_ledger WHERE effect_id = ?", [id]);
  return effectRecord(rows[0]);
}

export async function listEffects(ticketId, kind = null) {
  await store.ready();
  const rows = kind
    ? await query("SELECT * FROM effect_ledger WHERE ticket_id = ? AND kind = ? ORDER BY created_at, effect_id", [ticketId, kind])
    : await query("SELECT * FROM effect_ledger WHERE ticket_id = ? ORDER BY created_at, effect_id", [ticketId]);
  return rows.map(effectRecord);
}

/** Claim an effect for execution. Returns skip when the same step already completed. */
export async function beginEffect(input) {
  {
    await store.ready();
    const id = input.effectId ?? effectId(input.ticketId, input.windowId, input.step);
    const now = Date.now();
    const rows = await query("SELECT * FROM effect_ledger WHERE effect_id = ?", [id]);
    if (rows.length && String(rows[0].status) === "done") {
      return { skip: true, effectId: id, record: effectRecord(rows[0]) };
    }
    if (!rows.length) {
      await run(
        "INSERT INTO effect_ledger (effect_id, ticket_id, project_id, kind, mode_epoch, status, attempts, last_attempt_at, result_json, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, ?, NULL, NULL, ?, ?)",
        [id, input.ticketId ?? null, input.projectId, input.kind, input.modeEpoch ?? null, now, now, now],
      );
    } else {
      await run(
        "UPDATE effect_ledger SET status = 'running', attempts = attempts + 1, last_attempt_at = ?, error = NULL, updated_at = ? WHERE effect_id = ?",
        [now, now, id],
      );
    }
    store.touch();
    return { skip: false, effectId: id, record: await readEffect(id) };
  }
}

export async function completeEffect(id, result = null) {
  {
    await store.ready();
    await run("UPDATE effect_ledger SET status = 'done', result_json = ?, error = NULL, updated_at = ? WHERE effect_id = ?", [result == null ? null : JSON.stringify(result), Date.now(), id]);
    store.touch();
    return readEffect(id);
  }
}

export async function failEffect(id, error) {
  {
    await store.ready();
    await run("UPDATE effect_ledger SET status = 'failed', error = ?, updated_at = ? WHERE effect_id = ?", [error instanceof Error ? error.message : String(error), Date.now(), id]);
    store.touch();
    return readEffect(id);
  }
}

/** Run fn once for a deterministic key; a completed step is skipped on replay. */
export async function runEffect(input, fn) {
  const claim = await beginEffect(input);
  if (claim.skip) return { skipped: true, value: claim.record?.result ?? null, effectId: claim.effectId };
  try {
    const value = await fn();
    await completeEffect(claim.effectId, value === undefined ? null : value);
    return { skipped: false, value, effectId: claim.effectId };
  } catch (error) {
    await failEffect(claim.effectId, error);
    throw error;
  }
}

export async function deleteEffects(ticketId, kinds = null) {
  {
    await store.ready();
    if (kinds?.length) {
      for (const kind of kinds) await run("DELETE FROM effect_ledger WHERE ticket_id = ? AND kind = ?", [ticketId, kind]);
    } else {
      await run("DELETE FROM effect_ledger WHERE ticket_id = ?", [ticketId]);
    }
    store.touch();
  }
}

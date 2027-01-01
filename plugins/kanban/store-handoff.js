// @ts-check
// The handoff job's rows, kept apart from the ticket store they point at.
import { query, run, transaction } from "kagan/database";
import { addCommentInner, handoffRecord, normalizeHandoffStatus, ready, touch, HANDOFF_STATUSES } from "./store.js";
import { effectId } from "./effects.js";

function storedStatus(status) {
  const normalized = normalizeHandoffStatus(status);
  if (!HANDOFF_STATUSES.includes(normalized)) throw new Error(`Unknown handoff status ${status}`);
  return normalized;
}

export async function readHandoff(id) {
  await ready();
  const rows = await query("SELECT * FROM handoff WHERE ticket_id = ?", [id]);
  if (!rows.length) return null;
  const sourceRows = await query("SELECT thread_id, comment_id FROM handoff_source WHERE ticket_id = ?", [id]);
  const sources = sourceRows.map(row => String(row.thread_id));
  const done = sourceRows.filter(row => row.comment_id != null).length;
  return { ...handoffRecord(rows[0]), ticketId: String(rows[0].ticket_id), sources, done, total: sources.length };
}

/** @param {any} id @param {{persona?: string | null, prompt?: string, consolidate?: boolean, sourceThreadIds?: string[], nextThreadId?: string | null, baselines?: Record<string, number>, windowId?: string | null, sourceSeq?: number, modeEpoch?: number, role?: string | null}} options @param {string} status @param {string | null} error */
async function upsertHandoff(id, options, status, error) {
  await ready();
  const statusValue = storedStatus(status);
  await run(
    `INSERT INTO handoff (ticket_id, persona, prompt, consolidate, status, error, next_thread_id, window_id, source_seq, mode_epoch, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ticket_id) DO UPDATE SET persona = excluded.persona, prompt = excluded.prompt, consolidate = excluded.consolidate, status = excluded.status, error = excluded.error,
       next_thread_id = COALESCE(excluded.next_thread_id, handoff.next_thread_id),
       window_id = COALESCE(excluded.window_id, handoff.window_id),
       source_seq = COALESCE(excluded.source_seq, handoff.source_seq),
       mode_epoch = COALESCE(excluded.mode_epoch, handoff.mode_epoch),
       role = COALESCE(excluded.role, handoff.role)`,
    [id, options.persona ?? null, options.prompt ?? "", options.consolidate ? 1 : 0, statusValue, error, options.nextThreadId ?? null,
      options.windowId ?? null, options.sourceSeq ?? null, options.modeEpoch ?? null, options.role ?? null],
  );
  const sources = [...new Set(options.sourceThreadIds ?? [])];
  if (sources.length) {
    const now = Date.now();
    const existing = await query("SELECT thread_id FROM handoff_source WHERE ticket_id = ?", [id]);
    const known = new Set(existing.map(row => String(row.thread_id)));
    await transaction(sources.filter(threadId => !known.has(threadId)).map(threadId => ({
      sql: "INSERT INTO handoff_source (ticket_id, thread_id, baseline, queued_id, asked_at, comment_id, window_id) VALUES (?, ?, ?, NULL, ?, NULL, ?)",
      params: [id, threadId, options.baselines?.[threadId] ?? null, now, options.windowId ?? null],
    })));
    // A retry re-asks the sources still pending, so their baseline moves with the new ask.
    for (const threadId of sources) {
      if (options.baselines?.[threadId] === undefined) {
        if (options.windowId !== undefined && options.windowId !== null) {
          await run("UPDATE handoff_source SET window_id = ? WHERE ticket_id = ? AND thread_id = ? AND comment_id IS NULL", [options.windowId, id, threadId]);
        }
        continue;
      }
      if (options.windowId !== undefined && options.windowId !== null) {
        await run("UPDATE handoff_source SET baseline = ?, asked_at = ?, window_id = ? WHERE ticket_id = ? AND thread_id = ? AND comment_id IS NULL", [options.baselines[threadId], now, options.windowId, id, threadId]);
      } else {
        await run("UPDATE handoff_source SET baseline = ?, asked_at = ? WHERE ticket_id = ? AND thread_id = ? AND comment_id IS NULL", [options.baselines[threadId], now, id, threadId]);
      }
    }
  }
  touch();
}

/** Saves the job. Sources keep their baselines and saved comments when the job is only updated. */
export function saveHandoffJob(id, options, status, error) {
  return upsertHandoff(id, options, status, error);
}

/** Sources still waiting for their handoff comment. */
export async function pendingHandoffSources(id) {
  await ready();
  return (await query("SELECT s.thread_id, s.baseline FROM handoff_source s JOIN handoff h ON h.ticket_id = s.ticket_id WHERE s.ticket_id = ? AND s.comment_id IS NULL AND (s.window_id IS NULL OR h.window_id IS NULL OR s.window_id = h.window_id) ORDER BY s.thread_id", [id]))
    .map(row => ({ threadId: String(row.thread_id), baseline: row.baseline == null ? 0 : Number(row.baseline) }));
}

/** Jobs waiting on this source thread's reply. */
export async function handoffsWaitingOn(threadId) {
  await ready();
  const rows = await query("SELECT h.ticket_id FROM handoff h JOIN handoff_source s ON s.ticket_id = h.ticket_id WHERE s.thread_id = ? AND s.comment_id IS NULL AND h.status IN ('handing-off','requested','collecting') AND (s.window_id IS NULL OR h.window_id IS NULL OR s.window_id = h.window_id)", [threadId]);
  const jobs = [];
  for (const row of rows) {
    const job = await readHandoff(String(row.ticket_id));
    if (job) jobs.push(job);
  }
  return jobs;
}

export async function handoffComments(id) {
  await ready();
  const rows = await query("SELECT s.thread_id, c.body FROM handoff_source s JOIN comment c ON c.id = s.comment_id WHERE s.ticket_id = ? AND s.comment_id IS NOT NULL ORDER BY c.created_at", [id]);
  return rows.map(row => ({ thread_id: String(row.thread_id), body: String(row.body) }));
}

export async function ticketThreads(id) {
  await ready();
  return (await query("SELECT thread_id, persona, role FROM ticket_thread WHERE ticket_id = ?", [id]))
    .map(row => ({ threadId: String(row.thread_id), persona: row.persona == null ? null : String(row.persona), role: row.role == null ? "writer" : String(row.role) }));
}

/** Saves one source's handoff, and marks that source answered so a retry never asks it again. Call inside a serial section. */
export async function addHandoffComment(id, threadId, persona, body) {
  const commentId = await addCommentInner(id, { body, threadId, persona });
  await run("UPDATE handoff_source SET comment_id = ? WHERE ticket_id = ? AND thread_id = ?", [commentId, id, threadId]);
  return commentId;
}

export function markHandoffAwaitingArchive(id, options) {
  return upsertHandoff(id, options, "awaiting-archive", null);
}

export function markHandoffFailed(id, error) {
  return run("UPDATE handoff SET status = 'failed', error = ? WHERE ticket_id = ?", [error, id]).then(touch);
}

/** An ask that could not be sent fails every job still waiting on that source. */
export async function writeHandoffFailureFor(threadId, error) {
  for (const job of await handoffsWaitingOn(threadId)) await markHandoffFailed(job.ticketId, String(error));
}

export async function staleHandoffs(ms) {
  await ready();
  return query("SELECT ticket_id, error FROM handoff WHERE status IN ('handing-off','requested','collecting') AND EXISTS (SELECT 1 FROM handoff_source s WHERE s.ticket_id = handoff.ticket_id AND s.comment_id IS NULL AND s.asked_at < ?)", [Date.now() - ms]);
}

export async function deleteHandoff(id) {
  await ready();
  await run("DELETE FROM handoff WHERE ticket_id = ?", [id]);
  await run("DELETE FROM kv WHERE key = ?", [`handoff-settle:${id}`]);
  touch();
}

async function settleWindow(id, windowId) {
  if (windowId) return String(windowId);
  const rows = await query("SELECT window_id FROM handoff WHERE ticket_id = ?", [id]);
  if (rows[0]?.window_id) return String(rows[0].window_id);
  const ticket = await query("SELECT rollover_json FROM ticket WHERE id = ?", [id]);
  try {
    const rollover = ticket[0]?.rollover_json ? JSON.parse(String(ticket[0].rollover_json)) : null;
    if (rollover?.windowId) return String(rollover.windowId);
  } catch { /* fall through */ }
  return "w0";
}

/** @param {string} id @param {string | null} [windowId] @returns {Promise<Record<string, boolean>>} */
export async function readSettleProgress(id, windowId = null) {
  await ready();
  const window = await settleWindow(id, windowId);
  const rows = await query("SELECT effect_id, result_json FROM effect_ledger WHERE ticket_id = ? AND kind = 'settle' AND status = 'done'", [id]);
  const prefix = `${id}:${window}:`;
  /** @type {Record<string, boolean>} */
  const progress = {};
  for (const row of rows) {
    const key = String(row.effect_id);
    if (!key.startsWith(prefix)) continue;
    let step = key.slice(prefix.length);
    try {
      const result = row.result_json ? JSON.parse(String(row.result_json)) : null;
      if (result?.step) step = String(result.step);
    } catch { /* use suffix */ }
    progress[step] = true;
  }
  return progress;
}

export async function writeSettleProgress(id, progress, windowId = null) {
  await ready();
  const window = await settleWindow(id, windowId);
  const rows = await query("SELECT project_id FROM ticket WHERE id = ?", [id]);
  const projectId = rows[0]?.project_id ? String(rows[0].project_id) : "";
  const now = Date.now();
  for (const [step, value] of Object.entries(progress ?? {})) {
    if (!value) continue;
    const key = effectId(id, window, step);
    await run(
      `INSERT INTO effect_ledger (effect_id, ticket_id, project_id, kind, mode_epoch, status, attempts, last_attempt_at, result_json, error, created_at, updated_at)
       VALUES (?, ?, ?, 'settle', NULL, 'done', 1, ?, ?, NULL, ?, ?)
       ON CONFLICT(effect_id) DO UPDATE SET status = 'done', result_json = excluded.result_json, error = NULL, updated_at = excluded.updated_at`,
      [key, id, projectId, now, JSON.stringify({ step, value: true }), now, now],
    );
  }
  touch();
}

// @ts-check
// Thread telemetry, a shared per-ticket token budget and 3-tier context rollover config.
import { query, run } from "kagan/database";
import { log, settings } from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import { normalizeEventType } from "./events.js";

export const COMPACTION_DROP_TOKENS = 20_000;
export const ROLLOVER_DEFAULTS = {
  handoffWarnRatio: 0.35,
  handoffTurnEndRatio: 0.50,
  handoffHardRatio: 0.70,
  handoffReserveTokens: 24000,
  handoffScope: "total",
};
export const ROLLOVER_ROLES = ["supervisor", "backlog", "implementer", "reviewer"];

function numberOr(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/** Settings defaults, per-project rules, then a per-role override. */
export function resolveRolloverConfig(projectRules = {}, role = null) {
  const host = settings();
  const config = { ...ROLLOVER_DEFAULTS };
  for (const key of ["handoffWarnRatio", "handoffTurnEndRatio", "handoffHardRatio"]) {
    config[key] = numberOr(host[key], config[key]);
  }
  config.handoffReserveTokens = numberOr(host.handoffReserveTokens, config.handoffReserveTokens);
  if (host.handoffScope === "total" || host.handoffScope === "after-prefix") config.handoffScope = host.handoffScope;
  for (const key of Object.keys(ROLLOVER_DEFAULTS)) {
    const value = projectRules?.[key];
    if (value === undefined || value === null) continue;
    if (key === "handoffScope") {
      if (value === "total" || value === "after-prefix") config.handoffScope = value;
    } else config[key] = numberOr(value, config[key]);
  }
  let hostRoleOverrides = host.handoffRoleOverrides;
  if (typeof hostRoleOverrides === "string" && hostRoleOverrides.trim()) {
    try { hostRoleOverrides = JSON.parse(hostRoleOverrides); } catch { hostRoleOverrides = null; }
  }
  for (const source of [hostRoleOverrides, projectRules?.handoffRoleOverrides]) {
    const roleConfig = role && source && typeof source === "object" ? source[role] : null;
    if (!roleConfig || typeof roleConfig !== "object") continue;
    for (const key of Object.keys(ROLLOVER_DEFAULTS)) {
      const value = roleConfig[key];
      if (value === undefined || value === null) continue;
      if (key === "handoffScope") {
        if (value === "total" || value === "after-prefix") config.handoffScope = value;
      } else config[key] = numberOr(value, config[key]);
    }
  }
  return config;
}

/** Ratio used for thresholds; after-prefix measures against the usable window after the reserve. @param {unknown} used @param {unknown} size @param {{handoffScope?: string, handoffReserveTokens?: number}} [config] */
export function contextRatio(used, size, config = ROLLOVER_DEFAULTS) {
  const tokens = Math.max(0, Number(used) || 0);
  const total = Math.max(0, Number(size) || 0);
  if (!total) return 0;
  if (config.handoffScope === "after-prefix") {
    const usable = Math.max(1, total - Math.max(0, Number(config.handoffReserveTokens) || 0));
    return tokens / usable;
  }
  return tokens / total;
}

export function contextPercent(used, size) {
  const tokens = Math.max(0, Number(used) || 0);
  const total = Math.max(0, Number(size) || 0);
  if (!total) return null;
  return Math.round((tokens / total) * 1000) / 10;
}

export function telemetryRecord(row) {
  if (!row) return null;
  return {
    threadId: String(row.thread_id), ticketId: row.ticket_id == null ? null : String(row.ticket_id),
    projectId: String(row.project_id), role: row.role == null ? null : String(row.role),
    usedTokens: Number(row.used_tokens ?? 0), contextSize: Number(row.context_size ?? 0),
    contextPct: row.context_pct == null ? null : Number(row.context_pct),
    lastUsageAt: row.last_usage_at == null ? null : Number(row.last_usage_at),
    lastEvent: row.last_event == null ? null : String(row.last_event),
    lastSeq: row.last_seq == null ? null : Number(row.last_seq),
    lastAssistantText: row.last_assistant_text == null ? null : String(row.last_assistant_text),
    lastAssistantSeq: row.last_assistant_seq == null ? null : Number(row.last_assistant_seq),
    lastOutcome: row.last_outcome == null ? null : String(row.last_outcome),
    lastError: row.last_error == null ? null : String(row.last_error),
    busy: Boolean(row.busy), idleSince: row.idle_since == null ? null : Number(row.idle_since),
    waitingSince: row.waiting_since == null ? null : Number(row.waiting_since),
    lastTurnStartedAt: row.last_turn_started_at == null ? null : Number(row.last_turn_started_at),
    lastTurnEndedAt: row.last_turn_ended_at == null ? null : Number(row.last_turn_ended_at),
    injectedAt: row.injected_at == null ? null : Number(row.injected_at),
    promptPendingTurn: Boolean(row.prompt_pending_turn),
    compactionAt: row.compaction_at == null ? null : Number(row.compaction_at),
    compactionFromTokens: row.compaction_from_tokens == null ? null : Number(row.compaction_from_tokens),
    compactionToTokens: row.compaction_to_tokens == null ? null : Number(row.compaction_to_tokens),
    compactionFromPct: row.compaction_from_pct == null ? null : Number(row.compaction_from_pct),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/** A concise warning for a provider-side compaction drop, or null. */
export function compactionWarning(record) {
  if (!record || record.compactionAt == null || record.compactionFromPct == null) return null;
  return `Provider compacted at ${Math.round(Number(record.compactionFromPct))}% before rollover`;
}

async function contextForThread(threadId, explicit = {}) {
  let ticketId = explicit.ticketId ?? null;
  let projectId = explicit.projectId ?? null;
  let persona = null;
  let role = null;
  const rows = await query("SELECT tt.ticket_id, tt.persona, tt.role, t.project_id, t.stage FROM ticket_thread tt JOIN ticket t ON t.id = tt.ticket_id WHERE tt.thread_id = ?", [threadId]);
  if (rows.length) {
    ticketId = String(rows[0].ticket_id);
    projectId = String(rows[0].project_id);
    persona = rows[0].persona == null ? null : String(rows[0].persona);
    role = rows[0].role == null ? "writer" : String(rows[0].role);
  }
  if (!projectId && ticketId) {
    const ticketRows = await query("SELECT project_id FROM ticket WHERE id = ?", [ticketId]);
    if (ticketRows[0]) projectId = String(ticketRows[0].project_id);
  }
  if (!projectId) {
    const thread = await threads.get(threadId).catch(() => null);
    projectId = thread?.projectId ? String(thread.projectId) : "";
  }
  return { ticketId, projectId, role, persona, stage: rows[0]?.stage ? String(rows[0].stage) : null };
}

async function ensureRow(threadId, explicit = {}) {
  await store.ready();
  const rows = await query("SELECT * FROM thread_telemetry WHERE thread_id = ?", [threadId]);
  if (rows.length) return rows[0];
  const ctx = await contextForThread(threadId, explicit);
  const now = Date.now();
  const inserted = await run(
    "INSERT OR IGNORE INTO thread_telemetry (thread_id, ticket_id, project_id, role, used_tokens, context_size, context_pct, updated_at) VALUES (?, ?, ?, ?, 0, 0, NULL, ?)",
    [threadId, ctx.ticketId, ctx.projectId, ctx.role, now],
  );
  if (!inserted.changes) {
    await run(
      `UPDATE thread_telemetry SET
         ticket_id = COALESCE(ticket_id, ?),
         project_id = CASE WHEN project_id IS NULL OR project_id = '' THEN ? ELSE project_id END,
         role = COALESCE(role, ?)
       WHERE thread_id = ?`,
      [ctx.ticketId, ctx.projectId, ctx.role, threadId],
    );
  }
  const fresh = await query("SELECT * FROM thread_telemetry WHERE thread_id = ?", [threadId]);
  return fresh[0];
}

export async function getTelemetry(threadId) {
  await store.ready();
  const rows = await query("SELECT * FROM thread_telemetry WHERE thread_id = ?", [threadId]);
  return telemetryRecord(rows[0]);
}

export async function ticketTelemetry(ticketId) {
  await store.ready();
  const rows = await query("SELECT * FROM thread_telemetry WHERE ticket_id = ? ORDER BY updated_at DESC, thread_id", [ticketId]);
  return rows.map(telemetryRecord);
}

/** The role keyword used for rollover threshold overrides. */
export async function rolloverRole(threadId, ticket = null) {
  const ctx = await contextForThread(threadId, ticket ? { ticketId: ticket.id, projectId: ticket.projectId } : {});
  const modeRows = ctx.projectId ? await query("SELECT supervisor_thread_id FROM project_mode WHERE project_id = ?", [ctx.projectId]) : [];
  if (modeRows[0]?.supervisor_thread_id && String(modeRows[0].supervisor_thread_id) === String(threadId)) return "supervisor";
  if (ctx.role === "reviewer") return "reviewer";
  if (ctx.role === "supervisor") return "supervisor";
  const persona = String(ctx.persona ?? "").toLowerCase();
  if (/review/.test(persona)) return "reviewer";
  if (/intake|backlog/.test(persona)) return "backlog";
  if (/implement|build/.test(persona)) return "implementer";
  if (ctx.stage === "backlog") return "backlog";
  if (ctx.stage === "in-progress") return "implementer";
  if (ctx.stage === "review") return "reviewer";
  return "implementer";
}

/** Records a `thread.usage` event and accumulates token deltas against the ticket's shared budget. */
export async function recordUsage(threadId, data = {}) {
  await store.ready();
  const existing = await ensureRow(threadId);
  const used = Math.max(0, Number(data.used ?? 0) || 0);
  const size = Math.max(0, Number(data.size ?? 0) || 0);
  const previous = Number(existing.used_tokens ?? 0);
  const delta = existing.last_usage_at == null ? used : (used >= previous ? used - previous : used);
  const now = Date.now();
  const pct = contextPercent(used, size);
  const compacted = size > 0 && previous - used > COMPACTION_DROP_TOKENS;
  const compactionFromPct = compacted ? contextPercent(previous, size) : null;
  await run("UPDATE thread_telemetry SET used_tokens = ?, context_size = ?, context_pct = ?, last_usage_at = ?, updated_at = ? WHERE thread_id = ?", [used, size, pct, now, now, threadId]);
  if (compacted) {
    await run(
      "UPDATE thread_telemetry SET compaction_at = ?, compaction_from_tokens = ?, compaction_to_tokens = ?, compaction_from_pct = ? WHERE thread_id = ?",
      [now, previous, used, compactionFromPct, threadId],
    );
    log("warn", `Provider compacted at ${Math.round(compactionFromPct ?? 0)}% before rollover for thread ${threadId}: used ${previous} -> ${used} of ${size} tokens`);
  }
  let budgetExhausted = false;
  const ticketId = existing.ticket_id ? String(existing.ticket_id) : null;
  if (ticketId && delta > 0) {
    await run("UPDATE ticket SET tokens_used = tokens_used + ?, updated_at = ? WHERE id = ?", [delta, now, ticketId]);
    const rows = await query("SELECT budget_tokens, tokens_used FROM ticket WHERE id = ?", [ticketId]);
    if (rows[0] && rows[0].budget_tokens != null && Number(rows[0].budget_tokens) > 0 && Number(rows[0].tokens_used) >= Number(rows[0].budget_tokens)) {
      await run("UPDATE ticket SET budget_limited = 1, updated_at = ? WHERE id = ?", [now, ticketId]);
      budgetExhausted = true;
    }
  }
  const record = await getTelemetry(threadId);
  return { ...record, delta, budgetExhausted, ticketId, compacted };
}

/** Records a turn lifecycle event on the thread's telemetry row. */
export async function recordTurnEvent(threadId, type, data = {}) {
  await store.ready();
  await ensureRow(threadId);
  const now = Date.now();
  const normalized = normalizeEventType(type);
  const kind = normalized.replace(/^thread\./, "");
  if (kind === "turn.started" || kind === "started") {
    await run("UPDATE thread_telemetry SET busy = 1, last_event = ?, last_turn_started_at = ?, updated_at = ? WHERE thread_id = ?", [normalized, now, now, threadId]);
  } else if (kind === "turn.ended") {
    const message = data?.lastAssistantMessage && typeof data.lastAssistantMessage === "object" ? data.lastAssistantMessage : null;
    const text = message && typeof message.text === "string" ? message.text.slice(0, 65536) : null;
    const seq = message && message.seq != null ? Number(message.seq) : null;
    await run(
      "UPDATE thread_telemetry SET busy = 0, last_event = ?, last_outcome = ?, last_error = ?, last_assistant_text = COALESCE(?, last_assistant_text), last_assistant_seq = COALESCE(?, last_assistant_seq), last_seq = COALESCE(?, last_seq), last_turn_ended_at = ?, prompt_pending_turn = 0, updated_at = ? WHERE thread_id = ?",
      [normalized, data?.outcome == null ? null : String(data.outcome), data?.error == null ? null : String(data.error), text, seq, seq, now, now, threadId],
    );
  } else if (kind === "waiting") {
    await run("UPDATE thread_telemetry SET busy = 0, last_event = ?, waiting_since = ?, updated_at = ? WHERE thread_id = ?", [normalized, now, now, threadId]);
  } else if (kind === "idle") {
    await run("UPDATE thread_telemetry SET busy = 0, last_event = ?, idle_since = ?, prompt_pending_turn = 0, updated_at = ? WHERE thread_id = ?", [normalized, now, now, threadId]);
  } else if (kind === "exited" || kind === "stopped" || kind === "failed") {
    await run("UPDATE thread_telemetry SET busy = 0, last_event = ?, updated_at = ? WHERE thread_id = ?", [normalized, now, threadId]);
  } else return getTelemetry(threadId);
  return getTelemetry(threadId);
}

/** Marks that fresh instructions were injected; auto-rollover waits for this turn to finish. */
export async function markPromptInjected(threadId, context = {}) {
  await store.ready();
  await ensureRow(threadId, context);
  const now = Date.now();
  await run("UPDATE thread_telemetry SET injected_at = ?, prompt_pending_turn = 1, updated_at = ? WHERE thread_id = ?", [now, now, threadId]);
}

/** True only after a turn finished after the latest prompt injection. */
export function atTurnBoundary(telemetry) {
  if (!telemetry) return false;
  if (telemetry.busy || telemetry.promptPendingTurn) return false;
  const injected = Number(telemetry.injectedAt ?? 0);
  const ended = Number(telemetry.lastTurnEndedAt ?? 0);
  if (injected > 0 && ended < injected) return false;
  return true;
}

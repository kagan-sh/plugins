// @ts-check
import { KINDS, BUG_TEMPLATE, isGated, startProblem, newStartProblem, stageInvariantProblem, normalizeRoleProfiles, normalizeFootprints } from "./rules.js";
import * as gates from "./gates.js";
import { migrate, query, run, transaction } from "kagan/database";
import * as threads from "kagan/threads";
import { log } from "kagan/host";
import * as github from "./github.js";
import { stage, text, rankFor, rankOrder, failInterruptedHandoff, moveScope, pendingScopeProblem, linkProblem, backlogRank } from "./model.js";
import { forgetFacts } from "./ticket-facts.js";
import { emitTicketChange, emitTransition } from "./ticket-changes.js";
import { repairTicketEnvironment, repairTicketEnvironmentFromAttached, resolveTicketEnvironment } from "./environments.js";

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

let migrated;
let chain = Promise.resolve();
let generation = 0;
const waiters = [];

/** Serializes writes. The *Inner functions assume they already run inside it. @template T @param {() => Promise<T>} fn */
export function serial(fn) {
  const result = chain.then(fn);
  chain = result.then(() => undefined, () => undefined);
  return result;
}

/** The schema history. Append only: the host records each statement by its text at its position. */
export const MIGRATIONS = [
  // Fresh installs only. An older incompatible SQLite under
  // <kagan data>/plugins/dev.kagan.kanban/data/ must be moved aside first.
  `CREATE TABLE ticket (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('backlog','in-progress','review','done')), description TEXT NOT NULL DEFAULT '', proposed INTEGER NOT NULL DEFAULT 0, issue_repo TEXT, issue_number INTEGER, issue_url TEXT, environment_id TEXT, pending_stage TEXT, parent_id TEXT REFERENCES ticket(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project_id, number))`,
  `CREATE UNIQUE INDEX ticket_issue ON ticket(project_id, issue_repo COLLATE NOCASE, issue_number) WHERE issue_repo IS NOT NULL`,
  `CREATE TABLE ticket_thread (thread_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, persona TEXT, archived_by_done INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE comment (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, body TEXT NOT NULL, thread_id TEXT, persona TEXT, github_login TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX comment_ticket ON comment(ticket_id, created_at)`,
  `CREATE TABLE handoff (ticket_id TEXT PRIMARY KEY REFERENCES ticket(id) ON DELETE CASCADE, persona TEXT, prompt TEXT NOT NULL, consolidate INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, next_thread_id TEXT)`,
  `CREATE TABLE handoff_source (ticket_id TEXT REFERENCES handoff(ticket_id) ON DELETE CASCADE, thread_id TEXT NOT NULL, baseline TEXT, queued_id TEXT, asked_at INTEGER NOT NULL, comment_id TEXT, PRIMARY KEY(ticket_id, thread_id))`,
  `CREATE TABLE linked_repo (project_id TEXT NOT NULL, repo TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(project_id, repo))`,
  `CREATE TABLE unlinked_repo (project_id TEXT NOT NULL, repo TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(project_id, repo))`,
  `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `ALTER TABLE ticket ADD COLUMN kind TEXT`,
  `ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done'`,
  `ALTER TABLE ticket ADD COLUMN stage_at INTEGER`,
  `ALTER TABLE ticket ADD COLUMN rank REAL`,
  `CREATE TABLE ticket_block (blocked_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, blocker_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, PRIMARY KEY (blocked_id, blocker_id))`,
  `CREATE INDEX ticket_block_blocker ON ticket_block (blocker_id)`,
  `CREATE TABLE board_rules (project_id TEXT PRIMARY KEY, age_warn_days INTEGER NOT NULL DEFAULT 14, wip_limit INTEGER)`,
  `UPDATE ticket SET rank = (SELECT ordered.n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY proposed DESC, (pending_stage IS NOT NULL) DESC, updated_at DESC, number) AS n FROM ticket WHERE stage = 'backlog') AS ordered WHERE ordered.id = ticket.id) WHERE stage = 'backlog' AND rank IS NULL`,
  `ALTER TABLE ticket ADD COLUMN pending_scope TEXT`,
  // Append-only: every stage a ticket entered, so the ticket's own history survives a move.
  `CREATE TABLE stage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, stage TEXT NOT NULL, resolution TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX stage_history_ticket ON stage_history (ticket_id, at)`,
  `INSERT INTO stage_history (ticket_id, stage, resolution, at) SELECT id, stage, resolution, COALESCE(stage_at, created_at) FROM ticket WHERE id NOT IN (SELECT ticket_id FROM stage_history)`,
  `CREATE INDEX ticket_thread_ticket ON ticket_thread(ticket_id)`,
  `CREATE INDEX handoff_source_thread ON handoff_source(thread_id)`,
  `CREATE INDEX ticket_project_stage ON ticket(project_id, stage)`,
  // Track 3B: project supervisor modes, effect ledger, telemetry, gates, roles and review verdicts.
  `CREATE TABLE project_mode (project_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'manual' CHECK(mode IN ('manual','supervised','auto')), mode_epoch INTEGER NOT NULL DEFAULT 0, supervisor_thread_id TEXT, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE mode_transition (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, mode TEXT NOT NULL, mode_epoch INTEGER NOT NULL, supervisor_thread_id TEXT, reason TEXT, actor_thread_id TEXT, at INTEGER NOT NULL)`,
  `CREATE INDEX mode_transition_project ON mode_transition(project_id, id)`,
  `CREATE TABLE effect_ledger (effect_id TEXT PRIMARY KEY, ticket_id TEXT REFERENCES ticket(id) ON DELETE CASCADE, project_id TEXT NOT NULL, kind TEXT NOT NULL, mode_epoch INTEGER, status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER, result_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX effect_ledger_ticket ON effect_ledger(ticket_id, kind)`,
  `CREATE TABLE thread_telemetry (thread_id TEXT PRIMARY KEY, ticket_id TEXT REFERENCES ticket(id) ON DELETE CASCADE, project_id TEXT NOT NULL, role TEXT, used_tokens INTEGER NOT NULL DEFAULT 0, context_size INTEGER NOT NULL DEFAULT 0, context_pct REAL, last_usage_at INTEGER, last_event TEXT, last_seq INTEGER, last_assistant_text TEXT, last_assistant_seq INTEGER, last_outcome TEXT, last_error TEXT, busy INTEGER NOT NULL DEFAULT 0, idle_since INTEGER, waiting_since INTEGER, last_turn_started_at INTEGER, last_turn_ended_at INTEGER, injected_at INTEGER, prompt_pending_turn INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX thread_telemetry_ticket ON thread_telemetry(ticket_id)`,
  `ALTER TABLE ticket ADD COLUMN gates_json TEXT`,
  `ALTER TABLE ticket ADD COLUMN budget_tokens INTEGER`,
  `ALTER TABLE ticket ADD COLUMN max_fix_rounds INTEGER NOT NULL DEFAULT 2`,
  `ALTER TABLE ticket ADD COLUMN max_handoff_rollovers INTEGER NOT NULL DEFAULT 3`,
  `ALTER TABLE ticket ADD COLUMN rollover_json TEXT`,
  `ALTER TABLE ticket ADD COLUMN fix_rounds INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ticket ADD COLUMN handoff_rollovers INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ticket ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ticket ADD COLUMN budget_limited INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ticket ADD COLUMN blocked_reason TEXT`,
  `ALTER TABLE ticket ADD COLUMN blocker_history TEXT`,
  `ALTER TABLE board_rules ADD COLUMN gates_json TEXT`,
  `ALTER TABLE board_rules ADD COLUMN handoff_warn_ratio REAL`,
  `ALTER TABLE board_rules ADD COLUMN handoff_turn_end_ratio REAL`,
  `ALTER TABLE board_rules ADD COLUMN handoff_hard_ratio REAL`,
  `ALTER TABLE board_rules ADD COLUMN handoff_reserve_tokens INTEGER`,
  `ALTER TABLE board_rules ADD COLUMN handoff_scope TEXT`,
  `ALTER TABLE board_rules ADD COLUMN handoff_role_overrides TEXT`,
  `ALTER TABLE ticket_thread ADD COLUMN role TEXT NOT NULL DEFAULT 'writer'`,
  `ALTER TABLE handoff ADD COLUMN window_id TEXT`,
  `ALTER TABLE handoff ADD COLUMN source_seq INTEGER`,
  `ALTER TABLE handoff ADD COLUMN mode_epoch INTEGER`,
  `CREATE TABLE review_verdict (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, thread_id TEXT, verdict TEXT NOT NULL, head_sha TEXT, note TEXT, created_at INTEGER NOT NULL)`,
  `CREATE INDEX review_verdict_ticket ON review_verdict(ticket_id, id)`,
  `ALTER TABLE handoff ADD COLUMN role TEXT`,
  `ALTER TABLE handoff_source ADD COLUMN window_id TEXT`,
  // Track 4A: stacked pull request tracking, patch-id verdicts and deterministic stack watcher.
  `CREATE TABLE pr_verdict (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, project_id TEXT NOT NULL, pr_number INTEGER, base_branch TEXT, head_sha TEXT NOT NULL, patch_id TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('PASS','PASS+NOTES','FAIL')), verifier_thread_id TEXT, verifier_role TEXT, notes TEXT, verified_at INTEGER NOT NULL)`,
  `CREATE INDEX pr_verdict_ticket ON pr_verdict(ticket_id, id)`,
  `ALTER TABLE ticket ADD COLUMN pr_number INTEGER`,
  `ALTER TABLE ticket ADD COLUMN stack_parent_ticket_id TEXT REFERENCES ticket(id) ON DELETE SET NULL`,
  `ALTER TABLE ticket ADD COLUMN stack_base_branch TEXT`,
  `ALTER TABLE board_rules ADD COLUMN role_profiles_json TEXT`,
  // Thread rows retired when a ticket changes stage stay for role attribution (review verdicts).
  `ALTER TABLE ticket_thread ADD COLUMN archived_by_transition INTEGER NOT NULL DEFAULT 0`,
  // Provider-side compaction self-reporting on telemetry rows.
  `ALTER TABLE thread_telemetry ADD COLUMN compaction_at INTEGER`,
  `ALTER TABLE thread_telemetry ADD COLUMN compaction_from_tokens INTEGER`,
  `ALTER TABLE thread_telemetry ADD COLUMN compaction_to_tokens INTEGER`,
  `ALTER TABLE thread_telemetry ADD COLUMN compaction_from_pct REAL`,
  // Deterministic reconciler opt-in and coarse ticket write-scope tags.
  `CREATE INDEX ticket_parent ON ticket(parent_id)`,
  `ALTER TABLE board_rules ADD COLUMN reconcile INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ticket ADD COLUMN footprints_json TEXT`,
];

// A released version edited these two statements in place, so a board that opened before the
// edit recorded the CHECK form. repairHistory() rewrites those rows once to the current text.
const EDITED = new Map([
  ["ALTER TABLE ticket ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('story', 'bug', 'task'))", "ALTER TABLE ticket ADD COLUMN kind TEXT"],
  ["ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done' CHECK (resolution IN ('done', 'wont-do'))", "ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done'"],
]);

async function repairHistory() {
  const rows = await query("SELECT position, sql FROM _kagan_migrations", []).catch(() => []);
  for (const row of rows) {
    const sql = EDITED.get(String(row.sql));
    if (sql) await run("UPDATE _kagan_migrations SET sql = ? WHERE position = ?", [sql, row.position]);
  }
}

export function ready() {
  if (migrated) return migrated;
  migrated = repairHistory().then(() => migrate(MIGRATIONS)).then(() => failInterruptedHandoffs()).catch((error) => {
    // A failed migration must be retryable; a rejected cached promise would wedge the plugin.
    migrated = undefined;
    throw error;
  });
  return migrated;
}

async function failInterruptedHandoffs() {
  const rows = await query("SELECT * FROM handoff WHERE status IN ('running', 'handing-off', 'requested', 'collecting', 'spawning', 'verifying')", []);
  for (const row of rows) {
    const next = failInterruptedHandoff(row);
    await run("UPDATE handoff SET status = ?, error = ? WHERE ticket_id = ?", [next.status, next.error, row.ticket_id]);
  }
}

/** Wakes every watcher; call after a write that others should see. */
export function touch() {
  generation++;
  for (const resolve of waiters.splice(0)) resolve(generation);
}

/** A missing thread is a board fact; any other host failure must surface, not read as absence. */
export async function readThread(id) {
  try {
    return await threads.get(id);
  } catch (error) {
    if (/no thread|not found|missing/i.test(String(error))) return null;
    throw error;
  }
}

/** Persist an auto-linked pull request number once; a later manual link is never overwritten. */
export async function setTicketPrNumber(id, prNumber) {
  await ready();
  const value = Number(prNumber);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Pull request number must be a positive integer");
  const { changes } = await run("UPDATE ticket SET pr_number = ?, updated_at = ? WHERE id = ? AND pr_number IS NULL", [value, Date.now(), id]);
  if (changes > 0) touch();
  return changes > 0;
}

export function currentGeneration() { return generation; }
export function nextChange(since) {
  if (since !== generation) return Promise.resolve(generation);
  return new Promise((resolve) => { waiters.push(resolve); });
}

export async function kvGet(key) {
  await ready();
  return (await query("SELECT value FROM kv WHERE key = ?", [key]))[0]?.value ?? null;
}
export async function kvSet(key, value) {
  await ready();
  await run("INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
}
export async function kvJson(key, fallback) {
  const raw = await kvGet(key);
  if (raw == null) return fallback;
  try {
    return JSON.parse(String(raw));
  } catch {
    // Only a corrupt stored value is replaced; a failed read stays a failed read.
    await kvSet(key, JSON.stringify(fallback));
    return fallback;
  }
}

function parseJson(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

function storedFootprints(raw) {
  const parsed = parseJson(raw, null);
  if (!Array.isArray(parsed)) return [];
  try { return normalizeFootprints(parsed); } catch { return []; }
}

export function ticket(row) {
  return {
    id: String(row.id), projectId: String(row.project_id), number: Number(row.number), title: String(row.title), stage: String(row.stage),
    description: String(row.description), proposed: Boolean(row.proposed), pendingStage: row.pending_stage, pendingScope: row.pending_scope, parentId: row.parent_id, environmentId: row.environment_id,
    issue: row.issue_repo ? { repo: row.issue_repo, number: row.issue_number, url: row.issue_url } : null,
    kind: row.kind == null ? null : String(row.kind), resolution: row.resolution == null ? "done" : String(row.resolution),
    footprints: storedFootprints(row.footprints_json),
    stageAt: row.stage_at == null ? null : Number(row.stage_at), rank: row.rank == null ? null : Number(row.rank),
    gates: parseJson(row.gates_json, null), budgetTokens: row.budget_tokens == null ? null : Number(row.budget_tokens),
    maxFixRounds: row.max_fix_rounds == null ? 2 : Number(row.max_fix_rounds),
    maxHandoffRollovers: row.max_handoff_rollovers == null ? 3 : Number(row.max_handoff_rollovers),
    rollover: parseJson(row.rollover_json, null), fixRounds: row.fix_rounds == null ? 0 : Number(row.fix_rounds),
    handoffRollovers: row.handoff_rollovers == null ? 0 : Number(row.handoff_rollovers),
    tokensUsed: row.tokens_used == null ? 0 : Number(row.tokens_used), budgetLimited: Boolean(row.budget_limited),
    blockedReason: row.blocked_reason == null || String(row.blocked_reason).trim() === "" ? null : String(row.blocked_reason),
    blockerHistory: parseJson(row.blocker_history, []),
    prNumber: row.pr_number == null ? null : Number(row.pr_number),
    stackParentTicketId: row.stack_parent_ticket_id == null || String(row.stack_parent_ticket_id) === "" ? null : String(row.stack_parent_ticket_id),
    stackBaseBranch: row.stack_base_branch == null || String(row.stack_base_branch) === "" ? null : String(row.stack_base_branch),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

export async function ticketRow(id) {
  await ready();
  const rows = await query("SELECT * FROM ticket WHERE id = ?", [id]);
  if (!rows.length) throw new Error(`No ticket ${id}`);
  return ticket(rows[0]);
}

export async function ticketOfThread(id) {
  await ready();
  const rows = await query("SELECT ticket_id FROM ticket_thread WHERE thread_id = ?", [id]);
  return rows.length ? ticketRow(String(rows[0].ticket_id)) : null;
}

export async function resolveTicket(ref, context) {
  if (!ref) {
    const own = context.threadId ? await ticketOfThread(context.threadId) : null;
    if (!own) throw new Error("Name a ticket or attach this thread to one");
    return own;
  }
  if (/^#[1-9]\d*$/.test(ref)) {
    await ready();
    const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND number = ?", [context.projectId ?? "", Number(ref.slice(1))]);
    if (!rows.length) throw new Error(`No ticket ${ref} in this project`);
    return ticket(rows[0]);
  }
  if (ref.startsWith("tkt_")) return ticketRow(ref);
  const own = await ticketOfThread(ref);
  if (!own) throw new Error(`${ref} is not on a ticket`);
  return own;
}

export const HANDOFF_STATUSES = ["idle", "requested", "collecting", "spawning", "verifying", "awaiting-archive", "done", "failed"];
export const LEGACY_HANDOFF_STATUS = { "handing-off": "collecting", running: "collecting" };

export function normalizeHandoffStatus(status) {
  const raw = String(status ?? "");
  return LEGACY_HANDOFF_STATUS[raw] ?? raw;
}

export function handoffRecord(row) {
  if (!row) return null;
  const error = row.error == null || String(row.error).trim() === "" ? null : String(row.error);
  return {
    status: normalizeHandoffStatus(row.status),
    error,
    persona: row.persona == null ? null : String(row.persona),
    prompt: row.prompt == null ? "" : String(row.prompt),
    consolidate: Number(row.consolidate) === 1,
    nextThreadId: row.next_thread_id == null || row.next_thread_id === "" ? null : String(row.next_thread_id),
    windowId: row.window_id == null || row.window_id === "" ? null : String(row.window_id),
    sourceSeq: row.source_seq == null ? 0 : Number(row.source_seq),
    modeEpoch: row.mode_epoch == null ? 0 : Number(row.mode_epoch),
    role: row.role == null || row.role === "" ? null : String(row.role),
  };
}

export const THREAD_ROLES = ["writer", "reviewer", "supervisor"];
const BUSY_THREAD_STATUSES = new Set(["active", "starting", "stopping", "pending"]);

function linkRole(link) {
  return link.role == null ? "writer" : String(link.role);
}

function busyThread(thread) {
  return BUSY_THREAD_STATUSES.has(String(thread?.status));
}

function ticketLimits(input = {}) {
  /** @type {{budgetTokens?: number | null, maxFixRounds?: number, maxHandoffRollovers?: number}} */
  const out = {};
  if (input.budgetTokens !== undefined) {
    if (input.budgetTokens === null || input.budgetTokens === "") out.budgetTokens = null;
    else {
      const value = Number(input.budgetTokens);
      if (!Number.isInteger(value) || value < 0) throw new Error("Token budget must be a whole number, or none");
      out.budgetTokens = value;
    }
  }
  if (input.maxFixRounds !== undefined) {
    const value = Number(input.maxFixRounds);
    if (!Number.isInteger(value) || value < 0 || value > 999) throw new Error("Maximum fix rounds must be a whole number from 0 to 999");
    out.maxFixRounds = value;
  }
  if (input.maxHandoffRollovers !== undefined) {
    const value = Number(input.maxHandoffRollovers);
    if (!Number.isInteger(value) || value < 0 || value > 999) throw new Error("Maximum handoff rollovers must be a whole number from 0 to 999");
    out.maxHandoffRollovers = value;
  }
  return out;
}

function roleValue(role) {
  if (role == null || role === "") return null;
  if (!THREAD_ROLES.includes(role)) throw new Error("Thread role must be writer, reviewer, or supervisor");
  return role;
}

export function createTicket(input) { return serial(() => createTicketInner(input)); }
export async function createTicketInner(input) {
  await ready();
  const title = text(input.title, "Title");
  const wanted = stage(input.stage ?? "backlog");
  if (wanted === "done") throw new Error("Create a ticket before moving it to Done");
  await threads.project(input.projectId);
  if (input.threadId) await threads.get(input.threadId);
  const id = newId("tkt");
  const now = Date.now();
  const kind = input.kind === undefined ? "story" : input.kind;
  if (kind !== null && !KINDS.includes(kind)) throw new Error("Kind must be story, bug, or task");
  let description = input.description == null || input.description === ""
    ? ""
    : text(String(input.description), "Description", 20_000);
  if (kind === "bug" && !description.trim()) description = BUG_TEMPLATE;
  // A ticket created straight into a column is not a move, except a new ticket with nothing filled in.
  if (input.checkStart) {
    const problem = newStartProblem(kind, wanted);
    if (problem) throw new Error(`A new ${kind} can't start in ${wanted}: ${problem}. Create it in backlog, fill it in, then move it.`);
  }
  let parentId = null;
  if (input.parentId) {
    const parent = await ticketRow(input.parentId);
    if (parent.projectId !== input.projectId) throw new Error("A parent has to be a ticket in the same project");
    if (parent.proposed) throw new Error("Accept the parent before adding a sub-ticket");
    parentId = parent.id;
  }
  const statements = [{
    sql: `INSERT INTO ticket(id, project_id, number, title, stage, description, proposed, issue_repo, issue_number, issue_url, created_at, updated_at, kind, stage_at, rank, parent_id) SELECT ?, ?, COALESCE(MAX(number), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'backlog' THEN COALESCE(MAX(rank), 0) + 1 ELSE NULL END, ? FROM ticket WHERE project_id = ?`,
    params: [id, input.projectId, title, wanted, description, input.proposed ? 1 : 0, input.issue?.repo ?? null, input.issue?.number ?? null, input.issue?.url ?? null, now, now, kind, now, wanted, parentId, input.projectId],
  }];
  statements.push({ sql: "INSERT INTO stage_history (ticket_id, stage, resolution, at) VALUES (?, ?, 'done', ?)", params: [id, wanted, now] });
  const limits = ticketLimits(input);
  if (limits.budgetTokens !== undefined) {
    statements.push({ sql: "UPDATE ticket SET budget_tokens = ? WHERE id = ?", params: [limits.budgetTokens, id] });
  }
  if (limits.maxFixRounds !== undefined) {
    statements.push({ sql: "UPDATE ticket SET max_fix_rounds = ? WHERE id = ?", params: [limits.maxFixRounds, id] });
  }
  if (limits.maxHandoffRollovers !== undefined) {
    statements.push({ sql: "UPDATE ticket SET max_handoff_rollovers = ? WHERE id = ?", params: [limits.maxHandoffRollovers, id] });
  }
  if (input.gates !== undefined) {
    statements.push({ sql: "UPDATE ticket SET gates_json = ? WHERE id = ?", params: [input.gates === null ? null : JSON.stringify(input.gates), id] });
  }
  if (input.footprints !== undefined) {
    const footprints = normalizeFootprints(input.footprints);
    if (footprints.length) statements.push({ sql: "UPDATE ticket SET footprints_json = ? WHERE id = ?", params: [JSON.stringify(footprints), id] });
  }
  for (const blockerId of input.blockerIds ?? []) {
    const blocker = await ticketRow(blockerId);
    if (blocker.projectId !== input.projectId) throw new Error("A blocker has to be a ticket in the same project");
    if (blocker.proposed) throw new Error("Accept a ticket before it can block another");
    statements.push({ sql: "INSERT INTO ticket_block (blocked_id, blocker_id) VALUES (?, ?)", params: [id, blocker.id] });
  }
  if (input.threadId) statements.push({ sql: "INSERT INTO ticket_thread(thread_id, ticket_id, persona, role) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET ticket_id = excluded.ticket_id, persona = excluded.persona, role = excluded.role, archived_by_done = 0, archived_by_transition = 0", params: [input.threadId, id, input.persona ?? null, roleValue(input.role) ?? "writer"] });
  await transaction(statements);
  touch();
  const created = await ticketRow(id);
  emitTicketChange({
    kind: "created",
    projectId: created.projectId,
    ticketId: created.id,
    number: created.number,
    title: created.title,
    stage: created.stage,
    actorThreadId: input.actorThreadId ?? null,
  });
  return created;
}

export function attach(id, threadId, persona = null, role = null, options = {}) { return serial(() => attachInner(id, threadId, persona, role, options)); }
export async function attachInner(id, threadId, persona = null, role = null, options = {}) {
  const t = await ticketRow(id);
  if (t.proposed || t.stage === "done") throw new Error("Accept or reopen the ticket before attaching a thread");
  const thread = await threads.get(threadId);
  if (thread.projectId !== t.projectId) throw new Error("Attach a thread from the same project as the ticket");
  const wantedRole = roleValue(role);
  const existing = await query("SELECT role FROM ticket_thread WHERE thread_id = ?", [threadId]);
  const finalRole = wantedRole ?? (existing[0]?.role == null ? "writer" : String(existing[0].role));
  const joinParentThreadId = options.joinParentThreadId == null ? null : String(options.joinParentThreadId);
  if (finalRole !== "reviewer") {
    const conflict = await activeWriterConflict(id, threadId);
    if (conflict && conflict !== joinParentThreadId) throw new Error(`Single-active-writer invariant: ${conflict} is already writing on this ticket worktree (reviewers are exempt).`);
  }
  // A child joining its parent's ticket overlaps the parent by design: it neither rotates
  // the ticket's writer nor conflicts with the parent thread.
  const superseded = joinParentThreadId ? { archive: [], detach: [] } : await planSupersededWriters(id, threadId, finalRole);
  await transaction([{
    sql: "INSERT INTO ticket_thread(thread_id, ticket_id, persona, role) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET ticket_id = excluded.ticket_id, persona = excluded.persona, role = excluded.role, archived_by_done = 0, archived_by_transition = 0",
    params: [threadId, id, persona, finalRole],
  }]);
  const attachedEnvironmentId = thread.environmentId ? String(thread.environmentId) : null;
  if (attachedEnvironmentId && (finalRole === "writer" || finalRole === "implementer")) {
    await repairTicketEnvironment(id, attachedEnvironmentId);
  }
  await repairTicketEnvironmentFromAttached(id);
  // Superseding runs after the new attachment commits: a failed archive leaves the new
  // thread attached, and a failed attach never archives or detaches the old one.
  for (const oldId of superseded.archive) {
    try { await threads.archive(oldId); } catch (error) { log("warn", `Couldn't archive superseded thread ${oldId}: ${error}`); }
  }
  for (const oldId of superseded.detach) {
    try { await run("DELETE FROM ticket_thread WHERE thread_id = ?", [oldId]); } catch (error) { log("warn", `Couldn't detach superseded thread ${oldId}: ${error}`); }
  }
  touch();
}

/**
 * Earlier non-busy writers a new writer takes over from. Reviewer rows stay on the ticket
 * for verdict attribution. Returns archive/detach work to run once the new attach commits.
 */
async function planSupersededWriters(ticketId, threadId, role) {
  if (role !== "writer") return { archive: [], detach: [] };
  const links = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ?", [ticketId]);
  const handoffSources = new Set((await query(
    "SELECT s.thread_id FROM handoff_source s JOIN handoff h ON h.ticket_id = s.ticket_id WHERE s.ticket_id = ?",
    [ticketId],
  )).map((row) => String(row.thread_id)));
  const candidates = links.filter((link) => String(link.thread_id) !== threadId && linkRole(link) === role);
  if (!candidates.length) return { archive: [], detach: [] };
  const read = await Promise.all(candidates.map((link) => readThread(String(link.thread_id)).catch((error) => {
    log("warn", `Couldn't read superseded thread ${link.thread_id}: ${error}`);
    return undefined;
  })));
  const archive = [];
  const detach = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const oldId = String(candidates[index].thread_id);
    // Handoff sources stay on the ticket until the handoff archives them under its own guards.
    if (handoffSources.has(oldId)) continue;
    const oldThread = read[index];
    if (oldThread === undefined) continue;
    if (!oldThread) {
      detach.push(oldId);
      continue;
    }
    if (oldThread.archivedAt !== null) {
      detach.push(oldId);
      continue;
    }
    if (busyThread(oldThread)) continue;
    archive.push(oldId);
    detach.push(oldId);
  }
  return { archive, detach };
}

/** The role a thread holds on its ticket, or null when the thread is not attached. */

/** Another live, active writer on the same ticket, or null. Reviewers are exempt. */
export async function activeWriterConflict(ticketId, exceptThreadId = null) {
  const links = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ?", [ticketId]);
  for (const link of links) {
    const otherId = String(link.thread_id);
    if (otherId === exceptThreadId) continue;
    if (linkRole(link) === "reviewer") continue;
    const thread = await readThread(otherId).catch(() => null);
    if (!thread || thread.archivedAt !== null) continue;
    if (busyThread(thread)) return otherId;
  }
  return null;
}

export async function threadRole(threadId) {
  await ready();
  const rows = await query("SELECT role FROM ticket_thread WHERE thread_id = ?", [threadId]);
  if (!rows.length) return null;
  return rows[0].role == null ? "writer" : String(rows[0].role);
}

export async function setThreadRole(threadId, role) {
  return serial(async () => {
    await ready();
    const value = roleValue(role);
    if (!value) throw new Error("Thread role must be writer, reviewer, or supervisor");
    const { changes } = await run("UPDATE ticket_thread SET role = ? WHERE thread_id = ?", [value, threadId]);
    if (!changes) throw new Error(`${threadId} is not on a ticket`);
    touch();
  });
}
export function detach(threadId) {
  return serial(async () => { await ready(); await run("DELETE FROM ticket_thread WHERE thread_id = ?", [threadId]); touch(); });
}

export function editTicket(id, fields, options = {}) {
  return serial(async () => {
    const t = await ticketRow(id);
    let description = fields.description === undefined
      ? t.description
      : (fields.description === "" ? "" : text(String(fields.description), "Description", 20_000));
    const kind = fields.kind === undefined ? t.kind : fields.kind;
    if (kind !== null && !KINDS.includes(kind)) throw new Error("Kind must be story, bug, or task");
    if (fields.kind === "bug" && !description.trim()) description = BUG_TEMPLATE;
    const limits = ticketLimits(fields);
    const update = [
      "title = ?", "description = ?", "kind = ?", "updated_at = ?",
    ];
    const params = [text(fields.title ?? t.title, "Title"), description, kind, Date.now()];
    if (limits.budgetTokens !== undefined) { update.push("budget_tokens = ?"); params.push(limits.budgetTokens); }
    if (limits.maxFixRounds !== undefined) { update.push("max_fix_rounds = ?"); params.push(limits.maxFixRounds); }
    if (limits.maxHandoffRollovers !== undefined) { update.push("max_handoff_rollovers = ?"); params.push(limits.maxHandoffRollovers); }
    if (fields.gates !== undefined) {
      if (fields.gates !== null) {
        if (typeof fields.gates !== "object" || Array.isArray(fields.gates)) throw new Error("Gates must be an object by transition");
        gates.normalizeGateConfig(fields.gates);
      }
      update.push("gates_json = ?");
      params.push(fields.gates === null ? null : JSON.stringify(fields.gates));
    }
    if (fields.footprints !== undefined) {
      const footprints = normalizeFootprints(fields.footprints);
      update.push("footprints_json = ?");
      params.push(footprints.length ? JSON.stringify(footprints) : null);
    }
    params.push(id);
    await run(`UPDATE ticket SET ${update.join(", ")} WHERE id = ?`, params);
    touch();
    const updated = await ticketRow(id);
    emitTicketChange({
      kind: "edited",
      projectId: updated.projectId,
      ticketId: updated.id,
      number: updated.number,
      title: updated.title,
      actorThreadId: options.actorThreadId ?? fields.actorThreadId ?? null,
    });
    return updated;
  });
}

export function acceptTicket(id) {
  return serial(async () => { await ticketRow(id); await run("UPDATE ticket SET proposed = 0 WHERE id = ?", [id]); touch(); });
}
export function dismissTicket(id) {
  return serial(async () => { await ticketRow(id); await run("DELETE FROM ticket WHERE id = ? AND proposed = 1", [id]); forgetFacts(String(id)); touch(); });
}
/** The ticket with the two relationships a proposed move must still match. */
async function scopeTicket(id) {
  const t = await ticketRow(id);
  const links = await query("SELECT thread_id FROM ticket_thread WHERE ticket_id = ?", [id]);
  const blockedBy = await query("SELECT t.id, t.stage FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id = ?", [id]);
  return { ...t, links: links.map(link => ({ threadId: String(link.thread_id) })), blockedBy: blockedBy.map(row => ({ id: String(row.id), stage: String(row.stage) })) };
}

export function proposeMove(id, wanted, options = {}) {
  return serial(async () => {
    const t = await ticketRow(id);
    if (t.proposed) throw new Error("Accept the proposed ticket before proposing a move");
    const next = stage(wanted);
    if (next === t.stage) throw new Error(`#${t.number} is already in ${next}`);
    const supervisorRows = await query("SELECT supervisor_thread_id FROM project_mode WHERE project_id = ?", [t.projectId]);
    const supervisorThreadId = supervisorRows[0]?.supervisor_thread_id ? String(supervisorRows[0].supervisor_thread_id) : null;
    const invariant = stageInvariantProblem(t.stage, next, { resolution: "done", actorThreadId: options.actorThreadId ?? null, supervisorThreadId });
    if (invariant) throw new Error(invariant);
    const problem = isGated(t.stage, next, "done") ? startProblem(t) : null;
    if (problem) throw new Error(`Can't start #${t.number}: ${problem}.`);
    await run("UPDATE ticket SET pending_stage = ?, pending_scope = ? WHERE id = ?", [next, moveScope(await scopeTicket(id)), id]);
    touch();
  });
}
export function dismissMove(id) {
  return serial(async () => {
    const t = await ticketRow(id);
    if (!t.pendingStage) throw new Error(`#${t.number} has no move awaiting acceptance`);
    await run("UPDATE ticket SET pending_stage = NULL, pending_scope = NULL WHERE id = ?", [id]);
    touch();
  });
}

async function humanMoveEpochStatements(projectId, from, to, at) {
  const [modeRows, ruleRows] = await Promise.all([
    query("SELECT mode, mode_epoch, supervisor_thread_id FROM project_mode WHERE project_id = ?", [projectId]),
    query("SELECT reconcile FROM board_rules WHERE project_id = ?", [projectId]),
  ]);
  if (!modeRows.length || String(modeRows[0].mode) !== "auto") return [];
  if (!ruleRows.length || Number(ruleRows[0].reconcile) !== 1) return [];
  const epoch = Number(modeRows[0].mode_epoch ?? 0) + 1;
  return [
    { sql: "UPDATE project_mode SET mode_epoch = ?, updated_at = ? WHERE project_id = ?", params: [epoch, at, projectId] },
    {
      sql: "INSERT INTO mode_transition (project_id, mode, mode_epoch, supervisor_thread_id, reason, actor_thread_id, at) VALUES (?, 'auto', ?, ?, ?, NULL, ?)",
      params: [projectId, epoch, modeRows[0].supervisor_thread_id ?? null, `Human stage move: ${from} -> ${to}`, at],
    },
    {
      sql: "DELETE FROM mode_transition WHERE project_id = ? AND id NOT IN (SELECT id FROM mode_transition WHERE project_id = ? ORDER BY id DESC LIMIT 50)",
      params: [projectId, projectId],
    },
  ];
}

/** @param {string | null} actorThreadId @param {string | null} supervisorThreadId */
function transitionActor(actorThreadId, supervisorThreadId) {
  if (!actorThreadId) return "you";
  if (supervisorThreadId && actorThreadId === supervisorThreadId) return "supervisor";
  return "agent";
}

export function moveTicket(id, wanted, resolution = "done", options = {}) {
  return serial(async () => {
    stage(wanted);
    if (resolution !== "done" && resolution !== "wont-do") throw new Error("Unknown resolution");
    if (resolution === "wont-do" && wanted !== "done") throw new Error("Won't do only applies to a move to Done");
    const t = await ticketRow(id);
    if (t.proposed) throw new Error("Accept the proposed ticket first");
    if (t.pendingStage === wanted) {
      const problem = pendingScopeProblem(await scopeTicket(id));
      if (problem) throw new Error(problem);
    }
    if (t.stage !== wanted) {
      const resolved = await resolveTicketEnvironment(t, { repair: true });
      if (resolved.environmentId) t.environmentId = resolved.environmentId;
    }
    const supervisorRow = await query("SELECT supervisor_thread_id FROM project_mode WHERE project_id = ?", [t.projectId]);
    const supervisorThreadId = supervisorRow[0]?.supervisor_thread_id ? String(supervisorRow[0].supervisor_thread_id) : null;
    const actorThreadId = options.actorThreadId ?? null;
    const moving = t.stage !== wanted;
    const actor = transitionActor(actorThreadId, supervisorThreadId);
    const startedAt = Date.now();
    /** @type {Array<{ gate: string, status: "pending" | "running" | "pass" | "fail", detail: string | null, durationMs: number | null }>} */
    let checks = [];
    /** @param {"running" | "passed" | "blocked"} stageName @param {{ checks?: typeof checks, error?: string }} [patch] */
    const emitLive = (stageName, patch = {}) => {
      if (!moving) return;
      emitTransition({
        ticketId: t.id,
        projectId: t.projectId,
        from: t.stage,
        to: wanted,
        actor,
        stage: stageName,
        checks: (patch.checks ?? checks).map(check => ({ ...check })),
        error: patch.error ?? "",
        startedAt,
        updatedAt: Date.now(),
      });
    };
    if (moving) {
      const invariant = stageInvariantProblem(t.stage, wanted, { resolution, actorThreadId, supervisorThreadId });
      const doneLocked = invariant !== null && /^Done is locked/.test(invariant);
      if (invariant && !(options.override === true && !doneLocked)) throw new Error(invariant);
      if (t.stage === "in-progress" && wanted === "review" && t.prNumber == null) {
        const prNumber = await github.autolinkTicket(t);
        if (prNumber != null) t.prNumber = prNumber;
      }
      const skipGates = wanted === "done" && resolution === "wont-do";
      if (!skipGates) {
        try {
          const specs = await gates.transitionGateSpecs(t, t.stage, wanted);
          checks = specs.map((spec) => ({ gate: spec.type, status: "pending", detail: null, durationMs: null }));
        } catch (error) {
          emitLive("blocked", { checks, error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      }
      emitLive("running", { checks });
      if (!skipGates) {
        let evaluated;
        try {
          evaluated = await gates.evaluateTransition(t, t.stage, wanted, {
            actorThreadId,
            supervisorThreadId,
            override: options.override === true,
            resolution,
            onProgress: (progress) => {
              if (Array.isArray(progress?.checks)) checks = progress.checks.map((check) => ({ ...check }));
              emitLive("running", { checks, error: progress?.status === "failed" ? String(progress.detail ?? "") : "" });
            },
          });
        } catch (error) {
          emitLive("blocked", { checks, error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
        checks = evaluated.checks.map((check) => ({ ...check }));
        if (evaluated.blocked) {
          const problem = evaluated.problem ?? "Blocked by gates";
          emitLive("blocked", { checks, error: problem });
          if (/^Needs you:/.test(problem)) await run("UPDATE ticket SET blocked_reason = ?, updated_at = ? WHERE id = ?", [problem, Date.now(), id]);
          const blockedError = /** @type {any} */ (new Error(problem));
          blockedError.code = "gate_blocked";
          blockedError.blocked = true;
          blockedError.checks = checks;
          blockedError.from = t.stage;
          blockedError.to = wanted;
          throw blockedError;
        }
      }
    } else if (resolution === "done" && wanted === "done") {
      // Retrying Done to finish archiving is allowed; the ticket stays where it is.
    }
    const archive = [];
    let transitionMarked = [];
    try {
      const links = await query("SELECT * FROM ticket_thread WHERE ticket_id = ?", [id]);
      const retiredRole = wanted === "done" || options.deferArchive ? null : stageTransitionArchiveRole(t.stage, wanted);
      transitionMarked = retiredRole
        ? links.filter((link) => linkRole(link) === retiredRole && String(link.thread_id) !== actorThreadId).map((link) => String(link.thread_id))
        : [];
      if (wanted === "done") {
        // Read before writing anything: a failed read leaves the board as it was.
        const read = await Promise.all(links.map((link) => readThread(String(link.thread_id))));
        for (const thread of read) {
          if (thread && thread.archivedAt === null && !archive.includes(thread.id)) archive.push(thread.id);
        }
      } else if (transitionMarked.length) {
        const read = await Promise.all(transitionMarked.map((threadId) => readThread(threadId)));
        for (const thread of read) {
          if (thread && thread.archivedAt === null) archive.push(thread.id);
        }
      }
    } catch (error) {
      emitLive("blocked", { checks, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    const now = Date.now();
    const kept = wanted === "done" ? resolution : "done";
    const statements = [];
    if (wanted === "done") {
      // Only the threads this move archives come back; one the person archived stays archived.
      for (const threadId of archive) statements.push({ sql: "UPDATE ticket_thread SET archived_by_done = 1 WHERE thread_id = ?", params: [threadId] });
      // Done clears the handoff job and its settle progress; reopening starts fresh.
      statements.push(
        { sql: "DELETE FROM handoff WHERE ticket_id = ?", params: [id] },
        { sql: "DELETE FROM kv WHERE key = ?", params: [`handoff-settle:${id}`] },
        { sql: "DELETE FROM effect_ledger WHERE ticket_id = ? AND kind IN ('settle', 'handoff', 'spawn', 'reparent', 'wrap-up', 'queue-forward')", params: [id] },
      );
    } else if (transitionMarked.length) {
      for (const threadId of transitionMarked) statements.push({ sql: "UPDATE ticket_thread SET archived_by_transition = 1 WHERE thread_id = ?", params: [threadId] });
    }
    const fixRound = t.stage === "review" && wanted === "in-progress";
    const clearBlockedReason = options.override === true || wanted === "done";
    statements.push({ sql: `UPDATE ticket SET stage_at = CASE WHEN stage = ? THEN stage_at ELSE ? END, stage = ?, resolution = ?, pending_stage = NULL, pending_scope = NULL, fix_rounds = fix_rounds + ?, blocked_reason = CASE WHEN ? = 1 THEN NULL ELSE blocked_reason END, rank = CASE WHEN ? = 'backlog' AND rank IS NULL THEN (SELECT COALESCE(MAX(other.rank), 0) + 1 FROM ticket other WHERE other.project_id = ticket.project_id) ELSE rank END, updated_at = ? WHERE id = ?`, params: [wanted, now, wanted, kept, fixRound ? 1 : 0, clearBlockedReason ? 1 : 0, wanted, now, id] });
    if (t.stage !== wanted || t.resolution !== kept) statements.push({ sql: "INSERT INTO stage_history (ticket_id, stage, resolution, at) VALUES (?, ?, ?, ?)", params: [id, wanted, kept, now] });
    // A person's stage move fences queued auto+reconcile actions by advancing mode_epoch (spec 2.B.5).
    if (moving && !actorThreadId) {
      for (const statement of await humanMoveEpochStatements(t.projectId, t.stage, wanted, now)) statements.push(statement);
    }
    let moved;
    try {
      await transaction(statements);
      moved = await ticketRow(id);
    } catch (error) {
      emitLive("blocked", { checks, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    const notes = [];
    // Archiving happens after the move, so a failure leaves a Done ticket with its threads, not
    // live threads on a card that still says Review. A second move to Done archives them.
    const failed = [];
    const outcomes = await Promise.all(archive.map(async (threadId) => {
      try { await threads.archive(threadId); return null; } catch { return threadId; }
    }));
    for (const threadId of outcomes) {
      if (!threadId) continue;
      failed.push(threadId);
      if (wanted === "done") await run("UPDATE ticket_thread SET archived_by_done = 0 WHERE thread_id = ?", [threadId]);
      else await run("UPDATE ticket_thread SET archived_by_transition = 0 WHERE thread_id = ?", [threadId]);
    }
    touch();
    if (failed.length) {
      const destination = stageTitle(wanted);
      notes.push(`Moved to ${destination}, but these threads could not be archived: ${failed.join(", ")}.${wanted === "done" ? " Move it to Done again to retry." : ""}`);
    }
    if (wanted === "in-progress") {
      const names = (await query("SELECT t.number FROM ticket t JOIN ticket_block b ON b.blocker_id = t.id WHERE b.blocked_id = ? AND t.stage != 'done' ORDER BY t.number", [id])).map(row => `#${row.number}`);
      if (names.length) notes.push(`Still blocked by ${names.join(", ")}`);
      const rules = await boardRules(moved.projectId);
      if (rules.wipLimit !== null) {
        const count = Number((await query("SELECT COUNT(*) AS n FROM ticket WHERE project_id = ? AND stage = 'in-progress'", [moved.projectId]))[0].n);
        if (count > rules.wipLimit) notes.push(`In progress now holds ${count} tickets, over this project's limit of ${rules.wipLimit}. Finish one before starting another.`);
      }
    }
    if (t.stage !== wanted || t.resolution !== kept) {
      emitTicketChange({
        kind: "moved",
        projectId: moved.projectId,
        ticketId: moved.id,
        number: moved.number,
        title: moved.title,
        from: t.stage,
        stage: moved.stage,
        resolution: moved.resolution,
        actorThreadId,
      });
    }
    if (moving) emitLive("passed", { checks, error: "" });
    return notes.length ? { ...moved, warning: notes.join("\n") } : moved;
  });
}

/** The role of threads retired when a ticket enters a new stage, or null. */
function stageTransitionArchiveRole(from, to) {
  if (from === "in-progress" && to === "review") return "writer";
  if (from === "review" && to === "in-progress") return "reviewer";
  return null;
}

function stageTitle(name) {
  return name === "in-progress" ? "In progress" : name[0].toUpperCase() + name.slice(1);
}

/** A Done ticket is locked; follow-ups are new Backlog tickets that point back at it. */
export function followupTicket(doneId, input = {}) {
  return serial(async () => {
    const parent = await ticketRow(doneId);
    if (parent.stage !== "done") throw new Error(`#${parent.number} is not Done yet. Add a regular ticket instead.`);
    const kind = input.kind ?? "task";
    return createTicketInner({
      projectId: parent.projectId,
      title: input.title,
      description: input.description,
      stage: "backlog",
      kind,
      parentId: parent.id,
      proposed: Boolean(input.proposed),
      budgetTokens: input.budgetTokens,
      maxFixRounds: input.maxFixRounds,
      maxHandoffRollovers: input.maxHandoffRollovers,
      footprints: input.footprints,
      actorThreadId: input.actorThreadId ?? null,
    });
  });
}

export async function recordBlocker(ticketId, text, options = {}) { const result = await gates.recordBlocker(ticketId, text, options); touch(); return result; }
export async function clearBlocker(ticketId) { await gates.clearBlocker(ticketId); touch(); }
export async function recordVerdict(ticketId, input = {}) {
  const result = await gates.recordVerdict(ticketId, input);
  touch();
  const ticket = await ticketRow(ticketId).catch(() => null);
  if (ticket) {
    emitTicketChange({
      kind: "verdict",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      number: ticket.number,
      title: ticket.title,
      verdict: result.verdict,
      fixRounds: ticket.fixRounds,
      maxFixRounds: ticket.maxFixRounds,
      actorThreadId: input.actorThreadId ?? input.threadId ?? null,
    });
  }
  return result;
}

export function setParent(id, parentId) {
  return serial(async () => {
    const t = await ticketRow(id);
    if (parentId) {
      const parent = await ticketRow(parentId);
      const problem = linkProblem(t, parent);
      if (problem) throw new Error(problem);
    }
    let walk = parentId;
    while (walk) {
      if (walk === id) throw new Error("A ticket can't sit under one of its own sub-tickets.");
      const parent = await ticketRow(walk);
      if (parent.projectId !== t.projectId || parent.proposed || t.proposed) throw new Error("Sub-tickets need accepted tickets in the same project");
      walk = parent.parentId;
    }
    await run("UPDATE ticket SET parent_id = ? WHERE id = ?", [parentId, id]);
    touch();
  });
}

async function waitsOn(startId, targetId) {
  const rows = await query(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT b.blocker_id FROM ticket_block b JOIN up ON b.blocked_id = up.id) SELECT id FROM up WHERE id = ?`, [startId, targetId]);
  return rows.length > 0;
}

export function blockTicket(id, blockerId) {
  return serial(async () => {
    const t = await ticketRow(id);
    const blocker = await ticketRow(blockerId);
    const problem = linkProblem(t, blocker, "block");
    if (problem) throw new Error(problem);
    if (await waitsOn(blocker.id, t.id)) throw new Error(`#${blocker.number} is already blocked by #${t.number}`);
    await run("INSERT OR IGNORE INTO ticket_block (blocked_id, blocker_id) VALUES (?, ?)", [t.id, blocker.id]);
    touch();
  });
}

export function unblockTicket(id, blockerId) {
  return serial(async () => {
    await ticketRow(id);
    const blocker = await ticketRow(blockerId);
    await run("DELETE FROM ticket_block WHERE blocked_id = ? AND blocker_id = ?", [id, blocker.id]);
    touch();
  });
}

export function rankTicket(id, place) {
  return serial(async () => {
    const t = await ticketRow(id);
    if (t.stage !== "backlog") throw new Error(`#${t.number} is in ${t.stage}. Only Backlog has an order to change.`);
    const anchorId = place.before ?? place.after ?? null;
    if (anchorId) {
      const anchor = await ticketRow(anchorId);
      if (anchor.id === t.id) throw new Error("A ticket can't be ranked against itself.");
      if (anchor.projectId !== t.projectId) throw new Error(`#${anchor.number} is in another project. Only tickets of one project are ranked against each other.`);
      if (anchor.stage !== "backlog") throw new Error(`#${anchor.number} is in ${anchor.stage}, not Backlog.`);
    }
    let list = (await query("SELECT id, rank, number FROM ticket WHERE project_id = ? AND stage = 'backlog' AND id != ?", [t.projectId, id]))
      .map(row => ({ id: String(row.id), rank: row.rank == null ? null : Number(row.rank), number: Number(row.number) }))
      .sort(rankOrder);
    let rank = rankFor(list, place);
    if (rank === null) {
      list = list.map((item, index) => ({ ...item, rank: index + 1 }));
      await transaction(list.map(item => ({ sql: "UPDATE ticket SET rank = ? WHERE id = ?", params: [item.rank, item.id] })));
      rank = rankFor(list, place);
    }
    await run("UPDATE ticket SET rank = ? WHERE id = ?", [rank, id]);
    touch();
    return ticketRow(id);
  });
}

/** Where a ticket sits among its project's Backlog, or null outside Backlog. */
export async function backlogPlace(id) {
  await ready();
  const t = await ticketRow(id);
  if (t.stage !== "backlog") return null;
  const rows = (await query("SELECT id, project_id, stage, proposed, rank, number FROM ticket WHERE project_id = ? AND stage = 'backlog'", [t.projectId]))
    .map(row => ({ id: String(row.id), projectId: String(row.project_id), stage: String(row.stage), proposed: Boolean(row.proposed), rank: row.rank == null ? null : Number(row.rank), number: Number(row.number) }));
  return backlogRank(rows, id);
}

const ROLLOVER_ROLES = ["supervisor", "backlog", "implementer", "reviewer"];

function validateRolloverConfig(config, partial = true) {
  const out = {};
  for (const key of ["handoffWarnRatio", "handoffTurnEndRatio", "handoffHardRatio"]) {
    if (config[key] === undefined) continue;
    const value = Number(config[key]);
    if (!Number.isFinite(value) || value <= 0 || value > 1) throw new Error("Handoff ratios must be greater than 0 and at most 1");
    out[key] = value;
  }
  if (config.handoffReserveTokens !== undefined) {
    const value = Number(config.handoffReserveTokens);
    if (!Number.isInteger(value) || value < 0 || value > 1_000_000) throw new Error("Handoff reserve tokens must be a whole number from 0 to 1000000");
    out.handoffReserveTokens = value;
  }
  if (config.handoffScope !== undefined) {
    if (config.handoffScope !== "total" && config.handoffScope !== "after-prefix") throw new Error("Handoff scope must be total or after-prefix");
    out.handoffScope = config.handoffScope;
  }
  if (config.handoffRoleOverrides !== undefined) {
    if (config.handoffRoleOverrides === null) out.handoffRoleOverrides = null;
    else if (typeof config.handoffRoleOverrides !== "object" || Array.isArray(config.handoffRoleOverrides)) throw new Error("Handoff role overrides must be an object by role");
    else {
      const roleOut = {};
      for (const [role, value] of Object.entries(config.handoffRoleOverrides)) {
        if (!ROLLOVER_ROLES.includes(role)) throw new Error(`Unknown handoff role ${role}`);
        if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("A handoff role override must be an object");
        roleOut[role] = validateRolloverConfig(value, true);
      }
      out.handoffRoleOverrides = roleOut;
    }
  }
  if (config.handoffWarnRatio !== undefined && config.handoffTurnEndRatio !== undefined && Number(config.handoffWarnRatio) > Number(config.handoffTurnEndRatio)) throw new Error("The warn ratio cannot be above the turn-end ratio");
  if (config.handoffTurnEndRatio !== undefined && config.handoffHardRatio !== undefined && Number(config.handoffTurnEndRatio) > Number(config.handoffHardRatio)) throw new Error("The turn-end ratio cannot be above the hard ratio");
  return out;
}

function reconcileValue(value) {
  if (value === undefined) return undefined;
  if (value === true || value === 1 || value === "on" || value === "true" || value === "1") return true;
  if (value === false || value === 0 || value === "off" || value === "false" || value === "0") return false;
  throw new Error("Reconcile must be on or off");
}

export async function boardRules(projectId) {
  await ready();
  const rows = await query("SELECT age_warn_days, wip_limit, gates_json, handoff_warn_ratio, handoff_turn_end_ratio, handoff_hard_ratio, handoff_reserve_tokens, handoff_scope, handoff_role_overrides, role_profiles_json, reconcile FROM board_rules WHERE project_id = ?", [projectId]);
  if (!rows.length) return {
    ageWarnDays: 14, wipLimit: null, gates: null, reconcile: false,
    handoffWarnRatio: null, handoffTurnEndRatio: null, handoffHardRatio: null,
    handoffReserveTokens: null, handoffScope: null, handoffRoleOverrides: null, roleProfiles: null,
  };
  const row = rows[0];
  return {
    ageWarnDays: Number(row.age_warn_days), wipLimit: row.wip_limit == null ? null : Number(row.wip_limit),
    gates: parseJson(row.gates_json, null),
    reconcile: Number(row.reconcile) === 1,
    handoffWarnRatio: row.handoff_warn_ratio == null ? null : Number(row.handoff_warn_ratio),
    handoffTurnEndRatio: row.handoff_turn_end_ratio == null ? null : Number(row.handoff_turn_end_ratio),
    handoffHardRatio: row.handoff_hard_ratio == null ? null : Number(row.handoff_hard_ratio),
    handoffReserveTokens: row.handoff_reserve_tokens == null ? null : Number(row.handoff_reserve_tokens),
    handoffScope: row.handoff_scope == null ? null : String(row.handoff_scope),
    handoffRoleOverrides: parseJson(row.handoff_role_overrides, null),
    roleProfiles: parseJson(row.role_profiles_json, null),
  };
}

export function setBoardRules(projectId, rules) {
  return serial(async () => {
    const current = await boardRules(projectId);
    const mergedRoleOverrides = rules.handoffRoleOverrides && current.handoffRoleOverrides && typeof rules.handoffRoleOverrides === "object" && typeof current.handoffRoleOverrides === "object"
      ? Object.fromEntries([...new Set([...Object.keys(current.handoffRoleOverrides), ...Object.keys(rules.handoffRoleOverrides)])].map(role => [
        role,
        { ...(current.handoffRoleOverrides[role] ?? {}), ...(rules.handoffRoleOverrides[role] ?? {}) },
      ]))
      : rules.handoffRoleOverrides;
    const reconcile = reconcileValue(rules.reconcile);
    const next = {
      ...current, ...rules,
      ...(reconcile !== undefined ? { reconcile } : {}),
      ...(mergedRoleOverrides !== undefined ? { handoffRoleOverrides: mergedRoleOverrides } : {}),
      ...(rules.roleProfiles !== undefined ? { roleProfiles: normalizeRoleProfiles(rules.roleProfiles) } : {}),
    };
    if (!Number.isInteger(next.ageWarnDays) || next.ageWarnDays < 1 || next.ageWarnDays > 365) throw new Error("Warning days must be a whole number from 1 to 365");
    if (next.wipLimit !== null && (!Number.isInteger(next.wipLimit) || next.wipLimit < 1 || next.wipLimit > 999)) throw new Error("Work-in-progress limit must be a whole number from 1 to 999, or off");
    if (rules.gates !== undefined && rules.gates !== null) {
      if (typeof rules.gates !== "object" || Array.isArray(rules.gates)) throw new Error("Gates must be an object by transition");
      gates.normalizeGateConfig(rules.gates);
    }
    const rollover = validateRolloverConfig(rules, true);
    const merged = { ...next, ...rollover };
    const warn = merged.handoffWarnRatio ?? 0.35;
    const turn = merged.handoffTurnEndRatio ?? 0.5;
    const hard = merged.handoffHardRatio ?? 0.7;
    if (warn > turn || turn > hard) throw new Error("Handoff ratios must satisfy warn <= turn-end <= hard");
    await run(
      `INSERT INTO board_rules (project_id, age_warn_days, wip_limit, gates_json, handoff_warn_ratio, handoff_turn_end_ratio, handoff_hard_ratio, handoff_reserve_tokens, handoff_scope, handoff_role_overrides, role_profiles_json, reconcile)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET age_warn_days = excluded.age_warn_days, wip_limit = excluded.wip_limit, gates_json = excluded.gates_json,
       handoff_warn_ratio = excluded.handoff_warn_ratio, handoff_turn_end_ratio = excluded.handoff_turn_end_ratio, handoff_hard_ratio = excluded.handoff_hard_ratio,
       handoff_reserve_tokens = excluded.handoff_reserve_tokens, handoff_scope = excluded.handoff_scope, handoff_role_overrides = excluded.handoff_role_overrides,
       role_profiles_json = excluded.role_profiles_json, reconcile = excluded.reconcile`,
      [projectId, merged.ageWarnDays, merged.wipLimit,
        merged.gates === null || merged.gates === undefined ? null : JSON.stringify(merged.gates),
        merged.handoffWarnRatio ?? null, merged.handoffTurnEndRatio ?? null, merged.handoffHardRatio ?? null,
        merged.handoffReserveTokens ?? null, merged.handoffScope ?? null,
        merged.handoffRoleOverrides == null ? null : JSON.stringify(merged.handoffRoleOverrides),
        merged.roleProfiles == null ? null : JSON.stringify(merged.roleProfiles),
        merged.reconcile ? 1 : 0],
    );
    touch();
    return merged;
  });
}

export function addComment(id, input) { return serial(() => addCommentInner(id, input)); }
export async function addCommentInner(id, input) {
  await ticketRow(id);
  const body = text(input.body, "Comment", 100000);
  const commentId = newId("cmt");
  const now = Date.now();
  await transaction([
    { sql: "INSERT INTO comment VALUES (?, ?, ?, ?, ?, ?, ?, ?)", params: [commentId, id, body, input.threadId ?? null, input.persona ?? null, input.githubLogin ?? null, now, now] },
    { sql: "UPDATE ticket SET updated_at = ? WHERE id = ?", params: [now, id] },
  ]);
  touch();
  return commentId;
}
export function editComment(id, body) {
  return serial(async () => {
    await ready();
    const { changes } = await run("UPDATE comment SET body = ?, updated_at = ? WHERE id = ?", [text(body, "Comment", 100000), Date.now(), id]);
    if (!changes) throw new Error(`No comment ${id}`);
    touch();
  });
}
export function deleteComment(id) {
  return serial(async () => {
    await ready();
    const { changes } = await run("DELETE FROM comment WHERE id = ?", [id]);
    if (!changes) throw new Error(`No comment ${id}`);
    touch();
  });
}
export function deleteTicket(id) {
  return serial(async () => {
    await ticketRow(id);
    const links = await query("SELECT thread_id FROM ticket_thread WHERE ticket_id = ?", [id]);
    const read = await Promise.all(links.map((link) => readThread(String(link.thread_id))));
    const live = read.filter((t) => t && t.archivedAt === null).map((t) => t.id);
    await Promise.all(live.map((threadId) => threads.archive(threadId)));
    await run("DELETE FROM ticket_block WHERE blocked_id = ? OR blocker_id = ?", [id, id]);
    await run("DELETE FROM ticket WHERE id = ?", [id]);
    forgetFacts(String(id));
    touch();
  });
}

/** The ticket that already copied this issue, if any. */
export async function issueTicket(projectId, repo, number) {
  await ready();
  const rows = await query("SELECT id FROM ticket WHERE project_id = ? AND issue_repo = ? COLLATE NOCASE AND issue_number = ?", [projectId, repo, number]);
  return rows.length ? ticketRow(String(rows[0].id)) : null;
}

export async function listRepos(projectId) {
  await ready();
  return (await query("SELECT repo FROM linked_repo WHERE project_id = ? ORDER BY repo", [projectId])).map(r => String(r.repo));
}
export function linkRepo(projectId, repo) {
  return serial(async () => {
    await ready();
    await transaction([{ sql: "INSERT OR IGNORE INTO linked_repo VALUES (?, ?)", params: [projectId, repo] }, { sql: "DELETE FROM unlinked_repo WHERE project_id = ? AND repo = ?", params: [projectId, repo] }]);
    touch();
  });
}
export function unlinkRepo(projectId, repo) {
  return serial(async () => {
    await ready();
    await transaction([{ sql: "DELETE FROM linked_repo WHERE project_id = ? AND repo = ?", params: [projectId, repo] }, { sql: "INSERT OR IGNORE INTO unlinked_repo VALUES (?, ?)", params: [projectId, repo] }]);
    touch();
  });
}
export async function autoLinkAllowed(projectId, repo) {
  await ready();
  return !(await query("SELECT repo FROM linked_repo WHERE project_id = ? AND repo = ? UNION SELECT repo FROM unlinked_repo WHERE project_id = ? AND repo = ?", [projectId, repo, projectId, repo])).length;
}

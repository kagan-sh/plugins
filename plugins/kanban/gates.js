// @ts-check
// Pluggable stage transition gates, audits, review verdicts and repeated-blocker detection.
import { query, run } from "kagan/database";
import { run as exec } from "kagan/process";
import { GATE_DEFAULTS } from "./rules.js";
import { section, startProblem, uncheckedAcceptanceCriteria } from "./rules.js";
import { collectWorktreeInfo, readReceipt, runGit, ticketGitDir } from "./worktree.js";
import { stackCeilingProblem } from "./stack.js";
import * as github from "./github.js";

const GATE_TYPES = new Set(["ticket-shape", "clean-worktree", "unproven-completion", "acceptance-criteria-complete", "max-fix-rounds", "review-verdict", "pr-linked", "ci-green", "command", "receipt"]);

function normalizeSpec(value, transition) {
  if (typeof value === "string") {
    if (!GATE_TYPES.has(value)) throw new Error(`Unknown gate ${value || "(empty)"} on ${transition}`);
    return { type: value, transition };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid gate for ${transition}`);
  const type = String(value.type ?? "");
  if (!GATE_TYPES.has(type)) throw new Error(`Unknown gate ${type || "(empty)"} on ${transition}`);
  return { ...value, type, transition };
}

export function normalizeGateConfig(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [key, raw] of Object.entries(input)) {
    if (!(key in GATE_DEFAULTS)) throw new Error(`Unknown transition ${key}`);
    let list;
    let extras = [];
    if (Array.isArray(raw)) list = raw;
    else if (raw === false || raw === null) list = [];
    else if (raw && typeof raw === "object") {
      list = Array.isArray(raw.gates) ? raw.gates : [];
      if (raw.command !== undefined && raw.command !== null) extras.push({ type: "command", ...(typeof raw.command === "object" ? raw.command : { command: raw.command }) });
      if (raw.receipt !== undefined && raw.receipt !== null && raw.receipt !== false) extras.push({ type: "receipt", ...(typeof raw.receipt === "object" ? raw.receipt : { path: String(raw.receipt) }) });
      if (raw.prLinked === true || raw["pr-linked"] === true) extras.push({ type: "pr-linked" });
      if (raw.ciGreen === true || raw["ci-green"] === true) extras.push({ type: "ci-green" });
    } else throw new Error(`Invalid gate configuration for ${key}`);
    out[key] = [...list, ...extras].map(spec => normalizeSpec(spec, key));
  }
  return out;
}

export async function getGates(projectId, ticket = null) {
  const rows = await query("SELECT gates_json FROM board_rules WHERE project_id = ?", [projectId]);
  let configured = {};
  if (rows[0]?.gates_json) {
    try { configured = JSON.parse(String(rows[0].gates_json)) ?? {}; } catch { throw new Error("Stored gate configuration is not valid JSON"); }
  }
  const ticketGates = ticket?.gates && typeof ticket.gates === "object" ? ticket.gates : null;
  const merged = { ...configured, ...(ticketGates ?? {}) };
  const normalizedConfigured = normalizeGateConfig(merged);
  const result = {};
  for (const [transition, defaults] of Object.entries(GATE_DEFAULTS)) {
    result[transition] = normalizedConfigured[transition]
      ? normalizedConfigured[transition]
      : defaults.map(name => ({ type: name, transition }));
  }
  return result;
}

const EVIDENCE_PATTERNS = [
  /\b[0-9a-f]{7,40}\b/i,
  /https?:\/\/\S+/i,
  /\b\d+\s*\/\s*\d+\b/,
  /\bexit(?:ed)?\s*(?:code\s*)?0\b/i,
  /\b(?:npm|pnpm|yarn|bun|deno|node|vitest|jest|pytest|mocha|make|just)\s+\S+/i,
  /\b(?:tests?|checks?|suite)\s+(?:pass(?:ed|ing)?|green|fail(?:ed)?|ok)\b/i,
  /\b(?:ran|run|executed)\s+[`'"]?[\w./-]+/i,
  /\breceipt\b/i,
];

function hasEvidence(text) {
  return EVIDENCE_PATTERNS.some(pattern => pattern.test(text));
}

/** Checked criteria that do not cite concrete evidence in the item, description, or comments. */
export function unprovenCompletion(ticket, comments = []) {
  const description = String(ticket.description ?? "");
  const criteria = section(description, "Acceptance criteria");
  if (criteria === null) return [];
  const sources = [description, ...comments.map(comment => typeof comment === "string" ? comment : String(comment?.body ?? ""))];
  const proofNote = sources.some(body => /(?:^|\n)\s*[-*+]?\s*(?:evidence|verified|proof|receipt)\b/i.test(body));
  const globalProof = proofNote && sources.some(hasEvidence);
  const unproven = [];
  for (const line of criteria.split(/\r?\n/)) {
    const match = /^\s*[-*+]\s+\[[xX]\]\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const item = match[1];
    if (hasEvidence(item)) continue;
    if (globalProof) continue;
    const words = item.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= 4);
    const cited = sources.some(body => body !== criteria && hasEvidence(body) && words.some(word => body.toLowerCase().includes(word)));
    if (!cited) unproven.push(item);
  }
  return unproven;
}

function cleanWorktreeError(status) {
  const lines = String(status.stdout ?? "").split(/\r?\n/).filter(Boolean).slice(0, 5);
  return `Worktree has uncommitted changes: ${lines.join(", ")}`;
}

/** @typedef {{ problem: string | null, witness: string | null }} GateOutcome */

async function checkCleanWorktree(ticket) {
  const { path, fromWorktree } = await ticketGitDir(ticket);
  if (!path) return { problem: null, witness: "No worktree to check" };
  const result = await runGit(path, ["status", "--porcelain"]);
  if (result.exitCode !== 0) {
    return fromWorktree
      ? { problem: "Could not read the worktree status", witness: null }
      : { problem: null, witness: "No worktree to check" };
  }
  if (String(result.stdout).trim()) return { problem: cleanWorktreeError(result), witness: null };
  return { problem: null, witness: "git status clean" };
}

async function checkReviewVerdict(ticket) {
  const head = await collectWorktreeInfo(ticket);
  const rows = await query("SELECT * FROM review_verdict WHERE ticket_id = ? ORDER BY id DESC LIMIT 20", [ticket.id]);
  const writers = new Set((await query("SELECT thread_id FROM ticket_thread WHERE ticket_id = ? AND role = 'writer'", [ticket.id])).map(row => String(row.thread_id)));
  const accepted = [];
  for (const row of rows) {
    const verdict = String(row.verdict).trim().toUpperCase();
    if (verdict !== "APPROVE") continue;
    const threadId = row.thread_id == null ? null : String(row.thread_id);
    if (threadId && writers.has(threadId)) continue;
    if (threadId) {
      const roleRows = await query("SELECT role FROM ticket_thread WHERE thread_id = ?", [threadId]);
      const role = roleRows[0]?.role ? String(roleRows[0].role) : null;
      if (role !== "reviewer" && role !== "supervisor") continue;
    }
    if (head.available && head.headSha) {
      if (String(row.head_sha ?? "") !== head.headSha) continue;
    }
    accepted.push(row);
  }
  if (!accepted.length) {
    const comments = await query("SELECT body, thread_id FROM comment WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 50", [ticket.id]);
    for (const comment of comments) {
      const match = /^APPROVE\b(?:\s+([0-9a-f]{7,40}))?/i.exec(String(comment.body).trim());
      if (!match) continue;
      const threadId = comment.thread_id == null ? null : String(comment.thread_id);
      if (threadId && writers.has(threadId)) continue;
      if (threadId) {
        const roleRows = await query("SELECT role FROM ticket_thread WHERE thread_id = ?", [threadId]);
        const role = roleRows[0]?.role ? String(roleRows[0].role) : null;
        if (role !== "reviewer" && role !== "supervisor") continue;
      }
      if (head.available && head.headSha) {
        const sha = match[1] ?? (/[0-9a-f]{7,40}/i.exec(String(comment.body))?.[0]);
        if (!sha || sha !== head.headSha) continue;
      }
      accepted.push({ body: comment.body });
    }
  }
  if (!accepted.length) return { problem: "An independent reviewer or human must approve the current revision", witness: null };
  const sha = head.available && head.headSha ? String(head.headSha).slice(0, 12) : "";
  return { problem: null, witness: sha ? `Independent approval matches HEAD ${sha}` : "Independent approval recorded" };
}

async function checkPrLinked(ticket) {
  const explicit = ticket.prNumber == null ? null : Number(ticket.prNumber);
  if (explicit != null && Number.isSafeInteger(explicit) && explicit > 0) {
    return { problem: null, witness: `Pull request #${explicit} is linked` };
  }
  const resolved = await github.resolveTicketPull(ticket);
  if (resolved.pull) return { problem: null, witness: `Pull request #${resolved.pull.number} matched on branch ${resolved.branch ?? `kanban/${ticket.number}`}` };
  if (!resolved.repos.length) return { problem: "No GitHub repository is linked to this project, so no pull request can be linked", witness: null };
  const branch = resolved.branch ?? `kanban/${ticket.number}`;
  if (resolved.error) return { problem: `Could not read pull requests for branch ${branch}: ${resolved.error}`, witness: null };
  return { problem: `No pull request is linked to ticket #${ticket.number} (branch ${branch})`, witness: null };
}

async function checkCiGreen(ticket) {
  const resolved = await github.resolveTicketPull(ticket);
  if (!resolved.pull) {
    if (!resolved.repos.length) return { problem: "No GitHub repository is linked to this project, so pull request checks cannot be verified", witness: null };
    const branch = resolved.branch ?? `kanban/${ticket.number}`;
    if (resolved.error) return { problem: `Could not read pull request checks for branch ${branch}: ${resolved.error}`, witness: null };
    return { problem: `No pull request is linked to ticket #${ticket.number} (branch ${branch})`, witness: null };
  }
  const pull = resolved.pull;
  const checks = pull.checks;
  const total = Number(checks?.total ?? ((checks?.passed ?? 0) + (checks?.failed ?? 0) + (checks?.pending ?? 0) + (checks?.skipped ?? 0)));
  if (!checks || total <= 0) return { problem: `Pull request #${pull.number} has no checks to verify`, witness: null };
  if (checks.failed > 0) return { problem: `Pull request #${pull.number} has ${checks.failed} failing check(s)`, witness: null };
  if (checks.pending > 0) return { problem: `Pull request #${pull.number} has ${checks.pending} pending check(s)`, witness: null };
  const green = Number(checks.passed ?? 0) + Number(checks.skipped ?? 0);
  return { problem: null, witness: `Pull request #${pull.number} checks green (${green} passed)` };
}

function splitCommand(command) {
  const tokens = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(String(command ?? "")))) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

async function checkCommand(ticket, spec) {
  let program = spec.program;
  let args = Array.isArray(spec.args) ? spec.args.map(String) : [];
  if (!program) {
    const tokens = Array.isArray(spec.command) ? spec.command.map(String) : splitCommand(spec.command);
    program = tokens[0];
    args = tokens.slice(1);
  }
  if (!program) return { problem: "The command gate has no program", witness: null };
  const { path } = await ticketGitDir(ticket);
  try {
    const result = await exec(String(program), args, { cwd: path ?? undefined, timeoutMs: 120000 });
    const expected = spec.expectExitCode === undefined ? 0 : Number(spec.expectExitCode);
    if (Number(result.exitCode) !== expected) {
      const output = `${result.stderr ?? ""} ${result.stdout ?? ""}`.trim().split(/\r?\n/).slice(0, 3).join(" ");
      return { problem: `Command ${program} exited ${result.exitCode}${output ? `: ${output}` : ""}`, witness: null };
    }
    return { problem: null, witness: `Command ${program} exited ${expected}` };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error), witness: null };
  }
}

/** @returns {Promise<GateOutcome>} */
async function runGateCheck(ticket, spec, options = {}) {
  if (options.override === true && spec.type !== "max-fix-rounds") {
    return { problem: null, witness: "Overridden with --override" };
  }
  if (spec.type === "ticket-shape") {
    const problem = startProblem(ticket);
    return problem ? { problem: String(problem), witness: null } : { problem: null, witness: "Title and ticket shape are valid" };
  }
  if (spec.type === "clean-worktree") return checkCleanWorktree(ticket);
  if (spec.type === "unproven-completion") {
    const comments = await query("SELECT body FROM comment WHERE ticket_id = ? ORDER BY created_at", [ticket.id]);
    const unproven = unprovenCompletion(ticket, comments.map(row => String(row.body)));
    return unproven.length
      ? { problem: `Checked acceptance criteria need concrete evidence: ${unproven.map(item => `"${item}"`).join(", ")}`, witness: null }
      : { problem: null, witness: "Checked criteria cite evidence" };
  }
  if (spec.type === "acceptance-criteria-complete") {
    const resolution = options.resolution ?? ticket.resolution ?? "done";
    if (resolution !== "wont-do") {
      const remaining = uncheckedAcceptanceCriteria(String(ticket.description ?? ""));
      if (remaining.length) return { problem: `Unchecked acceptance criteria (${remaining.length} remaining): ${remaining.map(item => `"${item}"`).join(", ")}`, witness: null };
    }
    return { problem: null, witness: "All acceptance criteria complete" };
  }
  if (spec.type === "max-fix-rounds") {
    const max = ticket.maxFixRounds ?? 2;
    const rounds = ticket.fixRounds ?? 0;
    if (rounds >= max) {
      const actor = options.actorThreadId ?? null;
      const canOverride = options.override === true && actor === null;
      if (!canOverride) return { problem: `Needs you: maximum fix rounds (${max}) reached. Only a person can override with --override.`, witness: null };
    }
    return { problem: null, witness: `Fix rounds within limit (${rounds}/${max})` };
  }
  if (spec.type === "review-verdict") return checkReviewVerdict(ticket);
  if (spec.type === "pr-linked") return checkPrLinked(ticket);
  if (spec.type === "ci-green") return checkCiGreen(ticket);
  if (spec.type === "command") return checkCommand(ticket, spec);
  if (spec.type === "receipt") {
    const result = await readReceipt(ticket, spec);
    if (!result.ok) return { problem: result.error, witness: null };
    const path = result.path ?? spec.path;
    return { problem: null, witness: `Receipt ${path} PASSED, SHA matches HEAD` };
  }
  return { problem: null, witness: "Gate passed" };
}

function evaluationKey(ticket, from, to, options = {}) {
  return [ticket.id, from, to, options.actorThreadId ?? "", options.supervisorThreadId ?? "", options.override === true ? "1" : "0", options.resolution ?? ticket.resolution ?? "done"].join("|");
}

/** @typedef {{ gate: string, status: "pending" | "running" | "pass" | "fail", detail: string | null, durationMs: number | null }} GateCheck */

/** @type {Map<string, { at: number, problem: string | null, checks: GateCheck[] }>} */
const recentEvaluations = new Map();

export function clearTransitionCache(ticketId = "") {
  if (!ticketId) {
    recentEvaluations.clear();
    return;
  }
  const prefix = `${ticketId}|`;
  for (const key of recentEvaluations.keys()) if (key.startsWith(prefix)) recentEvaluations.delete(key);
}

/** @param {GateCheck[]} checks */
function snapshotChecks(checks) {
  return checks.map(check => ({ ...check }));
}

/** The configured gate specs for one transition, before any check runs. */
export async function transitionGateSpecs(ticket, from, to) {
  const gates = await getGates(ticket.projectId, ticket);
  return gates[`${from}->${to}`] ?? [];
}

/**
 * Structured gate run for a transition: one `{ gate, status, detail, durationMs }` per configured gate.
 * The optional `options.onProgress` callback hears per-gate `pending`, `started`, `passed`, and
 * `failed` progress so a live board can render the run while it happens. Checks run sequentially
 * and a failure stops the run at that check.
 */
export async function evaluateTransition(ticket, from, to, options = {}) {
  /** @type {(event: { gate: string | null, status: "started" | "passed" | "failed", detail: string | null, durationMs: number | null, checks: GateCheck[] }) => void} */
  const progress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const emit = (gate, status, detail, durationMs, checks) => {
    try {
      progress({ gate, status, detail, durationMs, checks: snapshotChecks(checks) });
    } catch {
      // A progress observer never fails a gate run.
    }
  };
  /** @type {GateCheck[]} */
  const checks = [];
  if (to === "done" && options.override !== true) {
    const startedAt = Date.now();
    const ceilingProblem = await stackCeilingProblem(ticket);
    if (ceilingProblem) {
      const problem = String(ceilingProblem);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const pending = /** @type {GateCheck[]} */ ([{ gate: "stack-ceiling", status: "running", detail: null, durationMs: null }]);
      emit("stack-ceiling", "started", null, null, pending);
      const check = /** @type {GateCheck} */ ({ gate: "stack-ceiling", status: "fail", detail: problem, durationMs });
      emit("stack-ceiling", "failed", problem, durationMs, [check]);
      recentEvaluations.set(evaluationKey(ticket, from, to, options), { at: Date.now(), problem, checks: [check] });
      return { from, to, checks: [check], blocked: true, problem };
    }
  }
  const gates = await getGates(ticket.projectId, ticket);
  const list = gates[`${from}->${to}`] ?? [];
  for (const spec of list) checks.push({ gate: spec.type, status: "pending", detail: null, durationMs: null });
  for (let index = 0; index < list.length; index++) {
    const spec = list[index];
    checks[index] = { ...checks[index], status: "running" };
    emit(spec.type, "started", null, null, checks);
    const startedAt = Date.now();
    const outcome = await runGateCheck(ticket, spec, options);
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (outcome.problem) {
      const problem = String(outcome.problem);
      checks[index] = { gate: spec.type, status: "fail", detail: problem, durationMs };
      emit(spec.type, "failed", problem, durationMs, checks);
      recentEvaluations.set(evaluationKey(ticket, from, to, options), { at: Date.now(), problem, checks: snapshotChecks(checks) });
      return { from, to, checks: snapshotChecks(checks), blocked: true, problem };
    }
    checks[index] = { gate: spec.type, status: "pass", detail: outcome.witness, durationMs };
    emit(spec.type, "passed", outcome.witness, durationMs, checks);
  }
  recentEvaluations.set(evaluationKey(ticket, from, to, options), { at: Date.now(), problem: null, checks: snapshotChecks(checks) });
  return { from, to, checks: snapshotChecks(checks), blocked: false, problem: null };
}

/** Run the configured gates for one transition. Returns the first refusal message or null. */
export async function checkTransition(ticket, from, to, options = {}) {
  const key = evaluationKey(ticket, from, to, options);
  const cached = recentEvaluations.get(key);
  if (cached && Date.now() - cached.at < 5000) {
    recentEvaluations.delete(key);
    return cached.problem;
  }
  if (to === "done" && options.override !== true) {
    const ceilingProblem = await stackCeilingProblem(ticket);
    if (ceilingProblem) return ceilingProblem;
  }
  const gates = await getGates(ticket.projectId, ticket);
  const list = gates[`${from}->${to}`] ?? [];
  for (const spec of list) {
    const result = await runGateCheck(ticket, spec, options);
    if (result.problem) return result.problem;
  }
  return null;
}

function newCommentId() {
  return `cmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Record an independent review verdict for a ticket. */
export async function recordVerdict(ticketId, input = {}) {
  const verdict = String(input.verdict ?? "").trim().toUpperCase();
  if (verdict !== "APPROVE" && verdict !== "REQUEST_CHANGES" && verdict !== "REJECT") throw new Error("Verdict must be APPROVE, REQUEST_CHANGES, or REJECT");
  const now = Date.now();
  await run("INSERT INTO review_verdict (ticket_id, thread_id, verdict, head_sha, note, created_at) VALUES (?, ?, ?, ?, ?, ?)", [ticketId, input.threadId ?? null, verdict, input.headSha ?? null, input.note ?? null, now]);
  if (input.commentBody) {
    const body = String(input.commentBody).trim();
    if (!body || body.length > 100000) throw new Error("Comment must contain 1–100000 characters");
    await run("INSERT INTO comment (id, ticket_id, body, thread_id, persona, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)", [newCommentId(), ticketId, body, input.threadId ?? null, input.persona ?? null, now, now]);
    await run("UPDATE ticket SET updated_at = ? WHERE id = ?", [now, ticketId]);
  }
  return { ticketId, verdict, threadId: input.threadId ?? null, headSha: input.headSha ?? null, note: input.note ?? null, at: now };
}

export function normalizeBlocker(text) {
  return String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Record one occurrence of a blocker; the third consecutive identical one locks auto-dispatch. */
export async function recordBlocker(ticketId, text, options = {}) {
  const rows = await query("SELECT blocker_history, blocked_reason FROM ticket WHERE id = ?", [ticketId]);
  if (!rows.length) throw new Error(`No ticket ${ticketId}`);
  let history = [];
  try { history = JSON.parse(String(rows[0].blocker_history ?? "[]")); } catch { history = []; }
  if (!Array.isArray(history)) history = [];
  const normalized = normalizeBlocker(text);
  if (!normalized) return { count: 0, blocked: false, warning: null, blockedReason: rows[0].blocked_reason ?? null };
  let count = 1;
  for (let ix = history.length - 1; ix >= 0; ix--) {
    if (history[ix]?.normalized === normalized) count += 1;
    else break;
  }
  const entry = { text: String(text), normalized, at: Date.now(), source: options.source ?? null };
  history = [...history, entry].slice(-50);
  const blocked = count >= 3;
  const blockedReason = blocked ? String(text).trim() : (rows[0].blocked_reason ?? null);
  await run("UPDATE ticket SET blocker_history = ?, blocked_reason = ?, updated_at = ? WHERE id = ?", [JSON.stringify(history), blockedReason, Date.now(), ticketId]);
  return {
    count, blocked, blockedReason,
    warning: count >= 3
      ? `Blocked after 3 identical blockers: ${String(text).trim()}`
      : `The same blocker has appeared ${count} time${count === 1 ? "" : "s"}; 3 in a row blocks auto-dispatch.`,
  };
}

export async function clearBlocker(ticketId) {
  await run("UPDATE ticket SET blocked_reason = NULL, blocker_history = NULL, updated_at = ? WHERE id = ?", [Date.now(), ticketId]);
}

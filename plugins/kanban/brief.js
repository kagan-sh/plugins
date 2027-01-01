// @ts-check
// One-call session briefing for a project supervisor: state, escalations and quiet ticks.
import { query } from "kagan/database";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as mode from "./mode.js";
import * as telemetry from "./telemetry.js";
import * as gates from "./gates.js";
import * as effects from "./effects.js";
import { attention } from "./model.js";
import { daysInStage, footprintOverlap } from "./rules.js";
import { collectWorktreeInfo } from "./worktree.js";

function clipWords(text, max) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  return words.length <= max ? words.join(" ") : `${words.slice(0, max - 1).join(" ")}…`;
}

export function ketchupEscalation({ pick, risk, evidence, ticket = null, reason = "" }) {
  const text = `${clipWords(pick, 14)}. Risk: ${clipWords(risk, 16)}. Evidence: ${clipWords(evidence, 18)}.`;
  return {
    ticketId: ticket?.id ?? null,
    number: ticket?.number ?? null,
    title: ticket?.title ?? null,
    reason,
    pick, risk, evidence,
    text: clipWords(text, 99),
  };
}

function buildEscalations(ticketById, tickets, handoffByTicket) {
  const list = [];
  for (const ticket of tickets) {
    const handoff = handoffByTicket.get(ticket.id);
    if (ticket.budgetLimited) {
      list.push(ketchupEscalation({
        ticket, reason: "budget",
        pick: `Raise or close #${ticket.number}'s token budget`,
        risk: "auto-respawn stays blocked and the ticket cannot finish",
        evidence: `used ${ticket.tokensUsed} of ${ticket.budgetTokens} tokens`,
      }));
    }
    if (ticket.blockedReason) {
      list.push(ketchupEscalation({
        ticket, reason: "blocked",
        pick: `Unblock or close #${ticket.number} (${ticket.title})`,
        risk: "auto-dispatch stays halted while the same blocker repeats",
        evidence: ticket.blockedReason,
      }));
    }
    if (handoff && (handoff.status === "failed" || handoff.status === "awaiting-archive")) {
      list.push(ketchupEscalation({
        ticket, reason: `handoff-${handoff.status}`,
        pick: `Retry or archive #${ticket.number}'s handoff`,
        risk: "work waits without a clean successor or archived sources",
        evidence: `handoff ${handoff.status}${handoff.error ? `: ${handoff.error}` : ""}`,
      }));
    }
  }
  return list;
}

async function snapshotSeq(projectId) {
  const [stage, modeRows, verdicts, effects, ticketState, comments, handoffState] = await Promise.all([
    query("SELECT COALESCE(MAX(sh.id), 0) AS n FROM stage_history sh JOIN ticket t ON t.id = sh.ticket_id WHERE t.project_id = ?", [projectId]),
    query("SELECT COALESCE(MAX(id), 0) AS n FROM mode_transition WHERE project_id = ?", [projectId]),
    query("SELECT COALESCE(MAX(rv.id), 0) AS n FROM review_verdict rv JOIN ticket t ON t.id = rv.ticket_id WHERE t.project_id = ?", [projectId]),
    query("SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS at FROM effect_ledger WHERE project_id = ?", [projectId]),
    query("SELECT COUNT(*) AS n, COALESCE(SUM(updated_at), 0) AS at FROM ticket WHERE project_id = ?", [projectId]),
    query("SELECT COUNT(*) AS n FROM comment c JOIN ticket t ON t.id = c.ticket_id WHERE t.project_id = ?", [projectId]),
    query("SELECT COUNT(*) AS n, COALESCE(GROUP_CONCAT(h.status || ':' || COALESCE(h.error, '')), '') AS states FROM handoff h JOIN ticket t ON t.id = h.ticket_id WHERE t.project_id = ?", [projectId]),
  ]);
  return [
    stage[0]?.n ?? 0, modeRows[0]?.n ?? 0, verdicts[0]?.n ?? 0,
    effects[0]?.n ?? 0, effects[0]?.at ?? 0,
    ticketState[0]?.n ?? 0, ticketState[0]?.at ?? 0,
    comments[0]?.n ?? 0, handoffState[0]?.n ?? 0, handoffState[0]?.states ?? "",
  ].join(":");
}

export async function brief(projectId, options = {}) {
  await store.ready();
  const [projectMode, rules] = await Promise.all([mode.getMode(projectId), store.boardRules(projectId)]);
  const ticketRows = await query("SELECT * FROM ticket WHERE project_id = ? ORDER BY number", [projectId]);
  const tickets = ticketRows.map(store.ticket);
  const ticketById = new Map(tickets.map(ticket => [ticket.id, ticket]));
  const handoffRows = await query("SELECT h.* FROM handoff h JOIN ticket t ON t.id = h.ticket_id WHERE t.project_id = ?", [projectId]);
  const handoffByTicket = new Map(handoffRows.map(row => [String(row.ticket_id), store.handoffRecord(row)]));
  const liveThreads = await threads.list({ projectId, archived: false }).catch(() => []);
  const threadById = new Map(liveThreads.map(thread => /** @type {[string, import("kagan/threads").Thread]} */ ([String(thread.id), thread])));
  const links = await query("SELECT tt.ticket_id, tt.thread_id, tt.role FROM ticket_thread tt JOIN ticket t ON t.id = tt.ticket_id WHERE t.project_id = ?", [projectId]);
  const linksByTicket = new Map();
  for (const link of links) {
    const key = String(link.ticket_id);
    const list = linksByTicket.get(key);
    if (list) list.push(link); else linksByTicket.set(key, [link]);
  }
  const telemetryRows = await query("SELECT tm.* FROM thread_telemetry tm JOIN ticket t ON t.id = tm.ticket_id WHERE t.project_id = ? ORDER BY tm.updated_at DESC", [projectId]);
  const telemetryByThread = new Map(telemetryRows.map(row => [String(row.thread_id), telemetry.telemetryRecord(row)]));
  const now = Date.now();

  const backlogTop = tickets
    .filter(ticket => ticket.stage === "backlog" && !ticket.proposed)
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.number - b.number)
    .slice(0, 5)
    .map(ticket => ({ id: ticket.id, number: ticket.number, title: ticket.title, kind: ticket.kind, rank: ticket.rank }));

  const active = [];
  for (const ticket of tickets.filter(item => item.stage === "in-progress" || item.stage === "review")) {
    const ownLinks = linksByTicket.get(ticket.id) ?? [];
    const ownTelemetryRows = ownLinks
      .map(link => telemetryByThread.get(String(link.thread_id)))
      .filter(Boolean);
    const ownTelemetry = [...ownTelemetryRows].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null;
    const latestCompaction = ownTelemetryRows
      .filter(record => record.compactionAt != null)
      .sort((a, b) => (b.compactionAt ?? 0) - (a.compactionAt ?? 0))[0] ?? null;
    const ownThreads = ownLinks.map(link => threadById.get(String(link.thread_id))).filter(Boolean);
    const needs = ownThreads.map(thread => attention(thread)).find(Boolean) ?? null;
    const idleSeconds = ownTelemetry && !ownTelemetry.busy && ownTelemetry.idleSince
      ? Math.max(0, Math.floor((now - ownTelemetry.idleSince) / 1000))
      : (ownLinkIdle(ownTelemetry, ownThreads, now));
    active.push({
      id: ticket.id, number: ticket.number, title: ticket.title, stage: ticket.stage, kind: ticket.kind,
      usedTokens: ownTelemetry?.usedTokens ?? 0,
      contextSize: ownTelemetry?.contextSize ?? 0,
      contextPct: ownTelemetry?.contextPct ?? (ownTelemetry ? telemetry.contextPercent(ownTelemetry.usedTokens, ownTelemetry.contextSize) : null),
      compactionWarning: latestCompaction ? telemetry.compactionWarning(latestCompaction) : null,
      idleSeconds,
      attention: needs,
      fixRounds: ticket.fixRounds,
      maxFixRounds: ticket.maxFixRounds,
      handoffRollovers: ticket.handoffRollovers,
      maxHandoffRollovers: ticket.maxHandoffRollovers,
      budgetTokens: ticket.budgetTokens,
      tokensUsed: ticket.tokensUsed,
      budgetLimited: ticket.budgetLimited,
      blockedReason: ticket.blockedReason,
      handoffStatus: handoffByTicket.get(ticket.id)?.status ?? "idle",
      threads: ownThreads.map(thread => ({
        id: String(thread.id), status: String(thread.status ?? ""),
        role: ownLinks.find(link => String(link.thread_id) === String(thread.id))?.role ?? "writer",
        attention: attention(thread),
      })),
    });
  }

  const wipCount = tickets.filter(ticket => ticket.stage === "in-progress").length;
  const wip = { count: wipCount, limit: rules.wipLimit, over: rules.wipLimit !== null && wipCount > rules.wipLimit };

  const pendingConfirmations = [];
  for (const ticket of tickets) {
    if (ticket.proposed) pendingConfirmations.push({ type: "proposal", ticketId: ticket.id, number: ticket.number, title: ticket.title, detail: "Accept or dismiss the proposed ticket" });
    if (ticket.pendingStage) pendingConfirmations.push({ type: "move", ticketId: ticket.id, number: ticket.number, title: ticket.title, detail: `Move to ${ticket.pendingStage}` });
  }
  for (const [ticketId, handoff] of handoffByTicket) {
    if (!handoff || !["failed", "awaiting-archive"].includes(handoff.status)) continue;
    const ticket = ticketById.get(ticketId);
    if (ticket) pendingConfirmations.push({ type: "handoff", ticketId, number: ticket.number, title: ticket.title, detail: `Handoff ${handoff.status}${handoff.error ? `: ${handoff.error}` : ""}` });
  }

  const stageRows = await query("SELECT sh.*, t.number, t.title FROM stage_history sh JOIN ticket t ON t.id = sh.ticket_id WHERE t.project_id = ? ORDER BY sh.id DESC LIMIT 12", [projectId]);
  const recentStageEvents = stageRows.map(row => ({
    ticketId: String(row.ticket_id), number: Number(row.number), title: String(row.title),
    stage: String(row.stage), resolution: String(row.resolution), at: Number(row.at),
  }));

  const escalations = buildEscalations(ticketById, tickets, handoffByTicket);
  const warnings = [];
  if (wip.over) warnings.push(`In progress holds ${wip.count} tickets, over the limit of ${wip.limit}`);
  for (const ticket of tickets) {
    if (ticket.stage !== "in-progress" && ticket.stage !== "review") continue;
    const days = daysInStage(ticket.stageAt, now);
    if (days !== null && days > rules.ageWarnDays) warnings.push(`#${ticket.number} has been in ${ticket.stage === "in-progress" ? "In progress" : "Review"} for ${days} days`);
  }
  for (const item of active) {
    if (item.compactionWarning) warnings.push(`#${item.number} ${item.compactionWarning}`);
    if (!item.contextSize) continue;
    const role = await telemetry.rolloverRole(item.threads[0]?.id ?? "", ticketById.get(item.id));
    const config = telemetry.resolveRolloverConfig(rules, role);
    const ratio = telemetry.contextRatio(item.usedTokens, item.contextSize, config);
    if (ratio >= config.handoffWarnRatio) warnings.push(`#${item.number} context at ${Math.round(ratio * 100)}%`);
  }

  const seq = await snapshotSeq(projectId);
  const ackKey = `brief-ack:${projectId}`;
  const previous = await store.kvGet(ackKey);
  const quiet = previous != null && String(previous) === seq;
  if (options.ack !== false) await store.kvSet(ackKey, seq);
  return {
    project: projectId,
    projectId,
    seq,
    quiet,
    mode: projectMode.mode,
    modeEpoch: projectMode.modeEpoch,
    supervisorThreadId: projectMode.supervisorThreadId,
    rules,
    roleProfiles: rules.roleProfiles,
    backlogTop,
    active,
    wip,
    pendingConfirmations,
    recentStageEvents,
    escalations,
    warnings,
  };
}

function ownLinkIdle(ownTelemetry, ownThreads, now) {
  if (ownTelemetry?.busy) return null;
  const stamp = ownTelemetry?.lastTurnEndedAt ?? ownTelemetry?.updatedAt ?? null;
  if (stamp) return Math.max(0, Math.floor((now - Number(stamp)) / 1000));
  const threadStamp = ownThreads.map(thread => Number(thread.updatedAt ?? 0)).filter(Boolean).sort((a, b) => b - a)[0];
  return threadStamp ? Math.max(0, Math.floor((now - threadStamp) / 1000)) : null;
}

function refOfTicket(row) {
  return {
    id: String(row.id),
    number: Number(row.number),
    title: String(row.title),
    stage: String(row.stage),
    kind: row.kind == null ? null : String(row.kind),
  };
}

/**
 * Scoped O(1) ticket briefing for Arbiter wakes: reads only the target ticket and its immediate
 * neighborhood (parent, blockers, sub-tickets, recent comments/verdicts, gate diagnostics,
 * footprint collisions and thread telemetry). Never scans unrelated tickets into the response.
 */
export async function ticketBrief(projectId, ref, context = {}) {
  await store.ready();
  const target = ref && typeof ref === "object" && ref.id
    ? await store.ticketRow(String(ref.id))
    : await store.resolveTicket(String(ref ?? ""), { projectId: projectId ?? context.projectId ?? "", threadId: context.threadId ?? null });
  const id = target.id;
  const project = target.projectId;
  const [projectMode, rules, parentRows, blockerRows, blockRows, childRows, verdictRows, commentRows, effectRows, handoffRows, sourceRows, linkRows, telemetryRows, gateConfig, wipRows, activeRows, worktreeInfo] = await Promise.all([
    mode.getMode(project),
    store.boardRules(project),
    target.parentId ? query("SELECT id, number, title, stage, kind FROM ticket WHERE id = ?", [target.parentId]) : Promise.resolve([]),
    query("SELECT t.id, t.number, t.title, t.stage, t.kind FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id = ? ORDER BY t.number", [id]),
    query("SELECT t.id, t.number, t.title, t.stage, t.kind FROM ticket_block b JOIN ticket t ON t.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY t.number", [id]),
    query("SELECT id, number, title, stage, kind FROM ticket WHERE parent_id = ? AND project_id = ? ORDER BY number", [id, project]),
    query("SELECT * FROM review_verdict WHERE ticket_id = ? ORDER BY id DESC LIMIT 10", [id]),
    query("SELECT * FROM comment WHERE ticket_id = ? ORDER BY created_at DESC, id DESC LIMIT 10", [id]),
    query("SELECT * FROM effect_ledger WHERE ticket_id = ? AND kind IN ('reconcile-gate', 'gate-diagnostic') ORDER BY updated_at DESC, effect_id DESC LIMIT 10", [id]),
    query("SELECT * FROM handoff WHERE ticket_id = ?", [id]),
    query("SELECT thread_id, comment_id FROM handoff_source WHERE ticket_id = ?", [id]),
    query("SELECT thread_id, persona, role FROM ticket_thread WHERE ticket_id = ? ORDER BY rowid", [id]),
    query("SELECT * FROM thread_telemetry WHERE ticket_id = ? ORDER BY updated_at DESC, thread_id", [id]),
    gates.getGates(project, target),
    query("SELECT COUNT(*) AS n FROM ticket WHERE project_id = ? AND stage = 'in-progress'", [project]),
    query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'in-progress' AND footprints_json IS NOT NULL AND footprints_json != ''", [project]),
    collectWorktreeInfo(target).catch(() => null),
  ]);
  const childIds = childRows.map(row => String(row.id));
  const childBlockRows = childIds.length
    ? await query(`SELECT b.blocked_id, t.id AS blocker_id, t.number AS blocker_number, t.stage AS blocker_stage FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id IN (${childIds.map(() => "?").join(",")})`, childIds)
    : [];
  const childBlocks = new Map();
  for (const row of childBlockRows) {
    const key = String(row.blocked_id);
    const list = childBlocks.get(key) ?? [];
    list.push({ id: String(row.blocker_id), number: Number(row.blocker_number), stage: String(row.blocker_stage) });
    childBlocks.set(key, list);
  }
  const subTickets = childRows.map(row => ({ ...refOfTicket(row), blockedBy: childBlocks.get(String(row.id)) ?? [] }));
  const parentRow = parentRows[0] ?? null;
  const parent = parentRow ? refOfTicket(parentRow) : null;
  const worktree = worktreeInfo?.fromWorktree && worktreeInfo.available
    ? {
      path: worktreeInfo.path,
      branch: worktreeInfo.branch,
      headSha: worktreeInfo.headSha,
      dirty: worktreeInfo.dirty,
    }
    : null;
  const verdicts = verdictRows.map(row => ({
    id: Number(row.id),
    verdict: String(row.verdict),
    threadId: row.thread_id == null ? null : String(row.thread_id),
    headSha: row.head_sha == null ? null : String(row.head_sha),
    note: row.note == null ? null : String(row.note),
    createdAt: Number(row.created_at),
  }));
  const comments = commentRows.map(row => ({
    id: String(row.id),
    body: String(row.body),
    threadId: row.thread_id == null ? null : String(row.thread_id),
    persona: row.persona == null ? null : String(row.persona),
    githubLogin: row.github_login == null ? null : String(row.github_login),
    createdAt: Number(row.created_at),
  }));
  const recordedDiagnostics = effectRows.map(effects.effectRecord).filter(Boolean).map(record => ({
    effectId: record.effectId,
    kind: record.kind,
    status: record.status,
    modeEpoch: record.modeEpoch,
    at: record.updatedAt,
    ...(record.result && typeof record.result === "object" ? record.result : {}),
  }));
  const latestDiagnostic = recordedDiagnostics[0] ?? null;
  const footprintCollisions = [];
  if (target.footprints?.length) {
    for (const row of activeRows) {
      const other = store.ticket(row);
      if (other.id === target.id) continue;
      const overlap = footprintOverlap(target.footprints, other.footprints);
      if (!overlap.length) continue;
      footprintCollisions.push({
        ticketId: other.id,
        id: other.id,
        number: other.number,
        title: other.title,
        stage: other.stage,
        footprints: other.footprints,
        overlap,
      });
    }
  }
  const telemetryByThread = new Map(telemetryRows.map(row => [String(row.thread_id), telemetry.telemetryRecord(row)]));
  const threadRecords = await Promise.all(linkRows.map(link => store.readThread(String(link.thread_id)).catch(() => null)));
  const now = Date.now();
  const activeThreads = [];
  for (let index = 0; index < linkRows.length; index++) {
    const link = linkRows[index];
    const thread = threadRecords[index];
    if (!thread) continue;
    const threadId = String(link.thread_id);
    const record = telemetryByThread.get(threadId) ?? null;
    const idleSeconds = record && !record.busy && record.idleSince
      ? Math.max(0, Math.floor((now - record.idleSince) / 1000))
      : ownLinkIdle(record, [thread], now);
    activeThreads.push({
      id: threadId,
      threadId,
      status: String(thread.status ?? ""),
      title: String(thread.title ?? threadId),
      role: link.role == null ? "writer" : String(link.role),
      persona: link.persona == null ? null : String(link.persona),
      archived: thread.archivedAt !== null && thread.archivedAt !== undefined,
      attention: attention(thread),
      usedTokens: record?.usedTokens ?? 0,
      contextSize: record?.contextSize ?? 0,
      contextPct: record?.contextPct ?? (record ? telemetry.contextPercent(record.usedTokens, record.contextSize) : null),
      busy: Boolean(record?.busy),
      idleSeconds,
      lastEvent: record?.lastEvent ?? null,
      lastOutcome: record?.lastOutcome ?? null,
      lastError: record?.lastError ?? null,
    });
  }
  const handoffRow = handoffRows[0] ?? null;
  const handoff = handoffRow
    ? { ...store.handoffRecord(handoffRow), done: sourceRows.filter(row => row.comment_id != null).length, total: sourceRows.length }
    : null;
  const wipCount = Number(wipRows[0]?.n ?? 0);
  return {
    project,
    projectId: project,
    scoped: true,
    mode: projectMode.mode,
    modeEpoch: projectMode.modeEpoch,
    supervisorThreadId: projectMode.supervisorThreadId,
    rules,
    ticket: target,
    worktree,
    parent,
    blockedBy: blockerRows.map(refOfTicket),
    blocks: blockRows.map(refOfTicket),
    subTickets,
    verdicts,
    recentVerdicts: verdicts,
    comments,
    recentComments: comments,
    gateDiagnostics: {
      latest: latestDiagnostic,
      problem: latestDiagnostic?.problem ?? null,
      recorded: recordedDiagnostics,
      configured: gateConfig,
    },
    footprintCollisions,
    activeThreads,
    threads: activeThreads,
    handoff,
    wip: { count: wipCount, limit: rules.wipLimit, over: rules.wipLimit !== null && wipCount > rules.wipLimit },
  };
}

export const briefTicket = ticketBrief;
export const scopedBrief = ticketBrief;

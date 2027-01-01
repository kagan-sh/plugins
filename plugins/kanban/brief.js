// @ts-check
// One-call session briefing for a project supervisor: state, escalations and quiet ticks.
import { query } from "kagan/database";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as mode from "./mode.js";
import * as telemetry from "./telemetry.js";
import { attention } from "./model.js";
import { daysInStage } from "./rules.js";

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
  const threadById = new Map(liveThreads.map(thread => [String(thread.id), thread]));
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

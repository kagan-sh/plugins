// @ts-check
// Level-triggered deterministic board reconciler. Active only in auto mode when the project's
// board_rules.reconcile flag is on. Every side effect is mode-epoch fenced and recorded in the
// effect ledger under ticketId:windowId:step so replay is idempotent.
import { query, run } from "kagan/database";
import { settings, log as hostLog } from "kagan/host";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as handoff from "./handoff.js";
import * as handoffStore from "./store-handoff.js";
import * as gates from "./gates.js";
import * as effects from "./effects.js";
import * as mode from "./mode.js";
import * as busy from "./busy.js";
import * as telemetry from "./telemetry.js";
import * as supervisorWake from "./supervisor-wake.js";
import { onTicketChange } from "./ticket-changes.js";
import { collectWorktreeInfo } from "./worktree.js";
import * as github from "./github.js";
import { footprintOverlap } from "./rules.js";

export const RECONCILER_ACTOR = "reconciler";
const ACTIVE_HANDOFF = new Set(["requested", "collecting", "spawning", "verifying", "awaiting-archive"]);
// ACP threads stay `status === "active"` between turns, so status alone cannot say busy.
// Only lifecycle transitions and explicit failure/waiting states disqualify a turn boundary.
const BLOCKING_THREAD_STATUS = new Set(["starting", "stopping", "pending", "failed", "error", "waiting"]);
const ERROR_OUTCOMES = new Set(["error", "failed", "cancelled", "canceled", "aborted"]);
const NEEDS_OUTCOMES = new Set(["needs-input", "needs_input", "needsinput", "needs-human", "waiting", "paused", "interrupted"]);
const MAX_PASSES = 8;

const queues = new Map();

export function reconcilerActive(projectMode, rules) {
  return Boolean(projectMode?.mode === "auto" && rules?.reconcile === true);
}

function serialize(projectId, task) {
  const key = String(projectId);
  const previous = queues.get(key) ?? Promise.resolve();
  const running = previous.catch(() => {}).then(task);
  const tail = running.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return running;
}

export function resetReconciler() {
  queues.clear();
}

function hashText(value) {
  const text = String(value ?? "");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export function reconcileWindowId(ticket) {
  const raw = ticket?.rollover && typeof ticket.rollover === "object" && ticket.rollover.windowId
    ? String(ticket.rollover.windowId)
    : "";
  if (!raw) return "w0";
  const prefix = `${ticket.id}:`;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function effectIdFor(ticket, step) {
  return effects.effectId(ticket.id, reconcileWindowId(ticket), step);
}

async function runStep(ctx, ticket, step, kind, fn) {
  // Fence before claiming the effect so a stale epoch never writes into effect_ledger.
  await ctx.guard();
  return effects.runEffect({
    ticketId: ticket.id,
    projectId: ticket.projectId,
    windowId: reconcileWindowId(ticket),
    step,
    kind,
    modeEpoch: ctx.epoch,
  }, async () => {
    await ctx.guard();
    return fn();
  });
}

async function stageCycle(ticketId, stageName) {
  const rows = await query("SELECT COUNT(*) AS n FROM stage_history WHERE ticket_id = ? AND stage = ?", [ticketId, stageName]);
  return Number(rows[0]?.n ?? 0);
}

async function nextStageCycle(ticketId, stageName) {
  return (await stageCycle(ticketId, stageName)) + 1;
}

async function readRecordedFlight(ticket, step, kind) {
  return effects.readEffect(effectIdFor(ticket, step));
}

function admissionPrompt(ticket) {
  return `Work on ticket #${ticket.number} "${ticket.title}". Run \`kg kanban ticket show ${ticket.id}\` first, read the description and comments, implement the work, and run the relevant checks before requesting review.`;
}

function fixRoundPrompt(ticket, verdict, round) {
  const note = verdict.note ? String(verdict.note).trim() : "";
  const head = verdict.headSha ? ` at HEAD ${String(verdict.headSha).slice(0, 12)}` : "";
  return [
    `Fix round ${round} on ticket #${ticket.number} "${ticket.title}".`,
    `The reviewer requested changes${head}.`,
    note ? `Reviewer note:\n${note}` : "See the latest reviewer verdict and comments on the ticket.",
    `Run \`kg kanban ticket show ${ticket.id}\`, address the feedback, commit the changes, and run the checks before requesting review again.`,
  ].join("\n\n");
}

function reviewerPrompt(ticket) {
  return `Independently review ticket #${ticket.number} "${ticket.title}". Run \`kg kanban ticket show ${ticket.id}\` first. Check the work against the description and acceptance criteria, then record your verdict with \`kg kanban ticket verdict ${ticket.id} approve|request-changes|reject --sha <HEAD> --note "<summary>"\`.`;
}

async function verdictsFor(ticket) {
  const [rows, links] = await Promise.all([
    query("SELECT * FROM review_verdict WHERE ticket_id = ? ORDER BY id DESC LIMIT 20", [ticket.id]),
    handoffStore.ticketThreads(ticket.id),
  ]);
  const roles = new Map(links.map(link => [link.threadId, link.role]));
  const writers = new Set(links.filter(link => link.role === "writer").map(link => link.threadId));
  const independent = [];
  for (const row of rows) {
    const verdict = String(row.verdict ?? "").trim().toUpperCase();
    if (verdict !== "APPROVE" && verdict !== "REQUEST_CHANGES" && verdict !== "REJECT") continue;
    const threadId = row.thread_id == null ? null : String(row.thread_id);
    if (threadId && writers.has(threadId)) continue;
    if (threadId) {
      const role = roles.get(threadId) ?? null;
      if (role !== "reviewer" && role !== "supervisor") continue;
    }
    independent.push({
      id: Number(row.id),
      verdict,
      threadId,
      headSha: row.head_sha == null ? null : String(row.head_sha),
      note: row.note == null ? null : String(row.note),
      createdAt: Number(row.created_at),
    });
  }
  return independent;
}

async function verdictMatchesHead(ticket, verdict) {
  let info;
  try {
    info = await collectWorktreeInfo(ticket);
  } catch {
    return true;
  }
  if (info?.available && info?.headSha) return String(verdict.headSha ?? "") === String(info.headSha);
  return true;
}

async function verdictAlreadyApplied(ticket, verdictId) {
  const list = await effects.listEffects(ticket.id, "reconcile-fix");
  return list.some(effect => effect.status === "done" && Number(effect.result?.verdictId) === Number(verdictId));
}

async function activeHandoffInFlight(ticketId) {
  const job = await handoffStore.readHandoff(ticketId).catch(() => null);
  return job && ACTIVE_HANDOFF.has(job.status) ? job : null;
}

async function currentWriter(ticket) {
  const writerCycle = await stageCycle(ticket.id, "in-progress");
  const dispatched = await readRecordedFlight(ticket, `dispatch-writer:${writerCycle}`, "reconcile-dispatch");
  const threadIds = [];
  if (dispatched?.status === "done" && dispatched.result?.threadId) threadIds.push(String(dispatched.result.threadId));
  const links = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ? ORDER BY rowid DESC", [ticket.id]);
  for (const link of links) {
    if (String(link.role ?? "writer") !== "writer") continue;
    const threadId = String(link.thread_id);
    if (!threadIds.includes(threadId)) threadIds.push(threadId);
  }
  for (const threadId of threadIds) {
    const thread = await store.readThread(threadId).catch(() => null);
    if (thread && (thread.archivedAt === null || thread.archivedAt === undefined)) return { thread, writerCycle };
  }
  return { thread: null, writerCycle };
}

async function threadTurnQuiet(thread) {
  if (!thread) return false;
  if (thread.archivedAt !== null && thread.archivedAt !== undefined) return false;
  const status = String(thread.status ?? "").toLowerCase();
  if (BLOCKING_THREAD_STATUS.has(status)) return false;
  const threadId = String(thread.id);
  if (busy.isBusy(threadId)) return false;
  const record = await telemetry.getTelemetry(threadId).catch(() => null);
  if (!record) return false;
  if (!telemetry.atTurnBoundary(record)) return false;
  const outcome = String(record.lastOutcome ?? "").toLowerCase();
  if (record.lastError || ERROR_OUTCOMES.has(outcome) || NEEDS_OUTCOMES.has(outcome)) return false;
  const lastEvent = String(record.lastEvent ?? "").toLowerCase();
  if (lastEvent === "thread.waiting" || lastEvent === "thread.failed") return false;
  return record;
}

async function quietTerminal(thread, ticket) {
  const record = await threadTurnQuiet(thread);
  if (!record) return false;
  const ended = Number(record.lastTurnEndedAt ?? 0);
  if (ended <= 0) return false;
  const stageAt = Number(ticket?.stageAt ?? 0);
  if (ended < stageAt) return false;
  return true;
}

async function haltTicket(ctx, ticket, reason, key) {
  return runStep(ctx, ticket, `halt:${key}`, "reconcile-halt", async () => {
    const fresh = await store.ticketRow(ticket.id);
    if (fresh.blockedReason !== reason) {
      await run("UPDATE ticket SET blocked_reason = ?, updated_at = ? WHERE id = ?", [reason, Date.now(), ticket.id]);
      store.touch();
    }
    return { halted: true, reason };
  });
}

function exceptionReasonForBlocked(blockedReason) {
  if (/maximum fix rounds/i.test(String(blockedReason))) return "max-fix-rounds";
  if (/review rejected|\bREJECT\b/i.test(String(blockedReason))) return "reject";
  return "blocked";
}

function recordAction(summary, action) {
  summary.actions.push(action);
}

async function recordGateDiagnostic(ctx, ticket, transition, evaluated, extra, wake) {
  const problem = evaluated.problem ?? "Blocked by gates";
  const signature = hashText(`${transition}|${problem}|${extra.signature ?? ""}`);
  const step = `gate-fail:${signature}`;
  const result = await runStep(ctx, ticket, step, "reconcile-gate", async () => {
    const diagnostic = {
      transition,
      from: evaluated.from,
      to: evaluated.to,
      problem,
      checks: evaluated.checks.map(check => ({ ...check })),
      ...extra,
      recordedAt: Date.now(),
    };
    if (wake) {
      diagnostic.wake = await supervisorWake.wakeException(ticket.projectId, {
        ticketId: ticket.id,
        number: ticket.number,
        title: ticket.title,
        reason: extra.wakeReason ?? "gates",
        text: `Ticket #${ticket.number} ${ticket.title} needs judgment (${extra.wakeReason ?? "gates"}): ${problem}`,
      });
    }
    return diagnostic;
  });
  if (!result.skipped) {
    recordAction(ctx.summary, {
      type: wake ? "exception" : "gate-diagnostic",
      ticketId: ticket.id,
      number: ticket.number,
      step,
      effectId: result.effectId,
      problem,
    });
    if (wake) ctx.summary.exceptions.push({ ticketId: ticket.id, number: ticket.number, reason: extra.wakeReason ?? "gates", problem });
  }
  return result;
}

async function closePass(ctx) {
  if (settings().agentMoveToDone !== true) return false;
  let changed = false;
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'review' AND proposed = 0", [ctx.projectId]);
  for (const row of rows) {
    const ticket = store.ticket(row);
    if (ticket.pendingStage || ticket.blockedReason || ticket.budgetLimited) continue;
    if (await activeHandoffInFlight(ticket.id)) continue;
    const verdicts = await verdictsFor(ticket);
    const latest = verdicts[0] ?? null;
    // Only an APPROVE at the current HEAD clears review; a newer REJECT/REQUEST_CHANGES or a
    // still-pending review never evaluates or records close-gate diagnostics.
    if (!latest || latest.verdict !== "APPROVE") continue;
    if (!(await verdictMatchesHead(ticket, latest))) continue;
    const evaluated = await gates.evaluateTransition(ticket, "review", "done", { actorThreadId: RECONCILER_ACTOR, resolution: "done" });
    if (evaluated.blocked) {
      await recordGateDiagnostic(ctx, ticket, "review->done", evaluated, { signature: hashText(String(ticket.updatedAt ?? "")) }, false);
      continue;
    }
    const reviewCycle = await stageCycle(ticket.id, "review");
    let result;
    try {
      result = await runStep(ctx, ticket, `close:${reviewCycle}`, "reconcile-close", async () => {
        const fresh = await store.ticketRow(ticket.id);
        if (fresh.stage !== "review") return { skipped: true, stage: fresh.stage };
        if (settings().agentMoveToDone !== true) return { skipped: true, reason: "agent-move-to-done-off" };
        const moved = await store.moveTicket(fresh.id, "done", "done", { actorThreadId: RECONCILER_ACTOR });
        return { closed: true, stage: moved.stage, resolution: moved.resolution, reviewCycle };
      });
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      hostLog("warn", `Reconciler close failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (result.value?.closed && !result.skipped) {
      changed = true;
      ctx.summary.closed.push({ ticketId: ticket.id, number: ticket.number, step: `close:${reviewCycle}`, effectId: result.effectId });
      recordAction(ctx.summary, { type: "closed", ticketId: ticket.id, number: ticket.number, effectId: result.effectId });
    }
  }
  return changed;
}

async function haltForReviewVerdict(ctx, ticket, verdict, reason, key) {
  const result = await haltTicket(ctx, ticket, reason, key);
  if (!result.skipped) {
    ctx.summary.halted.push({ ticketId: ticket.id, number: ticket.number, verdict: verdict.verdict, reason });
    recordAction(ctx.summary, { type: "halted", ticketId: ticket.id, number: ticket.number, reason, effectId: result.effectId });
  }
}

async function liveReviewerFor(ticket) {
  const [links, verdicts] = await Promise.all([
    query("SELECT thread_id FROM ticket_thread WHERE ticket_id = ? AND role = 'reviewer' ORDER BY rowid DESC", [ticket.id]),
    query("SELECT DISTINCT thread_id FROM review_verdict WHERE ticket_id = ? AND thread_id IS NOT NULL", [ticket.id]),
  ]);
  // A reviewer that already delivered its verdict belongs to an earlier review cycle.
  const decided = new Set(verdicts.map(row => String(row.thread_id)));
  for (const link of links) {
    const threadId = String(link.thread_id);
    if (decided.has(threadId)) continue;
    const thread = await store.readThread(threadId).catch(() => null);
    if (thread && (thread.archivedAt === null || thread.archivedAt === undefined)) return thread;
  }
  return null;
}

async function dispatchReviewer(ctx, fresh, reviewCycle) {
  if (await liveReviewerFor(fresh)) return false;
  try {
    const dispatched = await runStep(ctx, fresh, `dispatch-reviewer:${reviewCycle}`, "reconcile-dispatch", async () => {
      const current = await store.ticketRow(fresh.id);
      if (current.stage !== "review") return { skipped: true, stage: current.stage };
      const existing = await liveReviewerFor(current);
      if (existing) return { threadId: String(existing.id), role: "reviewer", reviewCycle, attached: true };
      const thread = await handoff.startThread(current.id, { role: "reviewer", autoSend: true, prompt: reviewerPrompt(current) });
      return { threadId: String(thread.id), role: "reviewer", reviewCycle };
    });
    if (dispatched.value?.threadId && !dispatched.skipped && !dispatched.value.attached) {
      ctx.summary.dispatched.push({ ticketId: fresh.id, number: fresh.number, role: "reviewer", threadId: dispatched.value.threadId, effectId: dispatched.effectId });
      recordAction(ctx.summary, { type: "dispatch", ticketId: fresh.id, number: fresh.number, role: "reviewer", threadId: dispatched.value.threadId, effectId: dispatched.effectId });
      return true;
    }
  } catch (error) {
    if (error?.code === "mode_epoch_stale") throw error;
    hostLog("warn", `Reconciler reviewer dispatch failed for #${fresh.number}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return false;
}

async function retireQuietWriters(ctx, ticket, step) {
  const result = await runStep(ctx, ticket, step, "reconcile-retire", async () => {
    const fresh = await store.ticketRow(ticket.id);
    const links = await query("SELECT thread_id, role FROM ticket_thread WHERE ticket_id = ?", [fresh.id]);
    const retired = [];
    for (const link of links) {
      const role = link.role == null ? "writer" : String(link.role);
      if (role === "reviewer") continue;
      const threadId = String(link.thread_id);
      const thread = await store.readThread(threadId).catch(() => null);
      if (!thread || thread.archivedAt !== null && thread.archivedAt !== undefined) {
        await store.detach(threadId).catch(() => {});
        continue;
      }
      if (!(await threadTurnQuiet(thread))) continue;
      await threads.archive(threadId);
      await store.detach(threadId);
      retired.push(threadId);
    }
    return { retired };
  });
  if (!result.skipped && result.value?.retired?.length) {
    for (const threadId of result.value.retired) {
      ctx.summary.retired.push({ ticketId: ticket.id, number: ticket.number, threadId, effectId: result.effectId });
      recordAction(ctx.summary, { type: "retired", ticketId: ticket.id, number: ticket.number, threadId, effectId: result.effectId });
    }
  }
  return result;
}

async function fixPass(ctx) {
  let changed = false;
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'review' AND proposed = 0", [ctx.projectId]);
  for (const row of rows) {
    const ticket = store.ticket(row);
    if (ticket.pendingStage || ticket.blockedReason || ticket.budgetLimited) continue;
    if (await activeHandoffInFlight(ticket.id)) continue;
    const verdicts = await verdictsFor(ticket);
    const latest = verdicts[0] ?? null;
    if (!latest) continue;
    if (latest.verdict === "REJECT") {
      await haltForReviewVerdict(ctx, ticket, latest, `Needs you: review rejected${latest.note ? `: ${latest.note}` : ""}`, `reject:${latest.id}`);
      continue;
    }
    if (latest.verdict !== "REQUEST_CHANGES") continue;
    if (!(await verdictMatchesHead(ticket, latest))) continue;
    if (await verdictAlreadyApplied(ticket, latest.id)) continue;
    if (ticket.fixRounds >= ticket.maxFixRounds) {
      await haltForReviewVerdict(ctx, ticket, latest, `Needs you: maximum fix rounds (${ticket.maxFixRounds}) reached`, `max-fix-rounds:${latest.id}`);
      continue;
    }
    const round = ticket.fixRounds + 1;
    const targetWriterCycle = await nextStageCycle(ticket.id, "in-progress");
    const prompt = fixRoundPrompt(ticket, latest, round);
    let move;
    try {
      move = await runStep(ctx, ticket, `fix-round:${round}`, "reconcile-fix", async () => {
        const fresh = await store.ticketRow(ticket.id);
        if (fresh.stage !== "review") return { skipped: true, stage: fresh.stage };
        const moved = await store.moveTicket(fresh.id, "in-progress", "done", { actorThreadId: latest.threadId ?? RECONCILER_ACTOR });
        return { moved: true, stage: moved.stage, fixRounds: moved.fixRounds, verdictId: latest.id, note: latest.note ?? null, headSha: latest.headSha ?? null, round, prompt };
      });
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      if (error?.blocked) {
        const reason = /^Needs you:/.test(String(error.message)) ? String(error.message) : "";
        if (reason) await haltForReviewVerdict(ctx, ticket, latest, reason, `max-fix-rounds:${latest.id}`);
        continue;
      }
      hostLog("warn", `Reconciler fix round failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (move.value?.skipped) continue;
    if (move.skipped || !move.value?.moved) continue;
    changed = true;
    ctx.summary.fixes.push({ ticketId: ticket.id, number: ticket.number, round, step: `fix-round:${round}`, effectId: move.effectId, verdictId: latest.id });
    recordAction(ctx.summary, { type: "fix-round", ticketId: ticket.id, number: ticket.number, round, effectId: move.effectId });
    const fresh = await store.ticketRow(ticket.id);
    if (fresh.stage !== "in-progress") continue;
    try {
      await retireQuietWriters(ctx, fresh, `retire-writer:${targetWriterCycle}`);
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      hostLog("warn", `Reconciler writer retirement failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (await store.activeWriterConflict(fresh.id).catch(() => null)) continue;
    try {
      const dispatched = await runStep(ctx, fresh, `dispatch-writer:${targetWriterCycle}`, "reconcile-dispatch", async () => {
        const current = await store.ticketRow(fresh.id);
        if (current.stage !== "in-progress") return { skipped: true, stage: current.stage };
        if (await store.activeWriterConflict(current.id).catch(() => null)) return { skipped: true, reason: "active-writer" };
        const thread = await handoff.startThread(current.id, { role: "writer", autoSend: true, prompt });
        return { threadId: String(thread.id), role: "writer", round, verdictId: latest.id };
      });
      if (dispatched.value?.threadId && !dispatched.skipped) {
        ctx.summary.dispatched.push({ ticketId: fresh.id, number: fresh.number, role: "writer", threadId: dispatched.value.threadId, round, effectId: dispatched.effectId });
        recordAction(ctx.summary, { type: "dispatch", ticketId: fresh.id, number: fresh.number, role: "writer", threadId: dispatched.value.threadId, effectId: dispatched.effectId });
      }
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      hostLog("warn", `Reconciler writer dispatch failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return changed;
}

async function recoverDispatch(ctx, ticket, writerCycle) {
  const dispatched = await readRecordedFlight(ticket, `dispatch-writer:${writerCycle}`, "reconcile-dispatch");
  if (dispatched?.status === "done") return false;
  const admitted = await readRecordedFlight(ticket, `admit:${writerCycle}`, "reconcile-admit");
  const fixed = ticket.fixRounds > 0 ? await readRecordedFlight(ticket, `fix-round:${ticket.fixRounds}`, "reconcile-fix") : null;
  const owned = admitted?.status === "done" || fixed?.status === "done";
  if (!owned) return false;
  if (await store.activeWriterConflict(ticket.id).catch(() => null)) {
    try {
      await retireQuietWriters(ctx, ticket, `retire-writer:${writerCycle}`);
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      hostLog("warn", `Reconciler writer retirement failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (await store.activeWriterConflict(ticket.id).catch(() => null)) return false;
  }
  const prompt = (fixed?.status === "done" && fixed.result?.prompt) || (admitted?.status === "done" && admitted.result?.prompt) || admissionPrompt(ticket);
  try {
    const result = await runStep(ctx, ticket, `dispatch-writer:${writerCycle}`, "reconcile-dispatch", async () => {
      const fresh = await store.ticketRow(ticket.id);
      if (fresh.stage !== "in-progress") return { skipped: true, stage: fresh.stage };
      if (await store.activeWriterConflict(fresh.id).catch(() => null)) return { skipped: true, reason: "active-writer" };
      const thread = await handoff.startThread(fresh.id, { role: "writer", autoSend: true, prompt });
      return { threadId: String(thread.id), role: "writer", cycle: writerCycle };
    });
    if (result.value?.threadId && !result.skipped) {
      ctx.summary.dispatched.push({ ticketId: ticket.id, number: ticket.number, role: "writer", threadId: result.value.threadId, effectId: result.effectId });
      recordAction(ctx.summary, { type: "dispatch", ticketId: ticket.id, number: ticket.number, role: "writer", threadId: result.value.threadId, effectId: result.effectId });
      return true;
    }
  } catch (error) {
    if (error?.code === "mode_epoch_stale") throw error;
    hostLog("warn", `Reconciler writer recovery failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return false;
}

async function inProgressPass(ctx) {
  let changed = false;
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'in-progress' AND proposed = 0", [ctx.projectId]);
  for (const row of rows) {
    const ticket = store.ticket(row);
    if (ticket.pendingStage || ticket.blockedReason || ticket.budgetLimited) continue;
    const activeHandoff = await activeHandoffInFlight(ticket.id);
    if (activeHandoff) continue;
    const writerCycle = await stageCycle(ticket.id, "in-progress");
    if (await recoverDispatch(ctx, ticket, writerCycle)) {
      changed = true;
      continue;
    }
    const { thread: writer } = await currentWriter(ticket);
    if (!writer) continue;
    if (!(await quietTerminal(writer, ticket))) continue;
    if (ticket.prNumber == null) {
      const prNumber = await github.autolinkTicket(ticket);
      if (prNumber != null) ticket.prNumber = prNumber;
    }
    const evaluated = await gates.evaluateTransition(ticket, "in-progress", "review", { actorThreadId: String(writer.id) });
    if (evaluated.blocked) {
      const record = await telemetry.getTelemetry(String(writer.id)).catch(() => null);
      const signature = `${writer.id}:${record?.lastTurnEndedAt ?? record?.lastAssistantSeq ?? record?.updatedAt ?? 0}`;
      await recordGateDiagnostic(ctx, ticket, "in-progress->review", evaluated, {
        signature,
        writerThreadId: String(writer.id),
        wakeReason: "gates",
      }, true);
      continue;
    }
    const reviewCycle = await nextStageCycle(ticket.id, "review");
    let move;
    try {
      move = await runStep(ctx, ticket, `to-review:${reviewCycle}`, "reconcile-transition", async () => {
        const fresh = await store.ticketRow(ticket.id);
        if (fresh.stage !== "in-progress") return { skipped: true, stage: fresh.stage };
        if (await activeHandoffInFlight(fresh.id)) return { skipped: true, reason: "handoff-in-flight" };
        const moved = await store.moveTicket(fresh.id, "review", "done", { actorThreadId: String(writer.id) });
        return { moved: true, stage: moved.stage, reviewCycle, writerThreadId: String(writer.id) };
      });
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      if (error?.blocked) {
        await recordGateDiagnostic(ctx, ticket, "in-progress->review", {
          from: "in-progress", to: "review", blocked: true, problem: error.message,
          checks: Array.isArray(error.checks) ? error.checks : [],
        }, { signature: `move:${hashText(error.message)}`, writerThreadId: String(writer.id), wakeReason: "gates" }, true);
        continue;
      }
      hostLog("warn", `Reconciler in-progress->review failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (move.value?.skipped) continue;
    if (!move.skipped && move.value?.moved) {
      changed = true;
      ctx.summary.movedToReview.push({ ticketId: ticket.id, number: ticket.number, step: `to-review:${reviewCycle}`, effectId: move.effectId });
      recordAction(ctx.summary, { type: "moved-review", ticketId: ticket.id, number: ticket.number, effectId: move.effectId });
    }
    const fresh = await store.ticketRow(ticket.id);
    if (fresh.stage !== "review") continue;
    if (await dispatchReviewer(ctx, fresh, reviewCycle)) changed = true;
  }
  return changed;
}

async function reviewerPass(ctx) {
  let changed = false;
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'review' AND proposed = 0", [ctx.projectId]);
  for (const row of rows) {
    const ticket = store.ticket(row);
    if (ticket.pendingStage || ticket.blockedReason || ticket.budgetLimited) continue;
    if (await activeHandoffInFlight(ticket.id)) continue;
    if (await liveReviewerFor(ticket)) continue;
    const verdicts = await verdictsFor(ticket);
    const latest = verdicts[0] ?? null;
    if (latest?.verdict === "REJECT") continue;
    if (latest?.verdict === "APPROVE" && await verdictMatchesHead(ticket, latest)) continue;
    const reviewCycle = await stageCycle(ticket.id, "review");
    if (reviewCycle <= 0) continue;
    const existing = await readRecordedFlight(ticket, `dispatch-reviewer:${reviewCycle}`, "reconcile-dispatch");
    if (existing?.status === "done") continue;
    if (await dispatchReviewer(ctx, ticket, reviewCycle)) changed = true;
  }
  return changed;
}

async function admissionPass(ctx) {
  let changed = false;
  const totalRows = await query("SELECT COUNT(*) AS n FROM ticket WHERE project_id = ? AND stage = 'in-progress'", [ctx.projectId]);
  let wipCount = Number(totalRows[0]?.n ?? 0);
  if (ctx.rules.wipLimit !== null && wipCount >= ctx.rules.wipLimit) return false;
  const activeRows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage = 'in-progress' AND footprints_json IS NOT NULL AND footprints_json != ''", [ctx.projectId]);
  const claims = activeRows.map(row => {
    const t = store.ticket(row);
    return { ticketId: t.id, number: t.number, footprints: t.footprints };
  }).filter(claim => claim.footprints.length);
  const rows = await query(
    "SELECT * FROM ticket WHERE project_id = ? AND stage = 'backlog' AND proposed = 0 AND pending_stage IS NULL AND blocked_reason IS NULL AND budget_limited = 0 ORDER BY COALESCE(rank, 1000000000), number",
    [ctx.projectId],
  );
  for (const row of rows) {
    if (ctx.rules.wipLimit !== null && wipCount >= ctx.rules.wipLimit) break;
    const ticket = store.ticket(row);
    const blockers = await query("SELECT COUNT(*) AS n FROM ticket_block b JOIN ticket t ON t.id = b.blocker_id WHERE b.blocked_id = ? AND t.stage != 'done'", [ticket.id]);
    if (Number(blockers[0]?.n ?? 0) > 0) {
      ctx.summary.skipped.push({ ticketId: ticket.id, number: ticket.number, reason: "blocked" });
      continue;
    }
    const evaluated = await gates.evaluateTransition(ticket, "backlog", "in-progress", { actorThreadId: RECONCILER_ACTOR });
    if (evaluated.blocked) {
      ctx.summary.skipped.push({ ticketId: ticket.id, number: ticket.number, reason: "gate", problem: evaluated.problem });
      continue;
    }
    if (ticket.footprints.length) {
      const collisions = claims
        .map(claim => ({ claim, overlap: footprintOverlap(ticket.footprints, claim.footprints) }))
        .filter(item => item.overlap.length > 0);
      if (collisions.length) {
        ctx.summary.skipped.push({
          ticketId: ticket.id, number: ticket.number, reason: "footprint-conflict",
          with: collisions.map(item => ({ ticketId: item.claim.ticketId, number: item.claim.number, overlap: item.overlap })),
        });
        continue;
      }
    }
    const inProgressCycle = await nextStageCycle(ticket.id, "in-progress");
    const prompt = admissionPrompt(ticket);
    let move;
    try {
      move = await runStep(ctx, ticket, `admit:${inProgressCycle}`, "reconcile-admit", async () => {
        const fresh = await store.ticketRow(ticket.id);
        if (fresh.stage !== "backlog") return { skipped: true, stage: fresh.stage };
        if (fresh.blockedReason || fresh.budgetLimited) return { skipped: true, reason: "blocked" };
        const moved = await store.moveTicket(fresh.id, "in-progress", "done", { actorThreadId: RECONCILER_ACTOR });
        return { admitted: true, stage: moved.stage, inProgressCycle, prompt };
      });
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      if (error?.blocked) {
        ctx.summary.skipped.push({ ticketId: ticket.id, number: ticket.number, reason: "gate", problem: error.message });
        continue;
      }
      hostLog("warn", `Reconciler admission failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (move.value?.skipped) continue;
    if (move.skipped || !move.value?.admitted) continue;
    changed = true;
    wipCount += 1;
    if (ticket.footprints.length) claims.push({ ticketId: ticket.id, number: ticket.number, footprints: ticket.footprints });
    ctx.summary.admitted.push({ ticketId: ticket.id, number: ticket.number, step: `admit:${inProgressCycle}`, effectId: move.effectId });
    recordAction(ctx.summary, { type: "admitted", ticketId: ticket.id, number: ticket.number, effectId: move.effectId });
    const fresh = await store.ticketRow(ticket.id);
    if (fresh.stage !== "in-progress") continue;
    try {
      const dispatched = await runStep(ctx, fresh, `dispatch-writer:${inProgressCycle}`, "reconcile-dispatch", async () => {
        const current = await store.ticketRow(fresh.id);
        if (current.stage !== "in-progress") return { skipped: true, stage: current.stage };
        if (await store.activeWriterConflict(current.id).catch(() => null)) return { skipped: true, reason: "active-writer" };
        const thread = await handoff.startThread(current.id, { role: "writer", autoSend: true, prompt });
        return { threadId: String(thread.id), role: "writer", cycle: inProgressCycle };
      });
      if (dispatched.value?.threadId && !dispatched.skipped) {
        ctx.summary.dispatched.push({ ticketId: fresh.id, number: fresh.number, role: "writer", threadId: dispatched.value.threadId, effectId: dispatched.effectId });
        recordAction(ctx.summary, { type: "dispatch", ticketId: fresh.id, number: fresh.number, role: "writer", threadId: dispatched.value.threadId, effectId: dispatched.effectId });
      }
    } catch (error) {
      if (error?.code === "mode_epoch_stale") throw error;
      hostLog("warn", `Reconciler writer dispatch failed for #${ticket.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return changed;
}

async function exceptionPass(ctx) {
  const rows = await query("SELECT * FROM ticket WHERE project_id = ? AND stage != 'done'", [ctx.projectId]);
  for (const row of rows) {
    const ticket = store.ticket(row);
    if (ticket.blockedReason) {
      const reason = exceptionReasonForBlocked(ticket.blockedReason);
      const problem = String(ticket.blockedReason);
      const step = `exception:${reason}:${hashText(problem)}`;
      const result = await runStep(ctx, ticket, step, "reconcile-exception", async () => {
        const wake = await supervisorWake.wakeException(ticket.projectId, {
          ticketId: ticket.id,
          number: ticket.number,
          title: ticket.title,
          reason,
          text: `Ticket #${ticket.number} ${ticket.title} needs judgment (${reason}): ${problem}`,
        });
        return { reason, problem, wake };
      });
      if (!result.skipped) {
        ctx.summary.exceptions.push({ ticketId: ticket.id, number: ticket.number, reason, problem });
        recordAction(ctx.summary, { type: "exception", ticketId: ticket.id, number: ticket.number, reason, effectId: result.effectId });
      }
      continue;
    }
    if (ticket.budgetLimited) {
      const step = "exception:budget";
      const result = await runStep(ctx, ticket, step, "reconcile-exception", async () => {
        const wake = await supervisorWake.wakeException(ticket.projectId, {
          ticketId: ticket.id,
          number: ticket.number,
          title: ticket.title,
          reason: "budget",
          text: `Ticket #${ticket.number} ${ticket.title} needs judgment (budget): token budget exhausted`,
        });
        return { reason: "budget", wake };
      });
      if (!result.skipped) {
        ctx.summary.exceptions.push({ ticketId: ticket.id, number: ticket.number, reason: "budget" });
        recordAction(ctx.summary, { type: "exception", ticketId: ticket.id, number: ticket.number, reason: "budget", effectId: result.effectId });
      }
      continue;
    }
    const job = await handoffStore.readHandoff(ticket.id).catch(() => null);
    if (job && (job.status === "failed" || job.status === "awaiting-archive")) {
      const reason = `handoff-${job.status}`;
      const problem = `handoff ${job.status}${job.error ? `: ${job.error}` : ""}`;
      const step = `exception:${reason}:${hashText(problem)}`;
      const result = await runStep(ctx, ticket, step, "reconcile-exception", async () => {
        const wake = await supervisorWake.wakeException(ticket.projectId, {
          ticketId: ticket.id,
          number: ticket.number,
          title: ticket.title,
          reason,
          text: `Ticket #${ticket.number} ${ticket.title} needs judgment (${reason}): ${problem}`,
        });
        return { reason, problem, wake };
      });
      if (!result.skipped) {
        ctx.summary.exceptions.push({ ticketId: ticket.id, number: ticket.number, reason, problem });
        recordAction(ctx.summary, { type: "exception", ticketId: ticket.id, number: ticket.number, reason, effectId: result.effectId });
      }
    }
  }
}

async function runLoop(projectId, epoch, rules, projectMode) {
  const summary = {
    actions: [], admitted: [], movedToReview: [], fixes: [], closed: [], dispatched: [], halted: [], retired: [], exceptions: [], skipped: [],
  };
  const ctx = {
    projectId,
    epoch,
    rules,
    summary,
    async guard() {
      const [currentMode, currentRules] = await Promise.all([mode.getMode(projectId), store.boardRules(projectId)]);
      if (Number(currentMode.modeEpoch) !== Number(epoch) || !reconcilerActive(currentMode, currentRules)) {
        throw Object.assign(new Error(`Mode changed since this action was queued (epoch ${epoch} -> ${currentMode.modeEpoch})`), { code: "mode_epoch_stale" });
      }
      return currentMode;
    },
  };
  try {
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      let changed = false;
      if (await fixPass(ctx)) changed = true;
      if (await closePass(ctx)) changed = true;
      if (await reviewerPass(ctx)) changed = true;
      if (await inProgressPass(ctx)) changed = true;
      if (await admissionPass(ctx)) changed = true;
      await exceptionPass(ctx);
      if (!changed) break;
    }
  } catch (error) {
    if (error?.code === "mode_epoch_stale") {
      return { refused: true, staleEpoch: true, reason: error.message, projectMode, ...summary };
    }
    throw error;
  }
  return { refused: false, projectMode, ...summary };
}

async function reconcileProjectInner(projectId, options = {}) {
  await store.ready();
  const [projectMode, rules] = await Promise.all([mode.getMode(projectId), store.boardRules(projectId)]);
  if (options.modeEpoch !== undefined && Number(options.modeEpoch) !== projectMode.modeEpoch) {
    return {
      active: reconcilerActive(projectMode, rules),
      refused: true,
      staleEpoch: true,
      reason: `Mode changed since this action was queued (epoch ${options.modeEpoch} -> ${projectMode.modeEpoch})`,
      projectId,
      modeEpoch: Number(options.modeEpoch),
    };
  }
  if (!reconcilerActive(projectMode, rules)) {
    return {
      active: false,
      skipped: true,
      reason: projectMode.mode !== "auto" ? `mode-${projectMode.mode}` : "reconcile-off",
      projectId,
    };
  }
  const capturedEpoch = options.modeEpoch === undefined ? projectMode.modeEpoch : Number(options.modeEpoch);
  const queued = await mode.runQueuedAction(projectId, capturedEpoch, async (modeNow) => {
    if (!reconcilerActive(modeNow, rules)) return { skipped: true, reason: "inactive" };
    return runLoop(projectId, capturedEpoch, rules, modeNow);
  });
  if (queued.refused) {
    return { active: true, refused: true, staleEpoch: true, reason: queued.reason, projectId, modeEpoch: capturedEpoch };
  }
  const value = queued.value ?? {};
  const actions = value.actions ?? [];
  return {
    active: true,
    projectId,
    modeEpoch: capturedEpoch,
    ...value,
    changed: actions.length > 0,
  };
}

/** Level-triggered reconciliation for one project. Off unless auto mode and reconcile rule are both on. */
export function reconcileProject(projectId, options = {}) {
  if (!projectId) return Promise.resolve({ active: false, skipped: true, reason: "no-project" });
  return serialize(String(projectId), () => reconcileProjectInner(String(projectId), options));
}

export const reconcile = reconcileProject;

export async function reconcileForThread(threadId, options = {}) {
  const ticket = await store.ticketOfThread(threadId).catch(() => null);
  if (!ticket) return { active: false, skipped: true, reason: "not-attached" };
  return reconcileProject(ticket.projectId, options);
}

export const reconcileBoard = reconcileProject;

onTicketChange((change) => {
  const projectId = change?.projectId ? String(change.projectId) : null;
  if (!projectId) return;
  void reconcileProject(projectId).catch((error) => hostLog("debug", `Reconcile after ticket change failed for ${projectId}: ${error}`));
});

// @ts-check
// 3-tier context rollover, turn-boundary guard, rollover cap and token budget wrap-up.
import { run } from "kagan/database";
import * as threads from "kagan/threads";
import * as store from "./store.js";
import * as handoff from "./handoff.js";
import * as handoffStore from "./store-handoff.js";
import * as telemetry from "./telemetry.js";
import * as mode from "./mode.js";
import * as effects from "./effects.js";

export const WRAP_UP_PROMPT = `The ticket's token budget is exhausted. Do not start new work. Stop at an atomic step, cancel any nested subagents, and do not push or open a pull request unless already asked. If there are uncommitted edits, commit them as one wip: commit and note any red checks. Then reply with a ## Handoff (Goal, Completed, Verified, Decisions, Next, Blocked) so the next thread can finish.`;

/** Sends at most one graceful wrap-up turn per ticket window, tracked in effect_ledger. */
export async function sendBudgetWrapUp(ticketId, threadId, options = {}) {
  const ticket = await store.ticketRow(ticketId);
  const windowId = options.windowId ?? ticket.rollover?.windowId ?? "w0";
  const step = "wrap-up";
  const existing = await effects.readEffect(effects.effectId(ticketId, windowId, step));
  if (existing) return { sent: false, already: true, effect: existing };
  try {
    const result = await effects.runEffect({
      ticketId, projectId: ticket.projectId, windowId, step, kind: "wrap-up", modeEpoch: options.modeEpoch ?? null,
    }, async () => {
      if (typeof threads.sendIfIdle === "function") {
        const sent = await threads.sendIfIdle(threadId, WRAP_UP_PROMPT, { queueIfBusy: true });
        await telemetry.markPromptInjected(threadId, { ticketId, projectId: ticket.projectId });
        return { sent: Boolean(sent?.sent), queued: Boolean(sent?.queued), threadId };
      }
      await threads.send(threadId, WRAP_UP_PROMPT);
      await telemetry.markPromptInjected(threadId, { ticketId, projectId: ticket.projectId });
      return { sent: true, queued: false, threadId };
    });
    return { ...result.value, effectId: result.effectId };
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function haltAtCap(ticket, reason) {
  const message = `Needs you: ${reason}`;
  await run("UPDATE ticket SET blocked_reason = ?, updated_at = ? WHERE id = ?", [message, Date.now(), ticket.id]);
  store.touch();
  return message;
}

/**
 * Evaluates thresholds for a thread after a usage or turn event. Returns what it decided.
 * Auto-handoff only runs at a turn boundary and through the ModeGate epoch check.
 */
export async function evaluateRollover(ticketId, threadId, options = {}) {
  let ticket;
  try { ticket = await store.ticketRow(ticketId); } catch { return null; }
  if (ticket.proposed || ticket.stage === "done") return null;
  const liveThread = await store.readThread(threadId).catch(() => null);
  if (!liveThread || liveThread.archivedAt !== null) return null;
  const record = await telemetry.getTelemetry(threadId);
  if (!record || record.contextSize <= 0) return null;
  const projectRules = await store.boardRules(ticket.projectId);
  const role = await telemetry.rolloverRole(threadId, ticket);
  const config = telemetry.resolveRolloverConfig(projectRules, role);
  const ratio = telemetry.contextRatio(record.usedTokens, record.contextSize, config);
  const budgetExhausted = ticket.budgetLimited || (ticket.budgetTokens != null && ticket.budgetTokens > 0 && ticket.tokensUsed >= ticket.budgetTokens);
  if (budgetExhausted) {
    if (!ticket.budgetLimited) await run("UPDATE ticket SET budget_limited = 1, updated_at = ? WHERE id = ?", [Date.now(), ticket.id]);
    const currentMode = await mode.getMode(ticket.projectId);
    if (!mode.modeAllows(currentMode.mode, "wrap-up")) {
      return { action: "manual-mode", ratio, role, config, mode: currentMode.mode };
    }
    const captured = currentMode.modeEpoch;
    const queued = await mode.runQueuedAction(ticket.projectId, captured, async () => {
      const wrap = await sendBudgetWrapUp(ticket.id, threadId, { modeEpoch: captured });
      return wrap;
    });
    if (queued.refused) return { action: "stale-epoch", ratio, role, config, reason: queued.reason };
    return { action: "budget-wrap-up", ratio, role, config, ...(queued.value ?? {}) };
  }
  if (ticket.blockedReason) return { action: "blocked", ratio, role, config, reason: ticket.blockedReason };
  if (!telemetry.atTurnBoundary(record)) return { action: "wait-turn-boundary", ratio, role, config };
  if (ratio < config.handoffWarnRatio) return { action: "none", ratio, role, config };
  if (ratio < config.handoffTurnEndRatio) {
    return { action: "warn", ratio, role, config, warning: `Context at ${Math.round(ratio * 100)}% (warn threshold ${Math.round(config.handoffWarnRatio * 100)}%)` };
  }
  const activeHandoff = await handoffStore.readHandoff(ticket.id);
  if (activeHandoff && ["requested", "collecting", "spawning", "verifying", "awaiting-archive"].includes(activeHandoff.status)) {
    return { action: "handoff-in-progress", ratio, role, config, status: activeHandoff.status };
  }
  if (ticket.handoffRollovers >= ticket.maxHandoffRollovers) {
    const reason = await haltAtCap(ticket, `handoff rollover limit (${ticket.maxHandoffRollovers}) reached`);
    return { action: "cap", ratio, role, config, reason };
  }
  const projectMode = await mode.getMode(ticket.projectId);
  if (!mode.modeAllows(projectMode.mode, "rollover")) {
    return { action: "mode-refused", ratio, role, config, mode: projectMode.mode };
  }
  const capturedEpoch = projectMode.modeEpoch;
  const links = await handoffStore.ticketThreads(ticket.id);
  const source = links.find(link => link.threadId === threadId);
  const persona = source?.persona ?? null;
  const reason = ratio >= config.handoffHardRatio ? "hard" : "turn-end";
  let queued;
  try {
    queued = await mode.runQueuedAction(ticket.projectId, capturedEpoch, async () => handoff.startHandoff(ticket.id, {
      auto: true,
      sourceThreadIds: [threadId],
      persona,
      ...(source?.role ? { role: source.role } : {}),
      prompt: "",
      reason,
      modeEpoch: capturedEpoch,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/rollover limit|budget exhausted/.test(message)) return { action: "halted", ratio, role, config, reason: message };
    return { action: "failed", ratio, role, config, reason: message };
  }
  if (queued.refused) return { action: "stale-epoch", ratio, role, config, reason: queued.reason };
  return { action: "rollover", ratio, role, config, trigger: reason };
}

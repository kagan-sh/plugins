// @ts-check
// 3-tier context rollover, turn-boundary guard, rollover cap and token budget wrap-up.
import { run } from "kagan/database";
import * as threads from "kagan/threads";
import { log as hostLog } from "kagan/host";
import * as store from "./store.js";
import * as handoff from "./handoff.js";
import * as handoffStore from "./store-handoff.js";
import * as telemetry from "./telemetry.js";
import * as mode from "./mode.js";
import * as effects from "./effects.js";
import * as queueForward from "./queue-forward.js";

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

/** Deterministic scope and window for a supervisor rollover, keyed by its source thread. */
export function supervisorRolloverKey(projectId, sourceThreadId) {
  return {
    scope: `supervisor:${projectId}`,
    windowId: String(sourceThreadId),
  };
}

async function reparentSupervisorChildren(projectId, sourceThreadId, nextId, key, modeEpoch) {
  if (typeof threads.reparent !== "function" || typeof threads.list !== "function") return [];
  const live = await threads.list({ projectId, archived: false }).catch(() => []);
  const children = (Array.isArray(live) ? live : []).filter(thread =>
    String(thread.parentThreadId ?? "") === String(sourceThreadId)
    && String(thread.id) !== String(nextId)
    && thread.archivedAt === null);
  const reparented = [];
  for (const child of children) {
    const step = `reparent:${child.id}`;
    const effect = await effects.runEffect({
      ticketId: null,
      projectId,
      windowId: key.windowId,
      step,
      kind: "reparent",
      modeEpoch,
      effectId: effects.effectId(key.scope, key.windowId, step),
    }, async () => {
      await threads.reparent(String(child.id), nextId);
      return { childId: String(child.id), parentId: nextId };
    });
    reparented.push(effect.value ?? { childId: String(child.id), parentId: nextId });
  }
  return reparented;
}

async function executeSupervisorRollover(projectId, sourceThreadId, context) {
  const { scope, windowId } = supervisorRolloverKey(projectId, sourceThreadId);
  const modeEpoch = Number(context.modeEpoch);
  const effectInput = (step, kind = "supervisor-rollover") => ({
    ticketId: null,
    projectId,
    windowId,
    step,
    kind,
    modeEpoch,
    scope,
  });
  const spawnKey = effects.effectId(scope, windowId, "spawn");
  const existingSpawn = await effects.readEffect(spawnKey);
  let nextId = existingSpawn?.status === "done" && existingSpawn.result?.threadId
    ? String(existingSpawn.result.threadId)
    : null;
  let prompt = existingSpawn?.status === "done" && typeof existingSpawn.result?.prompt === "string"
    ? existingSpawn.result.prompt
    : null;
  if (!nextId || !prompt) {
    const handoffText = await handoff.collectSupervisorHandoff(sourceThreadId, {
      projectId,
      usedTokens: context.record?.usedTokens ?? 0,
      contextSize: context.record?.contextSize ?? 0,
      ratio: context.ratio ?? 0,
      mode: context.mode?.mode ?? null,
      lastAssistantText: context.record?.lastAssistantText ?? null,
    });
    prompt = handoff.supervisorPrompt(projectId, handoffText, { previousThreadId: sourceThreadId });
  }

  const spawnEffect = await effects.runEffect({
    ...effectInput("spawn"),
    effectId: spawnKey,
  }, async () => {
    const current = await mode.getMode(projectId);
    if (Number(current.modeEpoch) !== modeEpoch) {
      throw new Error(`Mode changed since this action was queued (epoch ${modeEpoch} -> ${current.modeEpoch})`);
    }
    const thread = await handoff.spawnSupervisorThread(projectId, { sourceThreadId, prompt });
    return { threadId: String(thread.id), prompt };
  });
  nextId = String(spawnEffect.value?.threadId ?? nextId);
  if (!nextId || nextId === "undefined" || nextId === "null") throw new Error("Supervisor successor was not spawned");
  prompt = spawnEffect.value?.prompt ?? prompt;

  const reparented = await reparentSupervisorChildren(projectId, sourceThreadId, nextId, { scope, windowId }, modeEpoch);

  const switchEffect = await effects.runEffect({
    ...effectInput("switch", "supervisor-switch"),
    effectId: effects.effectId(scope, windowId, "switch"),
  }, async () => {
    const current = await mode.getMode(projectId);
    if (String(current.supervisorThreadId ?? "") === String(nextId)) {
      return { supervisorThreadId: nextId, modeEpoch: current.modeEpoch, already: true };
    }
    if (String(current.supervisorThreadId ?? "") !== String(sourceThreadId)) {
      throw new Error(`Supervisor changed for project ${projectId}: expected ${sourceThreadId}, found ${current.supervisorThreadId ?? "none"}`);
    }
    const updated = await mode.replaceSupervisor(projectId, sourceThreadId, nextId, {
      expectedEpoch: modeEpoch,
      reason: `Supervisor context rollover${context.trigger ? ` (${context.trigger})` : ""} from ${sourceThreadId}`,
      actorThreadId: sourceThreadId,
    });
    return { supervisorThreadId: nextId, modeEpoch: updated.modeEpoch, previousThreadId: sourceThreadId };
  });
  const settledEpoch = Number(switchEffect.value?.modeEpoch ?? modeEpoch);

  const promptEffect = await effects.runEffect({
    ...effectInput(`prompt:${nextId}`, "supervisor-settle"),
    effectId: effects.effectId(scope, windowId, `prompt:${nextId}`),
  }, async () => {
    const current = await mode.getMode(projectId);
    if (Number(current.modeEpoch) !== settledEpoch) {
      throw new Error(`Mode changed since this action was queued (epoch ${settledEpoch} -> ${current.modeEpoch})`);
    }
    if (String(current.supervisorThreadId ?? "") !== String(nextId)) {
      throw new Error(`Supervisor changed for project ${projectId}: expected ${nextId}, found ${current.supervisorThreadId ?? "none"}`);
    }
    const next = await store.readThread(nextId);
    if (!next || next.archivedAt !== null) throw new Error(`Supervisor successor ${nextId} is not available`);
    await handoff.settleSupervisorThread(next, {
      projectId,
      prompt,
      autoSend: context.autoSend === true,
    });
    return { threadId: nextId, autoSend: context.autoSend === true };
  });

  let archived = false;
  let archiveWarning = null;
  let forwardedQueue = null;
  try {
    forwardedQueue = await queueForward.forwardQueuedMessages({
      threads,
      sourceId: sourceThreadId,
      successorId: nextId,
      projectId,
      windowId,
      ticketId: null,
      modeEpoch,
      scope,
      logWarn,
    });
  } catch (error) {
    archiveWarning = `Couldn't forward queued messages from ${sourceThreadId}: ${error instanceof Error ? error.message : String(error)}`;
    logWarn(`Skipped archiving rolled-over supervisor ${sourceThreadId}: ${archiveWarning}`);
  }
  if (!archiveWarning) {
    try {
      const archiveEffect = await effects.runEffect({
        ...effectInput("archive", "supervisor-archive"),
        effectId: effects.effectId(scope, windowId, "archive"),
      }, async () => {
        const source = await store.readThread(sourceThreadId);
        if (!source || source.archivedAt !== null) return { archived: false, threadId: sourceThreadId };
        await threads.archive(sourceThreadId);
        return { archived: true, threadId: sourceThreadId };
      });
      archived = Boolean(archiveEffect.value?.archived);
    } catch (error) {
      archiveWarning = error instanceof Error ? error.message : String(error);
      logWarn(`Couldn't archive rolled-over supervisor ${sourceThreadId}: ${archiveWarning}`);
    }
  }

  store.touch();
  return {
    threadId: nextId,
    previousThreadId: sourceThreadId,
    modeEpoch: switchEffect.value?.modeEpoch ?? null,
    autoSend: context.autoSend === true,
    reparented,
    archived,
    forwardedQueue,
    ...(archiveWarning ? { archiveWarning } : {}),
  };
}

function logWarn(message) {
  hostLog("warn", message);
}

const supervisorRolloverQueues = new Map();

/** Serializes supervisor rollovers per project so concurrent turn events cannot double-spawn. */
function serializeSupervisorRollover(projectId, task) {
  const key = String(projectId);
  const previous = supervisorRolloverQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  supervisorRolloverQueues.set(key, tail);
  void tail.then(() => {
    if (supervisorRolloverQueues.get(key) === tail) supervisorRolloverQueues.delete(key);
  });
  return run;
}

/**
 * Evaluates and executes 3-tier context rollover for a project supervisor thread.
 * Mirrors evaluateRollover thresholds, uses the supervisor role profile, and swaps
 * project_mode.supervisor_thread_id under mode_epoch and the effect ledger.
 */
export function evaluateSupervisorRollover(projectId, threadId, options = {}) {
  return serializeSupervisorRollover(projectId, () => evaluateSupervisorRolloverInner(projectId, threadId, options));
}

async function evaluateSupervisorRolloverInner(projectId, threadId, options = {}) {
  try {
    const currentMode = await mode.getMode(projectId);
    if (!currentMode) return null;
    const currentSupervisor = currentMode.supervisorThreadId == null ? null : String(currentMode.supervisorThreadId);
    const isCurrent = currentSupervisor !== null && currentSupervisor === String(threadId);
    if (!isCurrent) {
      const { scope, windowId } = supervisorRolloverKey(projectId, threadId);
      const existing = await effects.readEffect(effects.effectId(scope, windowId, "spawn"));
      const spawnedId = existing?.status === "done" && existing.result?.threadId ? String(existing.result.threadId) : null;
      if (!spawnedId || currentSupervisor !== spawnedId) return null;
    }
    const liveThread = await store.readThread(threadId).catch(() => null);
    if (!liveThread || liveThread.archivedAt !== null) return null;
    const record = await telemetry.getTelemetry(threadId);
    if (!record || record.contextSize <= 0) return null;
    const projectRules = await store.boardRules(projectId);
    const role = "supervisor";
    const config = telemetry.resolveRolloverConfig(projectRules, role);
    const ratio = telemetry.contextRatio(record.usedTokens, record.contextSize, config);
    if (!telemetry.atTurnBoundary(record)) return { action: "wait-turn-boundary", ratio, role, config };
    if (ratio < config.handoffWarnRatio) return { action: "none", ratio, role, config };
    if (ratio < config.handoffTurnEndRatio) {
      return { action: "warn", ratio, role, config, warning: `Supervisor context at ${Math.round(ratio * 100)}% (warn threshold ${Math.round(config.handoffWarnRatio * 100)}%)` };
    }
    if (!mode.modeAllows(currentMode.mode, "rollover")) {
      return { action: "mode-refused", ratio, role, config, mode: currentMode.mode };
    }
    const trigger = ratio >= config.handoffHardRatio ? "hard" : "turn-end";
    const capturedEpoch = currentMode.modeEpoch;
    let queued;
    try {
      queued = await mode.runQueuedAction(projectId, capturedEpoch, async (modeNow) => executeSupervisorRollover(projectId, threadId, {
        modeEpoch: capturedEpoch,
        mode: modeNow,
        role,
        config,
        ratio,
        trigger,
        record,
        autoSend: modeNow.mode === "auto",
      }));
    } catch (error) {
      return { action: "failed", ratio, role, config, reason: error instanceof Error ? error.message : String(error) };
    }
    if (queued.refused) return { action: "stale-epoch", ratio, role, config, reason: queued.reason };
    return { action: "rollover", ratio, role, config, trigger, ...(queued.value ?? {}) };
  } catch (error) {
    return { action: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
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

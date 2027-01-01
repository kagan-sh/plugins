// @ts-check
import { next, reply, fail } from "kagan/jobs";
import { context, log, openPanel } from "kagan/host";
import * as threads from "kagan/threads";
import { cli } from "./cli.js";
import * as store from "./store.js";
import * as handoff from "./handoff.js";
import * as busy from "./busy.js";
import * as telemetry from "./telemetry.js";
import * as rollover from "./rollover.js";
import * as mode from "./mode.js";
import { handlePageJob, startWeb } from "./web.js";
import * as boardWeb from "./web-board.js";
import * as listWeb from "./web-list.js";
import * as supervisorWake from "./supervisor-wake.js";
import * as autoMode from "./auto-mode.js";
import * as reconciler from "./reconciler.js";
import * as github from "./github.js";
import { normalizeEventType } from "./events.js";

/** A thread a ticket's thread started joins that ticket, unless it is already on another. */
export async function joinParentTicket(threadId) {
  // The attach is a read-check-write, so it belongs inside the write queue.
  const attached = await store.serial(async () => {
    const thread = await threads.get(threadId).catch(() => null);
    if (!thread?.parentThreadId) return null;
    const own = await store.ticketOfThread(threadId);
    if (own) return null;
    const parent = await store.ticketOfThread(thread.parentThreadId);
    if (!parent || parent.stage === "done" || parent.proposed) return null;
    await store.attachInner(parent.id, threadId, null, null, { joinParentThreadId: thread.parentThreadId });
    return { projectId: parent.projectId };
  });
  if (!attached) return undefined;
  // threads.setOption is an external RPC; run it after releasing the write queue.
  return autoMode.applyForThread(threadId, { projectId: attached.projectId });
}

const errorText = (error) => error instanceof Error ? error.message : String(error);

function settleReply(id, value) {
  try {
    reply(id, value);
  } catch (error) {
    log("debug", `Job ${id} was already replied to: ${error}`);
  }
}

function settleFail(id, message) {
  try {
    fail(id, message);
  } catch (error) {
    log("debug", `Job ${id} was already replied to: ${error}`);
  }
}

async function evaluateForThread(threadId) {
  const ticket = await store.ticketOfThread(threadId).catch(() => null);
  if (ticket) await rollover.evaluateRollover(ticket.id, threadId);
  const projects = await mode.projectsWithSupervisor(threadId).catch(() => []);
  for (const projectId of projects) {
    await rollover.evaluateSupervisorRollover(projectId, threadId);
  }
}

async function invalidatePullsForThread(threadId) {
  const ticket = await store.ticketOfThread(threadId).catch(() => null);
  if (ticket) github.invalidateProjectPulls(ticket.projectId);
}

async function reconcileThread(threadId) {
  if (!threadId) return;
  try {
    await reconciler.reconcileForThread(threadId);
  } catch (error) {
    log("warn", `Reconciler failed for thread ${threadId}: ${error}`);
  }
}

const eventChains = new Map();

/**
 * Serializes events for one thread; different threads still run concurrently.
 * @param {import("kagan/jobs").EventJob} job
 */
export function handleEvent(job) {
  const threadId = job.threadId ? String(job.threadId) : null;
  if (!threadId) return handleEventInner(job);
  const previous = eventChains.get(threadId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => handleEventInner(job));
  eventChains.set(threadId, current);
  return current.finally(() => {
    if (eventChains.get(threadId) === current) eventChains.delete(threadId);
  });
}

/** @param {import("kagan/jobs").EventJob} job */
async function handleEventInner(job) {
  try {
    if (job.type === "panel.closed") {
      const panelId = job.data.panelId;
      if (panelId) {
        boardWeb.onPanelClosed(String(panelId));
        listWeb.onPanelClosed(String(panelId));
        if (String(panelId) === "board") github.stopPullPolling();
      }
      return;
    }
    const type = normalizeEventType(job.type);
    const changed = busy.record(type, job.threadId);
    if (job.threadId && (type === "thread.stopped" || type === "thread.exited" || type === "thread.archived" || type === "thread.deleted")) {
      autoMode.forgetThread(job.threadId);
    }
    const evaluateBeforeWake = type === "thread.turn.ended" || type === "thread.waiting" || type === "thread.idle";
    if (job.threadId && !evaluateBeforeWake) {
      await supervisorWake.handleThreadEvent({ type, threadId: job.threadId });
    }
    if (type === "thread.deleted" && job.threadId) await store.detach(job.threadId);
    if (type === "thread.usage") {
      if (job.threadId) {
        await telemetry.recordUsage(job.threadId, job.data ?? {});
        store.touch();
        await evaluateForThread(job.threadId);
      }
      return;
    }
    if (type === "thread.turn.started") {
      if (job.threadId) await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
    }
    if (type === "thread.turn.ended" && job.threadId) {
      await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
      await handoff.collectHandoff(job.threadId, job.data ?? null);
      await handoff.expireHandoffs();
      await evaluateForThread(job.threadId);
      await invalidatePullsForThread(job.threadId);
      await reconcileThread(job.threadId);
      await supervisorWake.handleThreadEvent({ type, threadId: job.threadId });
    }
    if (type === "thread.waiting" && job.threadId) {
      await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
      await handoff.collectHandoff(job.threadId, job.data ?? null);
      await handoff.expireHandoffs();
      await evaluateForThread(job.threadId);
      await invalidatePullsForThread(job.threadId);
      await reconcileThread(job.threadId);
      await supervisorWake.handleThreadEvent({ type, threadId: job.threadId });
    }
    if (type === "thread.idle" && job.threadId) {
      await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
      await handoff.collectHandoff(job.threadId, job.data ?? null);
      await handoff.expireHandoffs();
      await evaluateForThread(job.threadId);
      await invalidatePullsForThread(job.threadId);
      await reconcileThread(job.threadId);
      await supervisorWake.handleThreadEvent({ type, threadId: job.threadId });
    }
    if (type === "thread.exited" && job.threadId) {
      await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
      await handoff.collectHandoff(job.threadId, job.data ?? null);
      await handoff.expireHandoffs();
    }
    if (type === "thread.failed" || type === "thread.stopped") {
      if (job.threadId) await telemetry.recordTurnEvent(job.threadId, type, job.data ?? {});
    }
    if (type === "thread.created") await joinParentTicket(job.threadId);
    if (type === "thread.started" && job.threadId) await autoMode.applyForThread(job.threadId);
    const turn = type === "thread.turn.started" || type === "thread.turn.ended";
    if (!turn || changed) store.touch();
  } catch (error) {
    log("error", String(error));
  }
}

/** @param {import("kagan/jobs").CommandJob} job */
export async function handleCommand(job) {
  try {
    const threadId = typeof job.threadId === "string" ? job.threadId : null;
    const projectId = typeof job.projectId === "string" ? job.projectId : null;
    const ticket = job.command === "open-ticket" && threadId ? await store.ticketOfThread(threadId) : null;
    await openPanel("board", {
      projectId: ticket?.projectId ?? projectId ?? context().projectId,
      ticketId: ticket?.id,
    });
  } catch (error) {
    log("error", String(error));
  }
}

/** @param {import("kagan/jobs").Job} job */
export async function handleJob(job) {
  if (job.kind === "event") {
    settleReply(job.id, null);
    await handleEvent(job);
    return;
  }
  if (job.kind === "command") {
    // Reply before openPanel so the command never hits the 10s job timeout.
    settleReply(job.id, null);
    await handleCommand(job);
    return;
  }
  if (job.kind === "cli") {
    settleReply(job.id, await cli(job));
    return;
  }
  if (job.kind === "page") {
    settleReply(job.id, await handlePageJob(job));
    return;
  }
  throw new Error(`Unknown job ${job.kind}`);
}

async function run() {
  try {
    await store.ready();
    await handoff.expireHandoffs(true);
    store.touch();
  } catch (error) {
    // ready() is retryable; each job will surface the real error until the cause clears.
    log("error", `Kanban database: ${error}`);
  }
  void startWeb();
  for (;;) {
    let job;
    try {
      job = await next();
    } catch (error) {
      log("info", `Job loop stopped: ${error}`);
      return;
    }
    void handleJob(job).catch((error) => {
      log("error", String(error));
      settleFail(job.id, errorText(error));
    });
  }
}

void run().catch((error) => log("error", String(error)));

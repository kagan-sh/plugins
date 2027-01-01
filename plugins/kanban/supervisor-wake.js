// @ts-check
// Auto-wake for the project supervisor thread: coalesces attached-thread completions and ticket
// mutations into one debounced prompt, and holds one trailing wake while the supervisor is busy.
import * as mode from "./mode.js";
import * as store from "./store.js";
import * as busy from "./busy.js";
import * as handoffStore from "./store-handoff.js";
import { normalizeEventType } from "./events.js";
import * as threads from "kagan/threads";
import { log as hostLog } from "kagan/host";
import { onTicketChange } from "./ticket-changes.js";

/**
 * @typedef {{
 *   handled?: boolean, woke?: boolean, queued?: boolean, pending?: boolean, busy?: boolean,
 *   skipped?: boolean, failed?: boolean, sent?: boolean, coalesced?: boolean,
 *   reason?: string, kind?: string, projectId?: string, threadId?: string, event?: string,
 *   error?: string, text?: string, items?: string[], flushed?: unknown[]
 * }} WakeResult
 */

export const THREAD_EVENTS = new Set(["thread.turn.ended", "thread.waiting", "thread.idle", "thread.failed", "thread.exited"]);
export const FLUSH_EVENTS = new Set(["thread.turn.ended", "thread.waiting", "thread.idle"]);
export const TICKET_KINDS = new Set(["created", "edited", "moved", "verdict"]);

const THREAD_LABELS = {
  "thread.turn.ended": "finished its turn",
  "thread.waiting": "is waiting for input",
  "thread.idle": "is idle",
  "thread.failed": "failed",
  "thread.exited": "exited",
};

function normalizeEvent(type) {
  return normalizeEventType(type);
}

function normalizeKind(kind) {
  return String(kind ?? "").replace(/^ticket\./, "");
}

function payloadParentThreadId(event) {
  if (!event || typeof event !== "object") return undefined;
  if (Object.hasOwn(event, "parentThreadId")) return event.parentThreadId;
  if (event.thread && typeof event.thread === "object" && Object.hasOwn(event.thread, "parentThreadId")) {
    return event.thread.parentThreadId;
  }
  return undefined;
}

function defaultSchedule(fn, ms) {
  // QuickJS provides timers clamped to at least 4 ms; fall back to a microtask if a host omits them.
  if (typeof setTimeout === "function") {
    const id = setTimeout(fn, ms);
    return () => {
      try {
        if (typeof clearTimeout === "function") clearTimeout(id);
      } catch {
        // The host already fired or dropped the timer.
      }
    };
  }
  let cancelled = false;
  const run = () => { if (!cancelled) fn(); };
  if (typeof queueMicrotask === "function") queueMicrotask(run);
  else Promise.resolve().then(run);
  return () => { cancelled = true; };
}

export function ticketChangeText(change, kind) {
  const number = change?.number == null ? null : Number(change.number);
  const title = change?.title == null ? "" : String(change.title).trim();
  const label = number != null ? `#${number}${title ? ` ${title}` : ""}` : (title || String(change?.ticketId ?? change?.id ?? "ticket"));
  if (kind === "created") return `Ticket ${label} was created`;
  if (kind === "edited") return `Ticket ${label} was edited`;
  if (kind === "moved") {
    const stage = change?.stage ?? change?.to ?? null;
    const resolution = change?.resolution === "wont-do" ? " (won't do)" : "";
    return stage ? `Ticket ${label} moved to ${stage}${resolution}` : `Ticket ${label} moved${resolution}`;
  }
  if (kind === "verdict") {
    const verdict = change?.verdict ? ` ${String(change.verdict)}` : "";
    return `Ticket ${label} received verdict${verdict}`;
  }
  return `Ticket ${label} changed (${kind})`;
}

export function formatWakePrompt(projectId, items) {
  const shown = items.slice(0, 12).map(item => `- ${item.text}`);
  if (items.length > 12) shown.push(`- ...and ${items.length - 12} more`);
  return [
    `Kanban supervisor wake for project ${projectId}:`,
    ...shown,
    `Run \`kg kanban brief --project ${projectId} --json\` for the full board. If the brief says \`quiet: true\`, stay silent.`,
  ].join("\n");
}

export function formatExceptionPrompt(projectId, items) {
  const shown = items.slice(0, 12).map(item => `- ${item.text}`);
  if (items.length > 12) shown.push(`- ...and ${items.length - 12} more`);
  const tickets = [];
  const seen = new Set();
  for (const item of items) {
    const number = item.number ?? item.ticketNumber ?? null;
    const id = item.ticketId == null ? null : String(item.ticketId);
    if (number == null && !id) continue;
    const key = number != null ? `#${number}` : id;
    if (seen.has(key)) continue;
    seen.add(key);
    tickets.push({ number, id });
  }
  const commands = tickets.map(ticket => ticket.number != null
    ? `kg kanban brief --ticket #${ticket.number} --json`
    : `kg kanban brief --ticket ${ticket.id} --json`);
  const lines = [`Kanban arbiter exception for project ${projectId}:`, ...shown];
  if (commands.length) lines.push(`Run ${commands.map(command => `\`${command}\``).join(" or ")} for the scoped ticket slice.`);
  else lines.push(`Run \`kg kanban brief --project ${projectId} --json\` for the full board.`);
  lines.push(`If the brief says \`quiet: true\`, stay silent.`);
  return lines.join("\n");
}

function defaultPrompt(projectId, items) {
  return items.some(item => item.kind === "exception")
    ? formatExceptionPrompt(projectId, items)
    : formatWakePrompt(projectId, items);
}

function ticketLabel(ticket) {
  const number = ticket?.number == null ? null : Number(ticket.number);
  const title = ticket?.title == null ? "" : String(ticket.title).trim();
  return number != null ? `#${number}${title ? ` ${title}` : ""}` : (title || String(ticket?.id ?? ticket?.ticketId ?? "ticket"));
}

function reconcileActive(currentMode, rules) {
  return currentMode?.mode === "auto" && rules?.reconcile === true;
}

function exceptionFromTicket(ticket, fallback = {}) {
  if (!ticket) return null;
  const ticketId = ticket.id == null ? null : String(ticket.id);
  const number = ticket.number == null ? (fallback.number ?? null) : Number(ticket.number);
  const title = ticket.title == null ? (fallback.title ?? "") : String(ticket.title);
  const label = ticketLabel({ id: ticketId, number, title });
  if (ticket.blockedReason) {
    const reason = /maximum fix rounds/i.test(String(ticket.blockedReason)) ? "max-fix-rounds"
      : /review rejected|\bREJECT\b/i.test(String(ticket.blockedReason)) ? "reject" : "blocked";
    return {
      ticketId, number, title, reason,
      text: `Ticket ${label} needs judgment (${reason}): ${ticket.blockedReason}`,
    };
  }
  if (ticket.budgetLimited) {
    return {
      ticketId, number, title, reason: "budget",
      text: `Ticket ${label} needs judgment (budget): token budget exhausted`,
    };
  }
  return null;
}

function exceptionFromHandoff(ticket, handoff) {
  if (!ticket || !handoff || (handoff.status !== "failed" && handoff.status !== "awaiting-archive")) return null;
  const ticketId = ticket.id == null ? null : String(ticket.id);
  const number = ticket.number == null ? null : Number(ticket.number);
  const title = ticket.title == null ? "" : String(ticket.title);
  const label = ticketLabel({ id: ticketId, number, title });
  return {
    ticketId, number, title,
    reason: `handoff-${handoff.status}`,
    text: `Ticket ${label} needs judgment (handoff ${handoff.status})${handoff.error ? `: ${handoff.error}` : ""}`,
  };
}

/** @param {any} deps */
export function createSupervisorWake(deps) {
  const getMode = deps.getMode;
  const projectsWithSupervisor = typeof deps.projectsWithSupervisor === "function" ? deps.projectsWithSupervisor : async () => [];
  const ticketOfThread = deps.ticketOfThread;
  const readThread = deps.readThread;
  const send = deps.send;
  const isBusy = typeof deps.isBusy === "function" ? deps.isBusy : () => false;
  const getRules = typeof deps.getRules === "function" ? deps.getRules : async () => ({ reconcile: false });
  const getTicket = typeof deps.getTicket === "function" ? deps.getTicket : async () => null;
  const getHandoff = typeof deps.getHandoff === "function" ? deps.getHandoff : async () => null;
  const log = typeof deps.log === "function" ? deps.log : () => {};
  const schedule = typeof deps.schedule === "function" ? deps.schedule : defaultSchedule;
  const formatPrompt = typeof deps.formatPrompt === "function" ? deps.formatPrompt : defaultPrompt;
  const coalesceMs = Number.isFinite(deps.coalesceMs) ? Math.max(0, Number(deps.coalesceMs)) : 50;
  const states = new Map();
  const completed = new Map();

  function stateOf(projectId) {
    const key = String(projectId);
    let state = states.get(key);
    if (!state) {
      state = { timer: null, again: false, flushing: null, items: new Map() };
      states.set(key, state);
    }
    return state;
  }

  function cancelTimer(state) {
    if (!state.timer) return;
    try { state.timer(); } catch { /* Already fired. */ }
    state.timer = null;
  }

  function supervisorBusy(threadId) {
    try {
      return Boolean(isBusy(threadId));
    } catch (error) {
      log("warn", `Couldn't read supervisor busy state for ${threadId}: ${error}`);
      return false;
    }
  }

  function scheduleTimer(state, projectId) {
    if (state.timer) return;
    let fired = false;
    let cancel = null;
    cancel = schedule(() => {
      fired = true;
      state.timer = null;
      void flushProject(projectId).catch((error) => log("warn", `Supervisor wake flush failed for ${projectId}: ${error}`));
    }, coalesceMs);
    if (!fired) {
      state.timer = () => {
        if (typeof cancel === "function") cancel();
      };
    }
  }

  /** @returns {WakeResult} */
  function enqueue(projectId, item, currentMode) {
    const key = String(projectId);
    const state = stateOf(key);
    state.items.set(item.key, item);
    const supervisorId = currentMode?.supervisorThreadId;
    if (!supervisorId) return { queued: false, skipped: true, reason: "no-supervisor", projectId: key };
    if (supervisorBusy(supervisorId)) {
      cancelTimer(state);
      log("debug", `Supervisor ${supervisorId} is busy; queued wake for ${key}`);
      return { queued: true, pending: true, busy: true, projectId: key, threadId: String(supervisorId) };
    }
    scheduleTimer(state, key);
    return { queued: true, projectId: key, threadId: String(supervisorId) };
  }

  async function rulesOf(projectId) {
    try {
      return await getRules(projectId);
    } catch (error) {
      log("warn", `Couldn't read rules for ${projectId}: ${error}`);
      return null;
    }
  }

  async function ticketOf(ticketId, fallback = null) {
    if (!ticketId) return fallback;
    try {
      const found = await getTicket(String(ticketId));
      return found ?? fallback;
    } catch (error) {
      log("debug", `Couldn't read ticket ${ticketId}: ${error}`);
      return fallback;
    }
  }

  async function handoffOf(ticketId) {
    if (!ticketId) return null;
    try {
      return await getHandoff(String(ticketId));
    } catch (error) {
      log("debug", `Couldn't read handoff for ${ticketId}: ${error}`);
      return null;
    }
  }

  async function parentThreadOf(threadId, event) {
    const fromPayload = payloadParentThreadId(event);
    if (fromPayload !== undefined) return fromPayload == null ? null : String(fromPayload);
    try {
      const thread = await readThread(threadId);
      const parent = thread?.parentThreadId;
      return parent == null ? null : String(parent);
    } catch (error) {
      // A missing or unreadable thread must never drop a wake: treat its parent as unknown.
      log("debug", `Couldn't read thread ${threadId} to check its parent: ${error}`);
      return null;
    }
  }

  async function enqueueException(projectId, currentMode, exception) {
    const ticketId = exception.ticketId == null ? null : String(exception.ticketId);
    const number = exception.number == null ? null : Number(exception.number);
    const reason = exception.reason == null ? "exception" : String(exception.reason);
    const title = exception.title == null ? "" : String(exception.title);
    const label = ticketLabel({ id: ticketId, number, title });
    const item = {
      key: `exception:${ticketId ?? number ?? reason}:${reason}`,
      kind: "exception",
      ticketId,
      number,
      title,
      reason,
      text: exception.text == null ? `Ticket ${label} needs judgment (${reason})` : String(exception.text),
    };
    return enqueue(projectId, item, currentMode);
  }

  /** @returns {Promise<WakeResult>} */
  async function flushProject(projectId) {
    const key = String(projectId);
    const state = stateOf(key);
    if (state.flushing) {
      state.again = true;
      return state.flushing;
    }
    cancelTimer(state);
    const run = (async () => {
      if (!state.items.size) return { woke: false, skipped: true, reason: "no-items", projectId: key };
      let currentMode;
      try {
        currentMode = await getMode(key);
      } catch (error) {
        log("warn", `Couldn't read mode for ${key}: ${error}`);
        state.items.clear();
        return { woke: false, failed: true, reason: "mode-read-failed", projectId: key };
      }
      if (currentMode?.mode === "manual") {
        log("debug", `Supervisor wake skipped: manual mode in ${key}`);
        state.items.clear();
        return { woke: false, skipped: true, reason: "manual-mode", projectId: key };
      }
      const supervisorId = currentMode?.supervisorThreadId ? String(currentMode.supervisorThreadId) : null;
      if (!supervisorId) {
        log("debug", `Supervisor wake skipped: no supervisor in ${key}`);
        state.items.clear();
        return { woke: false, skipped: true, reason: "no-supervisor", projectId: key };
      }
      let supervisor = null;
      try {
        supervisor = await readThread(supervisorId);
      } catch (error) {
        log("warn", `Couldn't read supervisor thread ${supervisorId}: ${error}`);
        state.items.clear();
        return { woke: false, failed: true, reason: "supervisor-read-failed", projectId: key, threadId: supervisorId };
      }
      if (!supervisor || (supervisor.archivedAt !== null && supervisor.archivedAt !== undefined)) {
        log("debug", `Supervisor wake skipped: supervisor thread ${supervisorId} is missing or archived`);
        state.items.clear();
        return { woke: false, skipped: true, reason: "missing-supervisor", projectId: key, threadId: supervisorId };
      }
      if (supervisorBusy(supervisorId)) {
        log("debug", `Supervisor ${supervisorId} is busy; keeping pending wake for ${key}`);
        return { woke: false, queued: true, busy: true, reason: "supervisor-busy", projectId: key, threadId: supervisorId };
      }
      const items = [...state.items.values()];
      state.items.clear();
      const text = formatPrompt(key, items);
      try {
        await send(supervisorId, text);
      } catch (error) {
        log("warn", `Couldn't wake supervisor ${supervisorId}: ${error}`);
        return { woke: false, failed: true, reason: "send-failed", projectId: key, threadId: supervisorId, error: String(error) };
      }
      return { woke: true, sent: true, projectId: key, threadId: supervisorId, items: items.map((item) => item.key), text };
    })();
    state.flushing = run;
    try {
      return await run;
    } finally {
      if (state.flushing === run) state.flushing = null;
      const again = state.again;
      state.again = false;
      if (again && state.items.size && !state.timer) scheduleTimer(state, key);
    }
  }

  /** @returns {Promise<WakeResult>} */
  async function handleTicketChange(change) {
    const kind = normalizeKind(change?.kind ?? change?.type);
    if (!TICKET_KINDS.has(kind)) return { handled: false, reason: "ignored-kind", kind };
    const projectId = change?.projectId ? String(change.projectId) : null;
    if (!projectId) return { handled: false, reason: "no-project" };
    let currentMode;
    try {
      currentMode = await getMode(projectId);
    } catch (error) {
      log("warn", `Couldn't read mode for ${projectId}: ${error}`);
      return { handled: false, failed: true, reason: "mode-read-failed", projectId };
    }
    if (currentMode?.mode === "manual") return { handled: false, skipped: true, reason: "manual-mode", projectId };
    const supervisorId = currentMode?.supervisorThreadId ? String(currentMode.supervisorThreadId) : null;
    if (!supervisorId) return { handled: false, skipped: true, reason: "no-supervisor", projectId };
    const actorThreadId = change?.actorThreadId == null ? null : String(change.actorThreadId);
    if (actorThreadId && actorThreadId === supervisorId) {
      log("debug", `Supervisor wake skipped: ${actorThreadId} made the ticket change in ${projectId}`);
      return { handled: false, skipped: true, reason: "supervisor-event", projectId };
    }
    const rules = await rulesOf(projectId);
    if (reconcileActive(currentMode, rules)) {
      const ticketId = change?.ticketId ?? change?.id ?? null;
      const currentTicket = await ticketOf(ticketId, null);
      const label = ticketLabel({
        id: ticketId,
        number: change?.number ?? currentTicket?.number ?? null,
        title: change?.title ?? currentTicket?.title ?? "",
      });
      const verdict = kind === "verdict" ? String(change?.verdict ?? "").trim().toUpperCase() : "";
      let exception = null;
      if (verdict === "REJECT") {
        exception = {
          ticketId: ticketId == null ? null : String(ticketId),
          number: change?.number ?? currentTicket?.number ?? null,
          title: change?.title ?? currentTicket?.title ?? "",
          reason: "reject",
          text: `Ticket ${label} received REJECT verdict`,
        };
      } else if (currentTicket) {
        exception = exceptionFromTicket(currentTicket, { number: change?.number ?? null, title: change?.title ?? "" });
      }
      const fixRounds = change?.fixRounds ?? currentTicket?.fixRounds;
      const maxFixRounds = change?.maxFixRounds ?? currentTicket?.maxFixRounds;
      if (!exception && verdict === "REQUEST_CHANGES"
        && Number(fixRounds ?? 0) >= Number(maxFixRounds ?? 2)) {
        exception = {
          ticketId: ticketId == null ? null : String(ticketId),
          number: change?.number ?? currentTicket?.number ?? null,
          title: change?.title ?? currentTicket?.title ?? "",
          reason: "max-fix-rounds",
          text: `Ticket ${label} exhausted max fix rounds (${fixRounds}/${maxFixRounds})`,
        };
      }
      if (!exception && ticketId) exception = exceptionFromHandoff(currentTicket, await handoffOf(ticketId));
      if (!exception) return { handled: false, skipped: true, reason: "reconciler-owned", projectId };
      return { handled: true, ...(await enqueueException(projectId, currentMode, exception)) };
    }
    const ticketId = change?.ticketId ?? change?.id ?? null;
    const item = {
      key: `ticket:${ticketId ?? kind}:${kind}`,
      kind: "ticket",
      action: kind,
      ticketId,
      text: ticketChangeText(change, kind),
    };
    const result = enqueue(projectId, item, currentMode);
    return { handled: true, ...result };
  }

  /** @returns {Promise<WakeResult>} */
  async function handleThreadEvent(event) {
    const threadId = event?.threadId ? String(event.threadId) : null;
    if (!threadId) return { handled: false, reason: "no-thread" };
    const type = normalizeEvent(event?.type);
    if (type === "thread.turn.started" || type === "thread.started") {
      completed.delete(threadId);
      return { handled: false, reason: "turn-started" };
    }
    if (!THREAD_EVENTS.has(type)) return { handled: false, reason: "ignored-event", event: type };

    let supervisorProjects = [];
    try {
      supervisorProjects = await projectsWithSupervisor(threadId);
    } catch (error) {
      log("warn", `Couldn't find supervised projects for ${threadId}: ${error}`);
    }
    supervisorProjects = Array.isArray(supervisorProjects) ? supervisorProjects.map(String) : [];
    const flushed = [];
    if (FLUSH_EVENTS.has(type)) {
      for (const projectId of supervisorProjects) {
        const result = await flushProject(projectId);
        flushed.push({ projectId, ...result });
      }
    }
    let ticket = null;
    try {
      ticket = await ticketOfThread(threadId);
    } catch (error) {
      log("warn", `Couldn't read the ticket of ${threadId}: ${error}`);
      return { handled: false, failed: true, reason: "ticket-read-failed", flushed };
    }
    if (supervisorProjects.length && (!ticket || supervisorProjects.includes(String(ticket.projectId)))) {
      // Never treat a supervisor's own completion as work to wake it about.
      return { handled: false, skipped: true, reason: "supervisor-event", flushed };
    }
    if (!ticket) return { handled: false, flushed, reason: "not-attached" };
    if (ticket.stage === "done") {
      log("debug", `Supervisor wake skipped: ${threadId} is on done ticket ${ticket.id}`);
      return { handled: false, skipped: true, reason: "ticket-done", flushed };
    }
    const projectId = String(ticket.projectId);
    let currentMode;
    try {
      currentMode = await getMode(projectId);
    } catch (error) {
      log("warn", `Couldn't read mode for ${projectId}: ${error}`);
      return { handled: false, failed: true, reason: "mode-read-failed", flushed };
    }
    if (currentMode?.mode === "manual") return { handled: false, skipped: true, reason: "manual-mode", flushed };
    const supervisorId = currentMode?.supervisorThreadId ? String(currentMode.supervisorThreadId) : null;
    if (!supervisorId) return { handled: false, skipped: true, reason: "no-supervisor", flushed };
    if (supervisorId === threadId) {
      log("debug", `Supervisor wake skipped: ${threadId} is the supervisor of ${projectId}`);
      return { handled: false, skipped: true, reason: "supervisor-event", flushed };
    }
    const parentThreadId = await parentThreadOf(threadId, event);
    if (parentThreadId && parentThreadId === supervisorId) {
      // The host already delivers child completions directly to the parent supervisor thread.
      log("debug", `Supervisor wake skipped: ${threadId} is a direct child of supervisor ${supervisorId}`);
      return { handled: false, skipped: true, reason: "direct-child", flushed };
    }

    const rules = await rulesOf(projectId);
    if (reconcileActive(currentMode, rules)) {
      const currentTicket = await ticketOf(ticket.id, ticket);
      let exception = null;
      if (type === "thread.failed") {
        exception = {
          ticketId: ticket.id == null ? null : String(ticket.id),
          number: ticket.number == null ? null : Number(ticket.number),
          title: ticket.title == null ? "" : String(ticket.title),
          reason: "thread-failed",
          text: `Thread ${threadId} on ${ticketLabel(ticket)}: failed`,
        };
      }
      if (!exception) exception = exceptionFromTicket(currentTicket);
      if (!exception) exception = exceptionFromHandoff(currentTicket, await handoffOf(ticket.id));
      if (!exception) return { handled: false, skipped: true, reason: "reconciler-owned", projectId, flushed };
      return { handled: true, ...(await enqueueException(projectId, currentMode, exception)), flushed };
    }

    const previous = completed.get(threadId) ?? null;
    let shouldWake = true;
    if (type === "thread.turn.ended") {
      shouldWake = previous !== "ended";
      completed.set(threadId, "ended");
    } else if (type === "thread.waiting" || type === "thread.idle") {
      if (previous === "ended" || previous === "waiting" || previous === "idle") shouldWake = false;
      completed.set(threadId, type === "thread.waiting" ? "waiting" : "idle");
    } else {
      shouldWake = previous !== type;
      completed.set(threadId, type);
    }
    if (!shouldWake) return { handled: false, coalesced: true, reason: "completion-coalesced", flushed };
    const number = ticket.number == null ? null : Number(ticket.number);
    const title = ticket.title == null ? "" : String(ticket.title).trim();
    const label = number != null ? `#${number}${title ? ` ${title}` : ""}` : (title || String(ticket.id ?? "ticket"));
    const item = {
      key: `thread:${threadId}`,
      kind: "thread",
      threadId,
      ticketId: ticket.id ?? null,
      event: type,
      text: `Thread ${threadId} on ${label}: ${THREAD_LABELS[type] ?? type.replace(/^thread\./, "")}`,
    };
    const result = enqueue(projectId, item, currentMode);
    return { handled: true, ...result, flushed };
  }

  /** @returns {Promise<WakeResult>} */
  async function handleException(projectId, exception = {}) {
    const key = projectId == null ? "" : String(projectId);
    if (!key) return { handled: false, skipped: true, reason: "no-project" };
    let currentMode;
    try {
      currentMode = await getMode(key);
    } catch (error) {
      log("warn", `Couldn't read mode for ${key}: ${error}`);
      return { handled: false, failed: true, reason: "mode-read-failed", projectId: key };
    }
    if (currentMode?.mode === "manual") return { handled: false, skipped: true, reason: "manual-mode", projectId: key };
    const supervisorId = currentMode?.supervisorThreadId ? String(currentMode.supervisorThreadId) : null;
    if (!supervisorId) return { handled: false, skipped: true, reason: "no-supervisor", projectId: key };
    const result = await enqueueException(key, currentMode, exception);
    return { handled: true, ...result };
  }

  function reset() {
    for (const state of states.values()) {
      cancelTimer(state);
      state.items.clear();
      state.again = false;
    }
    states.clear();
    completed.clear();
  }

  function pending(projectId) {
    const state = states.get(String(projectId));
    return state ? [...state.items.keys()] : [];
  }

  return { handleTicketChange, handleThreadEvent, handleException, flushProject, pending, reset };
}

const defaultWake = createSupervisorWake({
  getMode: (projectId) => mode.getMode(projectId),
  getRules: (projectId) => store.boardRules(projectId),
  getTicket: (ticketId) => store.ticketRow(ticketId).catch(() => null),
  getHandoff: (ticketId) => handoffStore.readHandoff(ticketId).catch(() => null),
  projectsWithSupervisor: (threadId) => mode.projectsWithSupervisor(threadId),
  ticketOfThread: (threadId) => store.ticketOfThread(threadId),
  readThread: (threadId) => store.readThread(threadId),
  send: (threadId, text) => threads.send(threadId, text),
  isBusy: (threadId) => busy.isBusy(threadId),
  log: (level, message) => hostLog(level, message),
});

onTicketChange((change) => {
  void defaultWake.handleTicketChange(change).catch((error) => hostLog("warn", `Supervisor wake failed for ${change?.projectId ?? "project"}: ${error}`));
});

/** @returns {Promise<WakeResult>} */
export async function handleThreadEvent(event) {
  try {
    return await defaultWake.handleThreadEvent(event);
  } catch (error) {
    hostLog("warn", `Supervisor thread wake failed: ${error}`);
    return { handled: false, failed: true, error: String(error) };
  }
}

/** @returns {Promise<WakeResult>} */
export async function handleTicketChange(change) {
  try {
    return await defaultWake.handleTicketChange(change);
  } catch (error) {
    hostLog("warn", `Supervisor ticket wake failed: ${error}`);
    return { handled: false, failed: true, error: String(error) };
  }
}

/** @returns {Promise<WakeResult>} */
export async function wakeException(projectId, exception) {
  try {
    return await defaultWake.handleException(projectId, exception);
  } catch (error) {
    hostLog("warn", `Supervisor exception wake failed for ${projectId}: ${error}`);
    return { handled: false, failed: true, error: String(error) };
  }
}

export const notifyException = wakeException;

/** @returns {Promise<WakeResult>} */
export async function flushPending(projectId) {
  try {
    return await defaultWake.flushProject(projectId);
  } catch (error) {
    hostLog("warn", `Supervisor wake flush failed for ${projectId}: ${error}`);
    return { woke: false, failed: true, error: String(error) };
  }
}

export function pendingWakes(projectId) {
  return defaultWake.pending(projectId);
}

export function resetSupervisorWake() {
  defaultWake.reset();
}

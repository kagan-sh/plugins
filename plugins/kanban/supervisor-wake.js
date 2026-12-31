// @ts-check
// Auto-wake for the project supervisor thread: coalesces attached-thread completions and ticket
// mutations into one debounced prompt, and holds one trailing wake while the supervisor is busy.
import * as mode from "./mode.js";
import * as store from "./store.js";
import * as busy from "./busy.js";
import * as threads from "kagan/threads";
import { log as hostLog } from "kagan/host";
import { onTicketChange } from "./ticket-changes.js";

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
  const raw = String(type ?? "");
  return raw.startsWith("thread.") ? raw : `thread.${raw}`;
}

function normalizeKind(kind) {
  return String(kind ?? "").replace(/^ticket\./, "");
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

/** @param {any} deps */
export function createSupervisorWake(deps) {
  const getMode = deps.getMode;
  const projectsWithSupervisor = typeof deps.projectsWithSupervisor === "function" ? deps.projectsWithSupervisor : async () => [];
  const ticketOfThread = deps.ticketOfThread;
  const readThread = deps.readThread;
  const send = deps.send;
  const isBusy = typeof deps.isBusy === "function" ? deps.isBusy : () => false;
  const log = typeof deps.log === "function" ? deps.log : () => {};
  const schedule = typeof deps.schedule === "function" ? deps.schedule : defaultSchedule;
  const formatPrompt = typeof deps.formatPrompt === "function" ? deps.formatPrompt : formatWakePrompt;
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

  return { handleTicketChange, handleThreadEvent, flushProject, pending, reset };
}

const defaultWake = createSupervisorWake({
  getMode: (projectId) => mode.getMode(projectId),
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

export async function handleThreadEvent(event) {
  try {
    return await defaultWake.handleThreadEvent(event);
  } catch (error) {
    hostLog("warn", `Supervisor thread wake failed: ${error}`);
    return { handled: false, failed: true, error: String(error) };
  }
}

export async function handleTicketChange(change) {
  try {
    return await defaultWake.handleTicketChange(change);
  } catch (error) {
    hostLog("warn", `Supervisor ticket wake failed: ${error}`);
    return { handled: false, failed: true, error: String(error) };
  }
}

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

// @ts-check
// Quiet inline gate, handoff and transition states shown on a moving ticket card.
import { TITLES } from "../model.js";
import { el, textButton, tiny } from "./dom.js";

/** @param {any} snapshot @param {any} ticket @param {string} from @param {string} to */
export function configuredGateSpecs(snapshot, ticket, from, to) {
  const key = `${from}->${to}`;
  const ticketGates = ticket?.gates && typeof ticket.gates === "object" && !Array.isArray(ticket.gates) && Object.hasOwn(ticket.gates, key)
    ? ticket.gates[key]
    : undefined;
  if (ticketGates !== undefined) {
    if (Array.isArray(ticketGates)) return ticketGates;
    if (typeof ticketGates === "string") return [{ type: ticketGates }];
    if (ticketGates === false || ticketGates === null) return [];
  }
  const projectGates = snapshot?.gates?.[ticket?.projectId]?.[key];
  if (Array.isArray(projectGates)) return projectGates;
  return [];
}

/** @param {any} spec */
export function gateName(spec) {
  if (typeof spec === "string") return spec;
  if (spec && typeof spec === "object") return String(spec.type ?? "");
  return "";
}

/** @param {any} spec */
export function gateSpecLabel(spec) {
  const type = gateName(spec);
  if (type === "receipt") {
    const path = spec && typeof spec === "object" ? String(spec.path ?? "") : "";
    return path ? `receipt (${path})` : "receipt";
  }
  if (type === "command") {
    if (spec && typeof spec === "object") {
      if (spec.command !== undefined) {
        const command = Array.isArray(spec.command) ? spec.command.join(" ") : String(spec.command);
        return command ? `command (${command})` : "command";
      }
      const parts = [spec.program, ...(Array.isArray(spec.args) ? spec.args : [])].filter((part) => part != null && String(part) !== "");
      if (parts.length) return `command (${parts.map(String).join(" ")})`;
    }
    return "command";
  }
  return type;
}

/** @param {string} value */
function stageName(value) {
  return TITLES[/** @type {keyof typeof TITLES} */ (value)] ?? String(value);
}

/** @param {string | null | undefined} actor */
export function actorLabel(actor) {
  if (actor === "supervisor") return "Supervisor";
  if (actor === "agent") return "Agent";
  return "You";
}

/** @param {string} to */
export function destinationText(to) {
  return `Moving to ${stageName(to)}`;
}

/** @param {string} to @param {number} count */
export function movedText(to, count) {
  if (!count) return `Moved to ${stageName(to)}`;
  return `Moved to ${stageName(to)} · ${count} check${count === 1 ? "" : "s"} passed`;
}

/** @param {any} windowRef */
export function prefersReducedMotion(windowRef) {
  const root = windowRef ?? (typeof window !== "undefined" ? window : null);
  if (!root || typeof root.matchMedia !== "function") return false;
  try {
    return Boolean(root.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/**
 * Start an in-flight gate transition for a card move.
 * @param {any} snapshot @param {any} ticket @param {string} from @param {string} to @param {string} [resolution]
 */
export function beginGateTransition(snapshot, ticket, from, to, resolution = "done") {
  const skipGates = to === "done" && resolution === "wont-do";
  const specs = skipGates ? [] : configuredGateSpecs(snapshot, ticket, from, to);
  const checks = specs
    .map((spec) => gateName(spec))
    .filter(Boolean)
    .map((gate) => ({ gate, status: /** @type {const} */ ("pending"), detail: /** @type {string | null} */ (null), durationMs: /** @type {number | null} */ (null) }));
  const now = Date.now();
  return {
    ticketId: ticket.id,
    projectId: ticket.projectId ?? null,
    from,
    to,
    actor: "you",
    resolution,
    skipGates,
    stage: "running",
    checks,
    error: "",
    startedAt: now,
    updatedAt: now,
  };
}

/** @param {any[]} list */
export function normalizeGateChecks(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const gate = String(item.gate ?? item.type ?? "");
      if (!gate) return null;
      const raw = String(item.status ?? "");
      const status = raw === "fail" || raw === "failed" ? "fail"
        : raw === "pass" || raw === "passed" ? "pass"
          : raw === "running" || raw === "started" ? "running"
            : "pending";
      const duration = Number(item.durationMs);
      return {
        gate,
        status,
        detail: item.detail == null ? null : String(item.detail),
        durationMs: Number.isFinite(duration) && item.durationMs != null ? Math.max(0, duration) : null,
      };
    })
    .filter(Boolean);
}

/**
 * Merge the server's structured gate result into a running transition.
 * Returns null when the failure is not a gate refusal, so the board's normal error path can own it.
 * @param {any} transition @param {any} response
 */
export function applyGateResponse(transition, response) {
  if (!transition) return null;
  const now = Date.now();
  const incoming = normalizeGateChecks(response?.gates);
  if (response?.ok) {
    const checks = incoming.length
      ? incoming.map((check) => check.status === "running" || check.status === "pending" ? { ...check, status: "pass" } : check)
      : transition.checks.map((check) => ({ ...check, status: check.status === "fail" ? "fail" : "pass" }));
    const failed = checks.some((check) => check.status === "fail");
    return { ...transition, stage: failed ? "blocked" : "passed", checks, error: failed ? String(response?.error ?? "") : "", updatedAt: now };
  }
  if (response?.blocked) {
    const checks = incoming.length
      ? incoming
      : transition.checks.map((check) => ({ ...check, status: "fail" }));
    const failed = checks.find((check) => check.status === "fail");
    return {
      ...transition,
      stage: "blocked",
      checks,
      error: String(response?.error ?? failed?.detail ?? ""),
      updatedAt: now,
    };
  }
  return null;
}

/** @param {string} status */
function statusWord(status) {
  if (status === "pass") return "Passed";
  if (status === "fail") return "Failed";
  if (status === "running") return "Running";
  return "Pending";
}

/** @param {any[]} checks */
function renderCheckList(checks) {
  const list = el("ul", "gate-check-list");
  for (const check of checks) {
    const item = el("li", "gate-check");
    item.dataset.status = String(check.status ?? "pending");
    item.dataset.gate = String(check.gate ?? "");
    const line = el("div", "gate-check-line");
    const mark = el("span", "gate-mark");
    mark.setAttribute("aria-hidden", "true");
    line.append(mark);
    line.append(el("span", "gate-name", String(check.gate ?? "")));
    line.append(el("span", "gate-status-word", statusWord(String(check.status ?? "pending"))));
    if (check.durationMs != null && Number.isFinite(Number(check.durationMs))) {
      line.append(el("span", "gate-elapsed", `${Math.max(0, Math.round(Number(check.durationMs)))} ms`));
    }
    item.append(line);
    if (check.detail != null && String(check.detail) !== "") {
      item.append(el("div", "gate-detail", String(check.detail)));
    }
    list.append(item);
  }
  return list;
}

/** @param {any} transition */
function progressState(transition) {
  const checks = Array.isArray(transition?.checks) ? transition.checks : [];
  const total = checks.length;
  if (!total) return null;
  const completed = checks.filter((check) => check.status === "pass" || check.status === "fail").length;
  const failed = checks.some((check) => check.status === "fail") || transition.stage === "blocked";
  const complete = !failed && checks.every((check) => check.status === "pass");
  return {
    total,
    percent: Math.round((completed / total) * 100),
    state: failed ? "failed" : complete ? "complete" : "running",
  };
}

/** @param {any} transition */
export function renderProgressRule(transition) {
  const progress = progressState(transition);
  if (!progress) return null;
  const track = el("div", "gate-progress");
  track.dataset.state = progress.state;
  track.setAttribute("aria-hidden", "true");
  const bar = el("span", "gate-progress-bar");
  bar.style.width = `${progress.percent}%`;
  track.append(bar);
  return track;
}

/**
 * Render the compact gate runner state inside a ticket card.
 * @param {any} transition
 * @param {{ onDismiss?: () => void }} [options]
 */
export function renderGateTransition(transition, options = {}) {
  if (!transition) return null;
  const root = el("div", "gate-transition");
  root.dataset.state = transition.stage;
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  root.setAttribute("aria-atomic", "false");
  if (transition.ticketId) root.id = `gate-transition:${transition.ticketId}`;

  if (transition.stage === "passed") {
    root.append(el("div", "gate-complete-note", movedText(String(transition.to ?? ""), (transition.checks ?? []).length)));
    return root;
  }

  const head = el("div", "gate-transition-head");
  const actor = el("span", "gate-actor", actorLabel(transition.actor));
  const destination = el("span", "gate-destination", destinationText(String(transition.to ?? "")));
  head.append(actor, destination);
  if (transition.stage === "blocked" && options.onDismiss) {
    head.append(textButton({
      id: `gate-dismiss:${transition.ticketId ?? ""}`,
      label: "Dismiss",
      title: "Dismiss gate details",
      ariaLabel: "Dismiss gate details",
      className: "gate-dismiss",
      onClick: options.onDismiss,
    }));
  }
  root.append(head);

  const allChecks = Array.isArray(transition.checks) ? transition.checks : [];
  const blocked = transition.stage === "blocked";
  const checks = blocked ? allChecks.filter((check) => check.status === "fail") : allChecks;
  if (checks.length) root.append(renderCheckList(checks));
  else if (!blocked) root.append(tiny("No gates configured for this move."));

  if (blocked && transition.error) {
    const shown = checks.some((check) => check.detail != null && String(check.detail) === String(transition.error));
    if (!shown) root.append(el("div", "gate-detail gate-transition-error", String(transition.error)));
  }
  const progress = renderProgressRule(transition);
  if (progress) root.append(progress);
  return root;
}

export const HANDOFF_PHASES = ["requested", "collecting", "spawning", "verifying", "awaiting-archive"];

const HANDOFF_PHASE_TITLES = {
  requested: "Requested",
  collecting: "Collecting context",
  spawning: "Starting next thread",
  verifying: "Verifying next thread",
  "awaiting-archive": "Awaiting archive",
};

/** @param {string | null | undefined} status */
export function normalizeHandoffPhase(status) {
  const value = String(status ?? "");
  if (value === "handing-off" || value === "running") return "collecting";
  return value;
}

/** @param {any} job */
export function handoffPhaseChecks(job) {
  const phase = normalizeHandoffPhase(job?.status);
  const index = HANDOFF_PHASES.indexOf(phase);
  if (index < 0) return null;
  const checks = HANDOFF_PHASES.map((id, at) => {
    const status = at < index ? "pass" : at === index ? "running" : "pending";
    let detail = null;
    if (id === "collecting" && at === index) {
      const total = Number(job?.total ?? 0);
      const done = Number(job?.done ?? 0);
      if (total > 0) detail = `${job?.consolidate ? "Consolidating" : "Collecting"} ${done} of ${total}`;
    } else if (id === "awaiting-archive" && at === index) {
      detail = "Waiting for source threads to settle";
    }
    return { gate: id, status, detail, durationMs: null };
  });
  return { phase, checks };
}

/**
 * Render a handoff or rollover job with the same quiet inline step inset as gate progress.
 * @param {any} job
 * @param {{ id?: string, prefix?: string, error?: string | null }} [ticket]
 */
export function renderHandoffTransition(job, ticket = {}) {
  const parsed = handoffPhaseChecks(job);
  if (!parsed) return null;
  const root = el("div", "gate-transition handoff-transition");
  root.dataset.state = "running";
  root.dataset.phase = parsed.phase;
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  root.setAttribute("aria-atomic", "false");
  if (ticket.id) root.id = `handoff-transition:${ticket.id}`;
  const head = el("div", "gate-transition-head");
  head.append(el("span", "gate-actor", "Handoff"));
  head.append(el("span", "gate-destination", HANDOFF_PHASE_TITLES[/** @type {keyof typeof HANDOFF_PHASE_TITLES} */ (parsed.phase)] ?? parsed.phase));
  root.append(head);
  root.append(renderCheckList(parsed.checks));
  if (ticket.error) root.append(el("div", "gate-detail gate-transition-error", String(ticket.error)));
  const progress = renderProgressRule({ stage: "running", checks: parsed.checks });
  if (progress) root.append(progress);
  return root;
}

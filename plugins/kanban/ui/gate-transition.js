// @ts-check
// Transitional gate runner states shown on a moving ticket card.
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
function gateName(spec) {
  if (typeof spec === "string") return spec;
  if (spec && typeof spec === "object") return String(spec.type ?? "");
  return "";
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
    .map((gate) => ({ gate, status: /** @type {const} */ ("running"), detail: /** @type {string | null} */ (null) }));
  return {
    ticketId: ticket.id,
    from,
    to,
    resolution,
    skipGates,
    stage: "running",
    checks,
    error: "",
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
      const status = item.status === "fail" ? "fail" : item.status === "pass" ? "pass" : "running";
      return { gate, status, detail: item.detail == null ? null : String(item.detail) };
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
  const incoming = normalizeGateChecks(response?.gates);
  if (response?.ok) {
    const checks = incoming.length
      ? incoming.map((check) => check.status === "running" ? { ...check, status: "pass" } : check)
      : transition.checks.map((check) => ({ ...check, status: check.status === "fail" ? "fail" : "pass" }));
    const failed = checks.some((check) => check.status === "fail");
    return { ...transition, stage: failed ? "blocked" : "passed", checks, error: failed ? String(response?.error ?? "") : "" };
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
    };
  }
  return null;
}

/** @param {any} transition */
function headingText(transition) {
  const from = TITLES[transition.from] ?? transition.from;
  const to = TITLES[transition.to] ?? transition.to;
  const move = `${from} → ${to}`;
  if (transition.stage === "running") return transition.skipGates ? `Moving: ${move}` : `Checking gates: ${move}`;
  if (transition.stage === "passed") return transition.checks.length ? `Gates passed: ${move}` : `Moved: ${move}`;
  return transition.checks.length ? `Gates blocked: ${move}` : `Move blocked: ${move}`;
}

/** @param {string} status */
function statusWord(status) {
  if (status === "pass") return "Passed";
  if (status === "fail") return "Blocked";
  return "Running";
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

  const head = el("div", "gate-transition-head");
  head.append(tiny(headingText(transition), "gate-transition-title strong"));
  if (options.onDismiss) {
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

  if (transition.checks.length) {
    const list = el("ul", "gate-check-list");
    for (const check of transition.checks) {
      const item = el("li", "gate-check");
      item.dataset.status = check.status;
      const mark = el("span", "gate-mark");
      mark.setAttribute("aria-hidden", "true");
      const name = el("code", "gate-name", String(check.gate));
      const word = el("span", "gate-status-word", statusWord(check.status));
      const line = el("div", "gate-check-line");
      line.append(mark, name, word);
      item.append(line);
      if (check.detail) {
        const detail = el("div", "gate-detail", String(check.detail));
        item.append(detail);
      }
      list.append(item);
    }
    root.append(list);
  } else if (transition.stage === "running") {
    root.append(tiny(transition.skipGates ? "Moving the ticket…" : "No gates configured for this move."));
  }

  if (transition.stage === "blocked" && transition.error) {
    const shown = transition.checks.some((check) => check.detail && String(check.detail) === transition.error);
    if (!shown) root.append(el("div", "gate-detail gate-transition-error", transition.error));
  }
  return root;
}

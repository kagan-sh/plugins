// @ts-check
// Three-axis failure taxonomy mapped to one of three escalation actions.

export const FAILURE_AXES = {
  owner: ["agent", "human", "system", "external"],
  scope: ["ticket", "project", "host", "system"],
  recoverability: ["retryable", "recoverable", "needs-human", "fatal"],
};

export const FAILURE_ACTION = {
  Continue: "DegradeContinue",
  Ticket: "TicketHard",
  System: "SystemHard",
};

const OWNER_ALIAS = { worker: "agent", supervisor: "agent", user: "human", operator: "human", infra: "system", infrastructure: "system", host: "system" };
const SCOPE_ALIAS = { thread: "ticket", board: "project", global: "system" };
const RECOVERY_ALIAS = { retry: "retryable", transient: "retryable", reversible: "recoverable", human: "needs-human", terminal: "fatal", unrecoverable: "fatal" };

export function classifyFailure(input = {}) {
  let owner = String(input.owner ?? "agent");
  let scope = String(input.scope ?? "ticket");
  let recoverability = String(input.recoverability ?? "recoverable");
  owner = OWNER_ALIAS[owner] ?? owner;
  scope = SCOPE_ALIAS[scope] ?? scope;
  recoverability = RECOVERY_ALIAS[recoverability] ?? recoverability;
  if (!FAILURE_AXES.owner.includes(owner)) throw new Error(`Unknown failure owner ${owner}`);
  if (!FAILURE_AXES.scope.includes(scope)) throw new Error(`Unknown failure scope ${scope}`);
  if (!FAILURE_AXES.recoverability.includes(recoverability)) throw new Error(`Unknown failure recoverability ${recoverability}`);
  let action;
  if (owner === "system" || scope === "project" || scope === "host" || scope === "system" || recoverability === "fatal") {
    action = FAILURE_ACTION.System;
  } else if (owner === "human" || owner === "external" || recoverability === "needs-human" || scope === "ticket") {
    // A ticket-scoped failure stops that ticket, not the whole board.
    if (owner === "agent" && scope === "ticket" && (recoverability === "retryable" || recoverability === "recoverable")) action = FAILURE_ACTION.Continue;
    else action = FAILURE_ACTION.Ticket;
  } else action = FAILURE_ACTION.Ticket;
  return {
    owner, scope, recoverability, action,
    reason: input.reason ? String(input.reason) : null,
    retryable: action === FAILURE_ACTION.Continue,
    needsHuman: action === FAILURE_ACTION.Ticket,
    systemWide: action === FAILURE_ACTION.System,
  };
}

/** Failure classification for a thrown error, with optional caller hints. */
export function classifyError(error, hints = {}) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const hintsOwner = hints.owner;
  const hintsScope = hints.scope;
  if (hintsOwner || hintsScope || hints.recoverability) {
    return { ...classifyFailure({ owner: hintsOwner ?? "agent", scope: hintsScope ?? "ticket", recoverability: hints.recoverability ?? "recoverable", reason: message }), message };
  }
  if (/database|sqlite|disk|permission|eacces|enospc|host|plugin/i.test(message)) {
    return { ...classifyFailure({ owner: "system", scope: "system", recoverability: "fatal", reason: message }), message };
  }
  if (/mode changed|epoch/i.test(message)) {
    return { ...classifyFailure({ owner: "system", scope: "project", recoverability: "needs-human", reason: message }), message };
  }
  if (/no handoff|goal and verified|stale|window/i.test(message)) {
    return { ...classifyFailure({ owner: "agent", scope: "ticket", recoverability: "retryable", reason: message }), message };
  }
  return { ...classifyFailure({ owner: "agent", scope: "ticket", recoverability: "recoverable", reason: message }), message };
}

export const failureTaxonomy = classifyFailure;
export const FAILURE_TAXONOMY = FAILURE_AXES;
export const DEGRADE_CONTINUE = FAILURE_ACTION.Continue;
export const TICKET_HARD = FAILURE_ACTION.Ticket;
export const SYSTEM_HARD = FAILURE_ACTION.System;

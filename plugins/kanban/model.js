// @ts-check

import { acceptanceCriteria, isGated, startProblem, stageInvariantProblem } from "./rules.js";

export const STAGES = ["backlog", "in-progress", "review", "done"];
export const TITLES = { backlog: "Backlog", "in-progress": "In progress", review: "Review", done: "Done" };
export const NEXT = { backlog: "in-progress", "in-progress": "review", review: "done", done: null };

export function stage(value) {
  if (!STAGES.includes(value)) throw new Error(`Unknown stage ${value}`);
  return value;
}

export function text(value, name, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${name} must contain 1–${max} characters`);
  return value.trim();
}

export function attention(thread) {
  if (thread.indicator) {
    if (thread.indicator === "needs") return "Needs you";
    if (thread.indicator === "failed") return "Failed";
    if (thread.indicator === "unread") return "New reply";
    return null;
  }
  if (thread.status === "error") return "Failed";
  if ((thread.lastReadAt ?? 0) < thread.latestAttentionAt) return "New reply";
  return null;
}

export function needsYou(ticket) {
  const handoff = ticket.handoff;
  const failed = Boolean(handoff && (handoff.status === "failed" || handoff.error));
  const archive = handoff?.status === "awaiting-archive";
  return Boolean(ticket.proposed || ticket.pendingStage || failed || archive || ticket.blockedReason || ticket.budgetLimited || ticket.threads.some(attention));
}

export function target(threads) {
  return [...threads].sort((a, b) => Number(Boolean(attention(b))) - Number(Boolean(attention(a))) || b.updatedAt - a.updatedAt)[0] ?? null;
}

export function ticketMatches(ticket, search) {
  const words = `#${ticket.number} ${ticket.title} ${ticket.threads.map(t => t.title).join(" ")}`.toLowerCase();
  return words.includes(search.trim().toLowerCase());
}

const ALWAYS_WORKING = new Set(["starting", "running", "stopping"]);

/** True while a thread is starting/stopping or actively mid-turn (an alive `active` ACP thread with `busy !== true` is idle). */
export function threadIsWorking(thread) {
  if (!thread) return false;
  const status = String(thread.status ?? "");
  if (ALWAYS_WORKING.has(status)) return true;
  if (status === "active") return thread.busy === true;
  return false;
}

/** Display status for status marks: maps an alive-but-idle `active` thread (`busy !== true`) to `"idle"` so it does not spin. */
export function threadDisplayStatus(thread) {
  if (!thread) return "idle";
  const status = String(thread.status ?? "idle");
  if (status === "active" && thread.busy !== true) return "idle";
  return status;
}

/** The start gate computed by board data, or the shared rule for a ticket that carries its description. */
function startIssue(ticket) {
  return Object.hasOwn(ticket, "startProblem") ? ticket.startProblem : startProblem(ticket);
}

/** A Done ticket's threads are archived; these are the ones leaving Done brings back. */
export function handoffSources(ticket) {
  return ticket.stage === "done" ? (ticket.archivedByDone ?? []) : (ticket.threads ?? []);
}

/** The facts a proposed move must still match when it is accepted. */
export function moveScope(ticket) {
  const links = (ticket.links ?? ticket.threads ?? []).map(link => link.threadId ?? link.id).sort();
  const blockers = (ticket.blockedBy ?? []).map(blocker => [blocker.id, blocker.stage]).sort();
  return JSON.stringify({
    stage: ticket.stage,
    title: ticket.title,
    description: ticket.description,
    parent: ticket.parentId ?? null,
    threads: links,
    blockers,
  });
}

/** Null while the proposal still matches the ticket; otherwise why acceptance must be refused. */
export function pendingScopeProblem(ticket) {
  if (!ticket.pendingStage) return null;
  if (!ticket.pendingScope) return "This move was proposed before the ticket could be checked. Dismiss it and request a fresh confirmation.";
  if (ticket.pendingScope !== moveScope(ticket)) return "This ticket changed after the move was proposed. Dismiss it and request a fresh confirmation.";
  return null;
}

/** Where a ticket sits in its project's Backlog, or null outside Backlog. */
export function backlogRank(tickets, id) {
  const ticket = tickets.find(item => item.id === id);
  if (!ticket || ticket.stage !== "backlog") return null;
  const list = tickets.filter(item => item.projectId === ticket.projectId && item.stage === "backlog").sort(backlogOrder);
  const position = list.findIndex(item => item.id === id) + 1;
  return position ? { position, of: list.length } : null;
}

/** Gate only; WIP and blocker warnings come from the move. */
export function planMove(ticket, stage, resolution = "done") {
  if (!STAGES.includes(stage)) return { action: "refuse", reason: `Unknown stage ${stage}` };
  if (resolution !== "done" && resolution !== "wont-do") return { action: "refuse", reason: "Unknown resolution" };
  if (resolution === "wont-do" && stage !== "done") return { action: "refuse", reason: "Won't do only applies to a move to Done" };
  if (ticket.stage === stage && (stage !== "done" || (ticket.resolution ?? "done") === resolution)) return { action: "ignore" };
  const invariant = stageInvariantProblem(ticket.stage, stage, { resolution });
  if (invariant) return { action: "refuse", reason: invariant };
  const problem = isGated(ticket.stage, stage, resolution) ? startIssue(ticket) : null;
  if (problem) return { action: "refuse", reason: `Can't start #${ticket.number}: ${problem}.` };
  const live = handoffSources(ticket).length > 0 || Boolean(ticket.threadsUnknown);
  if (stage === "done" && ticket.stage !== "done" && live) return { action: "confirm-done", stage, resolution };
  if (resolution !== "wont-do" && (stage === "in-progress" || stage === "review") && live) return { action: "handoff", stage, resolution };
  return { action: "move", stage, resolution };
}

/**
 * Sources stay live until Archive sources; collecting each source's handoff
 * needs host threads.send and threads.output, which are not on main yet.
 * @param {{ sources?: string[], nextThreadId?: string | null, threads: Record<string, { onTicket?: boolean, archived?: boolean }> }} input
 */
export function planHandoff(input) {
  const ids = [...new Set(input.sources ?? [])];
  const nextThreadId = input.nextThreadId || null;
  if (nextThreadId && ids.includes(nextThreadId)) {
    return { action: "refuse", reason: "The new thread cannot be one of its own sources", archive: [] };
  }
  if (nextThreadId) {
    const archive = ids.filter(id => id !== nextThreadId && input.threads[id]?.onTicket && !input.threads[id]?.archived);
    return { action: "resume", nextThreadId, archive };
  }
  if (!ids.length || ids.length > 50) return { action: "refuse", reason: "Pick between 1 and 50 source threads", archive: [] };
  for (const id of ids) {
    const thread = input.threads[id];
    if (!thread?.onTicket) return { action: "refuse", reason: "Every source must be on the ticket", archive: [] };
    if (thread.archived) return { action: "refuse", reason: "Every source must be live", archive: [] };
  }
  return { action: "spawn", archive: ids };
}

export function withSettleStep(done, step) {
  return { ...done, [step]: true };
}

/** @param {any} [options] @param {any} [saved] */
export function resolveHandoffOptions(options = {}, saved = null) {
  if (saved?.status === "awaiting-archive") {
    return { action: "refuse", reason: "Archive the previous handoff sources first" };
  }
  if (saved?.nextThreadId) {
    const sources = [...new Set(saved.sources ?? [])].filter(id => id !== saved.nextThreadId);
    return {
      action: "resume",
      persona: saved.persona ?? null,
      prompt: saved.prompt ?? "",
      consolidate: Boolean(saved.consolidate),
      sourceThreadIds: sources,
      nextThreadId: saved.nextThreadId,
    };
  }
  const sources = [...new Set(options.sourceThreadIds ?? [])];
  const nextThreadId = options.nextThreadId ?? null;
  if (nextThreadId && sources.includes(nextThreadId)) {
    return { action: "refuse", reason: "The new thread cannot be one of its own sources" };
  }
  return {
    action: "spawn",
    persona: options.persona ?? null,
    prompt: options.prompt ?? "",
    consolidate: Boolean(options.consolidate),
    sourceThreadIds: sources,
    nextThreadId: null,
  };
}

export function descriptionPreview(text, max = 240) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max).trimEnd()}…`;
}

export function commentWhen(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return "";
  return new Date(Number(ms)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Paste only; the person still presses Enter to send. */
export function threadStartupInput({ personaText = null, prompt = "", ticketId }) {
  const parts = [];
  if (personaText && String(personaText).trim()) parts.push(String(personaText).trim());
  if (prompt && String(prompt).trim()) parts.push(String(prompt).trim());
  parts.push(`Run kg kanban ticket show ${ticketId} first; read its description and comments.`);
  return parts.join("\n\n");
}

export function pendingMoveControls(ticket, prefix) {
  if (!ticket.pendingStage) return null;
  const actions = [
    { id: `${prefix}:accept-move`, kind: "accept", label: "Accept" },
    { id: `${prefix}:dismiss-move`, kind: "dismiss", label: "Dismiss" },
  ];
  if (ticket.pendingStage === "done") actions.push({ id: `${prefix}:wont`, kind: "wont-do", label: "Won't do" });
  return { prompt: `Move to ${TITLES[ticket.pendingStage]}?`, actions };
}

export function moveWarning(moved) {
  return moved && typeof moved.warning === "string" ? moved.warning : "";
}

/** A handoff left as running when the process died becomes a failed job Retry can finish. */
export function failInterruptedHandoff(row) {
  if (!["running", "handing-off", "requested", "collecting", "spawning", "verifying"].includes(String(row.status))) return row;
  const error = row.error == null || String(row.error).trim() === ""
    ? "Interrupted before the handoff finished"
    : String(row.error);
  return { ...row, status: "failed", error };
}

/** @param {{proposed: boolean, rank: number | null, number: number}} a @param {{proposed: boolean, rank: number | null, number: number}} b @param {(a: any, b: any) => number} [tie] */
export function backlogOrder(a, b, tie = () => 0) {
  return Number(b.proposed) - Number(a.proposed) || (a.rank ?? Infinity) - (b.rank ?? Infinity) || tie(a, b) || a.number - b.number;
}

/** @param {{rank: number | null, number: number}} a @param {{rank: number | null, number: number}} b */
export function rankOrder(a, b) {
  return (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.number - b.number;
}

/** @param {readonly {id: string, rank: number | null}[]} others @param {{top?: true, bottom?: true, before?: string, after?: string}} place */
export function rankFor(others, place) {
  const ranks = others.map(item => item.rank).filter(rank => rank !== null);
  if ("top" in place && place.top) return ranks.length ? Math.min(...ranks) - 1 : 1;
  if ("bottom" in place && place.bottom) return ranks.length ? Math.max(...ranks) + 1 : 1;
  const anchorId = "before" in place && place.before ? place.before : place.after;
  const at = others.findIndex(item => item.id === anchorId);
  if (at < 0) throw new Error("That ticket is not in this Backlog.");
  const anchor = others[at].rank;
  if (anchor === null) return null;
  const neighbour = others[at + ("before" in place && place.before ? -1 : 1)]?.rank;
  if (neighbour === undefined) return anchor + ("before" in place && place.before ? -1 : 1);
  if (neighbour === null) return null;
  const middle = (anchor + neighbour) / 2;
  return middle === anchor || middle === neighbour ? null : middle;
}

/** @param {any[]} tickets @param {string} stage @param {string} boardProjectId @param {string[]} shownIds */
export function sortColumn(tickets, stage, boardProjectId, shownIds) {
  const tie = (a, b) => {
    const place = (id) => id === boardProjectId ? -1 : Math.max(shownIds.indexOf(id), 0);
    return place(a.projectId) - place(b.projectId);
  };
  return [...tickets].sort(stage === "backlog"
    ? (a, b) => backlogOrder(a, b, tie)
    // Non-Backlog columns never sort by live activity: streaming thread.updatedAt ticks
    // must not move cards. Order by attention, then the stable stage entry time and number.
    : (a, b) => Number(needsYou(b)) - Number(needsYou(a))
      || (a.stageAt ?? a.createdAt ?? 0) - (b.stageAt ?? b.createdAt ?? 0)
      || a.number - b.number);
}

/** @param {any} ticket */
export function openBlockers(ticket) {
  return (ticket.blockedBy ?? []).filter(ref => ref.stage !== "done");
}

/** Why one ticket cannot link to another as its parent or blocker, or null when it can. */
export function linkProblem(ticket, other, verb = "nest") {
  if (ticket.id === other.id) return verb === "block" ? "A ticket can't block itself." : "A ticket can't be its own sub-ticket.";
  if (ticket.projectId !== other.projectId) return `#${other.number} is in another project.`;
  if (other.proposed) return `Accept #${other.number} before linking to it`;
  if (ticket.proposed) return `Accept #${ticket.number} before linking it`;
  return null;
}

/** @param {readonly any[]} tickets @param {string} ticketId @param {string} blockerId @param {Map<string, any>} [byId] */
export function canBlock(tickets, ticketId, blockerId, byId = new Map(tickets.map(ticket => [ticket.id, ticket]))) {
  const ticket = byId.get(ticketId);
  const blocker = byId.get(blockerId);
  if (!ticket || !blocker || linkProblem(ticket, blocker, "block") !== null) return false;
  const seen = new Set();
  const waiting = [blocker.id];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id === ticket.id) return false;
    if (seen.has(id)) continue;
    seen.add(id);
    waiting.push(...(byId.get(id)?.blockedBy ?? []).map(ref => ref.id));
  }
  return true;
}

/** @param {readonly any[]} children */
export function subTicketLine(children) {
  if (!children.length) return null;
  const wont = children.filter(child => child.stage === "done" && child.resolution === "wont-do").length;
  const done = children.filter(child => child.stage === "done" && child.resolution !== "wont-do").length;
  const noun = children.length === 1 ? "sub-ticket" : "sub-tickets";
  return `${done} of ${children.length} ${noun} done${wont ? ` · ${wont} won't do` : ""}`;
}

/** Thread status from `threads.list` only. Idle tickets stay quiet. Pending is a status, not a model. */
export function threadStatusLine(threads) {
  let working = 0;
  let pending = 0;
  let need = 0;
  for (const thread of threads ?? []) {
    if (threadIsWorking(thread)) working += 1;
    else if (thread.status === "pending") pending += 1;
    if (attention(thread)) need += 1;
  }
  const parts = [];
  if (working) parts.push(`${working} working`);
  if (pending) parts.push(`${pending} pending`);
  if (need) parts.push(`${need} ${need === 1 ? "needs" : "need"} you`);
  return parts.length ? `Thread status · ${parts.join(" · ")}` : null;
}

/** @param {string} description @param {string | null} kind @param {{done: number, total: number} | null} [counted] */
export function criteriaLine(description, kind, counted = acceptanceCriteria(description)) {
  if (!counted || (counted.total === 0 && kind !== "story")) return null;
  return `AC ${counted.done}/${counted.total}`;
}

/** @param {{title?: string, id?: string}} thread @param {string} search */
export function threadMatches(thread, search) {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return `${thread.title ?? ""} ${thread.id ?? ""}`.toLowerCase().includes(needle);
}

/** @param {string} payload */
export function parseDrag(payload) {
  const text = String(payload ?? "");
  const split = text.indexOf(":");
  if (split < 1) return null;
  const kind = text.slice(0, split);
  const id = text.slice(split + 1);
  if ((kind !== "ticket" && kind !== "thread") || !id) return null;
  return { kind, id };
}

const IGNORE = { action: "ignore", label: "" };

/** @param {string} reason */
function refuse(reason) {
  return { action: "refuse", reason, label: reason };
}

/** @param {readonly {id: string, projectId: string, proposed?: boolean, parentId?: string | null}[]} tickets @param {string} childId @param {string} parentId @param {Map<string, any>} [byId] */
export function canNest(tickets, childId, parentId, byId = new Map(tickets.map(ticket => [ticket.id, ticket]))) {
  const child = byId.get(childId);
  const parent = byId.get(parentId);
  if (!child || !parent || linkProblem(child, parent) !== null) return false;
  for (let at = parent; at; at = at.parentId ? byId.get(at.parentId) : undefined) {
    if (at.id === child.id) return false;
  }
  return true;
}

/**
 * All parent, child and blocker candidates for one ticket in one pass.
 * @param {readonly any[]} tickets
 * @param {any} ticket
 * @param {Map<string, any>} [byId]
 */
export function linkChoices(tickets, ticket, byId = new Map(tickets.map(item => [item.id, item]))) {
  const children = new Map();
  const blocksBy = new Map();
  for (const item of tickets) {
    if (item.parentId) {
      const list = children.get(item.parentId);
      if (list) list.push(item); else children.set(item.parentId, [item]);
    }
    for (const blocker of item.blockedBy ?? []) {
      const list = blocksBy.get(blocker.id);
      if (list) list.push(item); else blocksBy.set(blocker.id, [item]);
    }
  }
  const descendants = new Set();
  const childStack = [ticket.id];
  for (let id = childStack.pop(); id !== undefined; id = childStack.pop()) {
    for (const child of children.get(id) ?? []) {
      if (descendants.has(child.id)) continue;
      descendants.add(child.id);
      childStack.push(child.id);
    }
  }
  const ancestors = new Set();
  for (let at = ticket.parentId ? byId.get(ticket.parentId) : null; at; at = at.parentId ? byId.get(at.parentId) : null) {
    if (ancestors.has(at.id)) break;
    ancestors.add(at.id);
  }
  const covered = new Set();
  const blockStack = [ticket.id];
  for (let id = blockStack.pop(); id !== undefined; id = blockStack.pop()) {
    for (const blocked of blocksBy.get(id) ?? []) {
      if (covered.has(blocked.id)) continue;
      covered.add(blocked.id);
      blockStack.push(blocked.id);
    }
  }
  const parentChoices = [];
  const childChoices = [];
  const blockerChoices = [];
  for (const item of tickets) {
    if (item.id === ticket.id) continue;
    if (!ticket.parentId && linkProblem(ticket, item) === null && !descendants.has(item.id)) parentChoices.push(item);
    if (!item.parentId && linkProblem(item, ticket) === null && !ancestors.has(item.id)) childChoices.push(item);
    if (linkProblem(ticket, item, "block") === null && !covered.has(item.id)) blockerChoices.push(item);
  }
  return { parentChoices, childChoices, blockerChoices };
}

/** Lookup maps shared by one board snapshot's drag and detail checks. */
export function boardIndex(tickets, loose = []) {
  const byId = new Map();
  const children = new Map();
  const threadHome = new Map();
  const threadProject = new Map();
  for (const ticket of tickets) {
    byId.set(ticket.id, ticket);
    if (ticket.parentId) {
      const list = children.get(ticket.parentId);
      if (list) list.push(ticket); else children.set(ticket.parentId, [ticket]);
    }
    for (const thread of ticket.threads ?? []) {
      threadHome.set(thread.id, ticket);
      threadProject.set(thread.id, thread.projectId ?? ticket.projectId);
    }
  }
  const looseById = new Map();
  for (const thread of loose) {
    looseById.set(thread.id, thread);
    threadProject.set(thread.id, thread.projectId);
  }
  return { byId, children, threadHome, threadProject, looseById };
}

/** @param {string} threadId @param {readonly any[]} tickets @param {readonly any[]} loose @param {ReturnType<typeof boardIndex>} [index] */
function projectOfThread(threadId, tickets, loose, index) {
  if (index) return index.threadProject.get(threadId) ?? null;
  for (const ticket of tickets) {
    const thread = (ticket.threads ?? []).find(item => item.id === threadId);
    if (thread) return thread.projectId ?? ticket.projectId;
  }
  return loose.find(thread => thread.id === threadId)?.projectId ?? null;
}

/** @param {any} ticket @param {string} stage */
function moveDecision(ticket, stage) {
  if (ticket.proposed) return refuse("Accept the proposed ticket first");
  if (ticket.stage === stage) return IGNORE;
  const invariant = stageInvariantProblem(ticket.stage, stage, { resolution: "done" });
  if (invariant) return refuse(invariant);
  const problem = isGated(ticket.stage, stage, "done") ? startIssue(ticket) : null;
  if (problem) return refuse(`Can't start #${ticket.number}: ${problem}.`);
  return { action: "move", id: ticket.id, stage, label: `Drop to move to ${TITLES[stage]}` };
}

/** @param {string} threadId @param {any} card @param {readonly any[]} tickets @param {readonly any[]} loose @param {any} [index] */
function dropThreadOnCard(threadId, card, tickets, loose, index) {
  if ((card.threads ?? []).some(thread => thread.id === threadId)) return IGNORE;
  if (card.proposed || card.stage === "done") return refuse("Accept or reopen the ticket before attaching a thread");
  const projectId = projectOfThread(threadId, tickets, loose, index);
  if (projectId && projectId !== card.projectId) return refuse("Attach a thread from the same project as the ticket");
  return { action: "attach", ticketId: card.id, threadId, label: "Drop to add the thread" };
}

/**
 * Card is the innermost drop target: other ticket drops still move to its stage.
 * Top and bottom of a Backlog card rank; middle nests when allowed.
 * @param {string} payload @param {"top"|"middle"|"bottom"|null} side @param {any} card @param {readonly any[]} tickets @param {readonly any[]} [loose] @param {any} [index]
 */
export function dropOnCard(payload, side, card, tickets, loose = [], index = null) {
  if (!side) return IGNORE;
  const parsed = parseDrag(payload);
  if (!parsed || !card) return IGNORE;
  if (parsed.kind === "thread") return dropThreadOnCard(parsed.id, card, tickets, loose, index);
  const dragged = index ? index.byId.get(parsed.id) : tickets.find(ticket => ticket.id === parsed.id);
  if (!dragged || dragged.id === card.id) return IGNORE;
  if (dragged.proposed) return refuse("Accept the proposed ticket first");
  if (side !== "middle" && dragged.stage === "backlog" && card.stage === "backlog" && dragged.projectId === card.projectId && !card.proposed) {
    const above = side === "top";
    return {
      action: "rank",
      id: dragged.id,
      place: above ? { before: card.id } : { after: card.id },
      label: `Drop to rank it ${above ? "above" : "below"} #${card.number}`,
    };
  }
  if (side === "middle" && canNest(tickets, dragged.id, card.id, index?.byId)) {
    return { action: "nest", id: dragged.id, parentId: card.id, label: "Drop to make it a sub-ticket" };
  }
  return moveDecision(dragged, card.stage);
}

/** @param {string} payload @param {string} stage @param {readonly any[]} tickets @param {any} [index] */
export function dropOnColumn(payload, stage, tickets, index = null) {
  const parsed = parseDrag(payload);
  if (!parsed || !STAGES.includes(stage)) return IGNORE;
  if (parsed.kind === "thread") {
    if (stage === "done") return refuse("Create a ticket before moving it to Done");
    const home = index ? index.threadHome.get(parsed.id) : tickets.find(ticket => (ticket.threads ?? []).some(thread => thread.id === parsed.id));
    if (home?.stage === stage) return IGNORE;
    const label = stage === "backlog" ? "Drop to make a ticket" : `Drop to make a ticket in ${TITLES[stage]}`;
    return { action: "create", threadId: parsed.id, stage, label };
  }
  const dragged = index ? index.byId.get(parsed.id) : tickets.find(ticket => ticket.id === parsed.id);
  if (!dragged) return IGNORE;
  return moveDecision(dragged, stage);
}

/** @param {string} payload @param {readonly any[]} tickets @param {any} [index] */
export function dropOnLoose(payload, tickets, index = null) {
  const parsed = parseDrag(payload);
  if (!parsed || parsed.kind !== "thread") return IGNORE;
  const home = index ? index.threadHome.get(parsed.id) : tickets.find(ticket => (ticket.threads ?? []).some(thread => thread.id === parsed.id));
  if (!home) return IGNORE;
  return { action: "detach", threadId: parsed.id, label: "Drop to take it off its ticket" };
}

export function sidebarRows(projects, tickets, live, activeProject, expanded, collapsed, frozen = []) {
  const byId = new Map();
  for (const t of live) if (!t.archivedAt && t.visibility !== "hidden") byId.set(t.id, t);
  const linked = new Set();
  const ticketsByProject = new Map();
  for (const t of tickets) {
    for (const link of t.links) linked.add(link.threadId);
    const list = ticketsByProject.get(t.projectId);
    if (list) list.push(t); else ticketsByProject.set(t.projectId, [t]);
  }
  const looseByProject = new Map();
  for (const t of byId.values()) {
    if (linked.has(t.id)) continue;
    const list = looseByProject.get(t.projectId);
    if (list) list.push(t); else looseByProject.set(t.projectId, [t]);
  }
  const previous = new Map(frozen.map((id, ix) => [id, ix]));
  const rows = [];
  const place = { review: 0, "in-progress": 1, backlog: 2, thread: 3 };
  const rank = r => r.needs ? 0 : r.pinned ? 1 : 2 + r.place;
  const ordered = list => {
    const natural = [...list].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
    const known = natural.filter(r => previous.has(r.id)).sort((a, b) => previous.get(a.id) - previous.get(b.id));
    let ix = 0;
    return natural.map(r => previous.has(r.id) ? known[ix++] : r);
  };
  for (const project of projects) {
    const items = [];
    for (const t of ticketsByProject.get(project.id) ?? []) {
      if (t.stage === "done") continue;
      const threads = [];
      for (const link of t.links) {
        const thread = byId.get(link.threadId);
        if (thread) threads.push(thread);
      }
      // A Backlog ticket waits there until a thread works on it, so the list only shows it once one does.
      if (t.stage === "backlog" && !threads.length) continue;
      let updatedAt = t.updatedAt;
      for (const thread of threads) if (thread.updatedAt > updatedAt) updatedAt = thread.updatedAt;
      items.push({ kind: "ticket", id: t.id, ticket: { ...t, threads }, threads, thread: target(threads), depth: 0, place: place[t.stage], needs: needsYou({ ...t, threads }), pinned: threads.some(item => item.pinned), updatedAt });
    }
    const listed = new Map(items.map(r => [r.id, r]));
    const children = new Map();
    for (const item of items) {
      const parent = listed.get(item.ticket.parentId);
      if (!parent) continue;
      const list = children.get(parent.id);
      if (list) list.push(item); else children.set(parent.id, [item]);
    }
    const family = item => {
      for (const child of children.get(item.id) ?? []) {
        family(child);
        item.needs ||= child.needs;
        item.pinned ||= child.pinned;
        item.updatedAt = Math.max(item.updatedAt, child.updatedAt);
      }
    };
    for (const item of items) if (!listed.has(item.ticket.parentId)) family(item);
    const loose = (looseByProject.get(project.id) ?? []).map(t => ({ kind: "thread", id: t.id, thread: t, ticket: null, needs: Boolean(attention(t)), pinned: t.pinned, updatedAt: t.updatedAt, place: place.thread, depth: 0 }));
    if (!items.length && !loose.length && project.id !== activeProject) continue;
    rows.push({ kind: "project", id: project.id, project, needs: [...items, ...loose].filter(r => r.needs).length });
    if (collapsed.has(project.id)) continue;
    const emit = (item, depth) => {
      rows.push({ ...item, depth });
      if (!item.ticket) return;
      if (expanded.has(item.id)) for (const thread of item.threads) rows.push({ kind: "ticket-thread", id: `child:${thread.id}`, ticket: item.ticket, thread, depth: depth + 1, needs: Boolean(attention(thread)) });
      for (const child of ordered(children.get(item.id) ?? [])) emit(child, depth + 1);
    };
    const roots = [];
    for (const item of items) if (!listed.has(item.ticket.parentId)) roots.push(item);
    for (const item of ordered([...roots, ...loose])) emit(item, 0);
  }
  return rows;
}

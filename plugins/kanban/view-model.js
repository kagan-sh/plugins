// @ts-check
// Pure board and list view-model helpers shared by the pages and tests.
import { STAGES, needsYou, sortColumn, threadMatches, ticketMatches, commentWhen } from "./model.js";

export const HANDING_OFF = new Set(["handing-off", "running", "requested", "collecting", "spawning", "verifying"]);
export const STATUS_WORD = {
  pending: "Pending",
  idle: "Idle",
  starting: "Starting",
  active: "Working",
  stopping: "Stopping",
  error: "Failed",
  unread: "New reply",
};

/** @param {string} status */
export function statusWord(status) {
  return STATUS_WORD[/** @type {keyof typeof STATUS_WORD} */ (status)] ?? String(status);
}

/** @param {{projectId: string}} ticket @param {string | null} projectId @param {Set<string>} shown */
export function onBoard(ticket, projectId, shown) {
  return ticket.projectId === projectId || shown.has(ticket.projectId);
}

/** @param {{tickets: any[], loose: any[]}} data @param {string | null} projectId @param {Set<string>} shown @param {string} stage @param {string} [search] */
export function ticketsIn(data, projectId, shown, stage, search = "") {
  const own = data.tickets.filter(ticket => onBoard(ticket, projectId, shown) && ticket.stage === stage && ticketMatches(ticket, search));
  return sortColumn(own, stage, projectId, [...shown]);
}

/** @param {{tickets: any[], loose: any[]}} data @param {string | null} projectId @param {Set<string>} shown */
export function waitingTickets(data, projectId, shown) {
  return STAGES.flatMap(stage => ticketsIn(data, projectId, shown, stage, "").filter(ticket => !ticket.proposed && needsYou(ticket)));
}

/**
 * One pass over the board for a render: sorted columns, waiting tickets, loose threads and counts.
 * @param {{tickets: any[], loose: any[]}} data @param {string | null} projectId @param {Set<string>} shown @param {string} [search]
 */
export function boardView(data, projectId, shown, search = "") {
  const shownSet = shown instanceof Set ? shown : new Set(shown);
  const shownList = [...shownSet];
  const needle = search.trim().toLowerCase();
  const buckets = new Map(STAGES.map(stage => [stage, []]));
  let count = 0;
  for (const ticket of data.tickets) {
    if (!onBoard(ticket, projectId, shownSet)) continue;
    if (needle) {
      const words = `#${ticket.number} ${ticket.title} ${ticket.threads.map(item => item.title).join(" ")}`.toLowerCase();
      if (!words.includes(needle)) continue;
    }
    const bucket = buckets.get(ticket.stage);
    if (!bucket) continue;
    bucket.push(ticket);
    count += 1;
  }
  const columns = {};
  for (const stage of STAGES) columns[stage] = sortColumn(buckets.get(stage), stage, projectId, shownList);
  const waiting = STAGES.flatMap(stage => columns[stage].filter(ticket => !ticket.proposed && needsYou(ticket)));
  const loose = looseThreads(data, projectId, shownSet, search);
  const wipCount = data.tickets.filter(ticket => ticket.projectId === projectId && ticket.stage === "in-progress").length;
  return { columns, waiting, loose, count, wipCount };
}

/** @param {{tickets: any[], loose: any[]}} data @param {string | null} projectId @param {Set<string>} shown @param {string} [search] */
export function looseThreads(data, projectId, shown, search = "") {
  return data.loose.filter(thread => (thread.projectId === projectId || shown.has(thread.projectId)) && threadMatches(thread, search));
}

/** @param {{tickets: any[], loose: any[]}} data @param {string | null} projectId @param {Set<string>} shown @param {string} search */
export function ticketCount(data, projectId, shown, search) {
  return STAGES.reduce((sum, stage) => sum + ticketsIn(data, projectId, shown, stage, search).length, 0);
}

/** At most three lines of the description, with blank lines dropped. @param {string} text */
export function cardPreview(text) {
  const lines = String(text ?? "").split("\n").map(line => line.trim()).filter(Boolean);
  const joined = lines.slice(0, 3).join("\n") + (lines.length > 3 ? "\n…" : "");
  const trimmed = joined.trim();
  if (!trimmed) return null;
  return trimmed.length <= 160 ? trimmed : `${trimmed.slice(0, 160).trimEnd()}…`;
}

/**
 * Moves each project's threads on no ticket under one "Other threads" heading after its tickets.
 * @param {any[]} rows @param {Set<string>} collapsed
 */
export function withOtherThreads(rows, collapsed) {
  const out = [];
  let loose = [];
  let projectId = null;
  const flush = () => {
    if (!loose.length) return;
    const id = `other:${projectId}`;
    out.push({ kind: "other", id, count: loose.length, depth: 0 });
    if (!collapsed.has(id)) out.push(...loose);
    loose = [];
  };
  for (const row of rows) {
    if (row.project) { flush(); projectId = row.id; out.push(row); }
    else if (row.kind === "thread" && row.depth === 0) loose.push(row);
    else out.push(row);
  }
  flush();
  return out;
}

/** The actions a row's ··· menu offers: kagan's Pin and Archive, and Open ticket on board for a ticket. @param {any} row */
export function rowActions(row) {
  const ticket = row.kind === "ticket" || row.kind === "ticket-thread" ? row.ticket : null;
  const own = row.kind === "ticket" ? (row.threads ?? []) : row.thread ? [row.thread] : [];
  const actions = [];
  if (own.length) {
    const pinned = own.some(thread => thread.pinned);
    actions.push({ id: "pin", label: pinned ? "Unpin" : "Pin", threadIds: own.map(thread => thread.id), pinned: !pinned });
  }
  if (own.length === 1) actions.push({ id: "archive", label: "Archive", threadIds: [own[0].id] });
  if (ticket) actions.push({ id: "board", label: "Open ticket on board", projectId: ticket.projectId, ticketId: ticket.id });
  return actions;
}

/** "Nov 13, 09:05": the date without options and a 24-hour time. @param {number} ms */
export function stamp(ms) {
  const at = new Date(Number(ms));
  if (!Number.isFinite(at.getTime())) return "";
  const pad = n => String(n).padStart(2, "0");
  return `${commentWhen(at.getTime())}, ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** @param {any} comment */
export function commentAuthor(comment) {
  return comment.githubLogin ? `@${comment.githubLogin} on GitHub` : comment.persona ?? comment.threadId ?? "You";
}


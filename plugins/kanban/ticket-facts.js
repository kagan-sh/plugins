// @ts-check
// Parsed description facts kept by ticket, so a refresh parses only what changed.
import { criteriaProblem, descriptionFacts } from "./rules.js";

export const factCache = new Map();

/** @param {string} id */
export function forgetFacts(id) {
  factCache.delete(String(id));
}

/** @param {readonly string[]} projectIds @param {Set<string>} keepIds */
export function pruneFacts(projectIds, keepIds) {
  const projects = new Set(projectIds.map(String));
  for (const [id, entry] of factCache) {
    if (projects.has(entry.projectId) && !keepIds.has(id)) factCache.delete(id);
  }
}

/** @param {any} ticket */
function factsEntry(ticket) {
  const id = String(ticket.id);
  const updatedAt = Number(ticket.updated_at ?? ticket.updatedAt);
  const description = String(ticket.description ?? "");
  const kind = ticket.kind == null ? null : String(ticket.kind);
  const projectId = String(ticket.project_id ?? ticket.projectId ?? "");
  let entry = factCache.get(id);
  if (!entry || entry.updatedAt !== updatedAt || entry.description !== description || entry.kind !== kind) {
    entry = { projectId, updatedAt, description, kind, criteria: undefined, bugStart: undefined, parsed: false, bugParsed: false };
    factCache.set(id, entry);
  } else {
    entry.projectId = projectId;
  }
  return entry;
}

/**
 * The acceptance criteria and Backlog start problem for one ticket.
 * Description text is parsed at most once for the requested facts until the ticket changes.
 * @param {any} ticket
 * @param {{ criteria?: boolean, start?: boolean }} [needs]
 */
export function ticketFacts(ticket, needs = {}) {
  const entry = factsEntry(ticket);
  const needCriteria = needs.criteria !== false;
  const needStart = Boolean(needs.start);
  const needCriteriaParse = needCriteria || (needStart && entry.kind === "story");
  const needBug = needStart && entry.kind === "bug";
  if ((needCriteriaParse && !entry.parsed) || (needBug && !entry.bugParsed)) {
    const parsed = descriptionFacts(entry.description, { bug: needBug });
    if (!entry.parsed) {
      entry.criteria = parsed.criteria;
      entry.parsed = true;
    }
    if (needBug) {
      entry.bugStart = parsed.bugStart;
      entry.bugParsed = true;
    }
  }
  let startProblem = null;
  if (needStart) {
    if (entry.kind === "story") startProblem = criteriaProblem(entry.criteria);
    else if (entry.kind === "bug") startProblem = entry.bugStart ?? null;
  }
  return { acceptanceCriteria: needCriteria ? entry.criteria : undefined, startProblem };
}

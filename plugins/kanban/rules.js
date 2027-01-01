// @ts-check
// Delivery rules shared by the CLI, the store and the board.

export const KINDS = ["story", "bug", "task"];
export const ROLE_PROFILE_ROLES = ["implementer", "writer", "reviewer", "backlog", "supervisor"];
export const ROLE_PROFILE_LINKS = ["acp", "terminal"];
const ROLE_PROFILE_FIELDS = ["program", "link", "options"];

/** One coarse write-scope tag, trimmed and slash-normalized, or null when empty. */
export function normalizeFootprint(value) {
  if (typeof value !== "string") return null;
  let path = value.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/^\/+/, "");
  if (!path || path === ".") return path === "." ? "." : null;
  return path;
}

function footprintKey(value) {
  const normalized = normalizeFootprint(value);
  if (!normalized || normalized === ".") return normalized;
  return normalized.replace(/\/+$/, "");
}

/** Validates and normalizes coarse write-scope tags from a string or array; empty means unrestricted. */
export function normalizeFootprints(value) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== "string") throw new Error("Footprints must be scope strings");
    for (const part of entry.split(",")) {
      const normalized = normalizeFootprint(part);
      if (!normalized) continue;
      const key = footprintKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(normalized);
    }
  }
  return out;
}

function scopeOverlaps(left, right) {
  const a = footprintKey(left);
  const b = footprintKey(right);
  if (!a || !b) return false;
  if (a === b || a === "." || b === ".") return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Pairs of overlapping coarse scopes between two footprint lists. */
export function footprintOverlap(left, right) {
  const a = normalizeFootprints(left);
  const b = normalizeFootprints(right);
  if (!a.length || !b.length) return [];
  const pairs = [];
  for (const one of a) {
    for (const two of b) {
      if (scopeOverlaps(one, two)) pairs.push({ left: one, right: two });
    }
  }
  return pairs;
}

/** True when two declared write scopes touch; unrestricted (empty) scopes never collide. */
export function footprintsConflict(left, right) {
  return footprintOverlap(left, right).length > 0;
}

function plainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validates and normalizes per-project role profiles; null clears them. */
export function normalizeRoleProfiles(value) {
  if (value === null) return null;
  if (!plainObject(value)) throw new Error("Role profiles must be an object by role");
  const out = {};
  for (const [role, raw] of Object.entries(value)) {
    if (!ROLE_PROFILE_ROLES.includes(role)) throw new Error(`Unknown role profile role ${role}`);
    if (!plainObject(raw)) throw new Error(`Role profile for ${role} must be an object`);
    for (const key of Object.keys(raw)) {
      if (!ROLE_PROFILE_FIELDS.includes(key)) throw new Error(`Unknown role profile field ${key}`);
    }
    const profile = {};
    if (raw.program !== undefined) {
      if (typeof raw.program !== "string" || !raw.program.trim() || raw.program.length > 200) throw new Error(`Role profile program for ${role} must be a non-empty string`);
      profile.program = raw.program.trim();
    }
    if (raw.link !== undefined) {
      if (!ROLE_PROFILE_LINKS.includes(raw.link)) throw new Error(`Role profile link for ${role} must be acp or terminal`);
      profile.link = raw.link;
    }
    if (raw.options !== undefined) {
      if (!plainObject(raw.options)) throw new Error(`Role profile options for ${role} must be an object of strings`);
      const options = {};
      for (const [key, val] of Object.entries(raw.options)) {
        if (!key.trim()) throw new Error(`Role profile options for ${role} need non-empty keys`);
        if (typeof val !== "string") throw new Error(`Role profile options for ${role} must be a string map`);
        options[key] = val;
      }
      profile.options = options;
    }
    out[role] = profile;
  }
  return out;
}

/** The profile for a role, with writer and implementer falling back to each other. */
export function resolveRoleProfile(roleProfiles, role) {
  if (!plainObject(roleProfiles) || role == null || role === "") return null;
  const name = String(role);
  const names = name === "writer" ? ["writer", "implementer"]
    : name === "implementer" ? ["implementer", "writer"]
      : [name];
  for (const candidate of names) {
    const profile = roleProfiles[candidate];
    if (plainObject(profile)) return profile;
  }
  return null;
}

export const GATE_DEFAULTS = {
  "backlog->in-progress": ["ticket-shape"],
  "in-progress->review": ["clean-worktree", "unproven-completion"],
  "review->in-progress": ["max-fix-rounds"],
  "review->done": ["review-verdict", "unproven-completion", "acceptance-criteria-complete"],
};
export const GATE_TRANSITIONS = Object.keys(GATE_DEFAULTS);

/** Why a stage move breaks an invariant, or null when the transition is allowed. */
export function stageInvariantProblem(from, to, { resolution = "done", actorThreadId = null, supervisorThreadId = null } = {}) {
  if (from === to) return null;
  if (from === "done") return "Done is locked. Create a follow-up ticket with `kg kanban ticket followup` instead.";
  if (resolution === "wont-do" && to === "done") return null;
  if (from === "review" && to === "in-progress") return null;
  if (to === "backlog") {
    if (from === "review") return "A ticket cannot move from Review back to Backlog. Move it to In progress instead.";
    if (from === "in-progress" && actorThreadId && actorThreadId !== supervisorThreadId) {
      return "Only a person or the project supervisor can move a ticket from In progress back to Backlog.";
    }
    return null;
  }
  const next = { backlog: "in-progress", "in-progress": "review", review: "done" }[from];
  if (next !== to) {
    const name = (stage) => stage === "in-progress" ? "In progress" : stage[0].toUpperCase() + stage.slice(1);
    return `Stages cannot be skipped: move the ticket to ${name(next)} first.`;
  }
  return null;
}

/** @param {string | null | undefined} kind */
export function kindWord(kind) {
  return kind ? kind[0].toUpperCase() + kind.slice(1) : "No kind";
}
export const BUG_TEMPLATE = "## Steps to reproduce\n\n1. \n\n## Expected\n\n\n## Actual\n\n\n## Environment\n\n";
const BUG_SECTIONS = ["Steps to reproduce", "Expected", "Actual"];
export const AGE_WARN_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

/** @param {string} value @param {boolean} [allowNone] */
export function parseKind(value, allowNone = false) {
  if (allowNone && value === "none") return null;
  if (!KINDS.includes(value)) throw new Error("Kind must be story, bug, or task");
  return value;
}

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/gm;
const CRITERIA_ITEM = /^\s*[-*+]\s+\[([ xX])\]\s+(\S.*)$/;

/** @param {string} text @param {string[]} names */
function sectionBodies(text, names) {
  const wanted = new Map(names.map(name => [name.toLocaleLowerCase(), name]));
  const found = new Map();
  const heading = new RegExp(HEADING.source, "gm");
  let match;
  while ((match = heading.exec(text))) {
    const name = wanted.get(match[2].toLocaleLowerCase());
    if (name === undefined || found.has(name)) continue;
    const level = match[1].length;
    let start = heading.lastIndex;
    if (text[start] === "\r") start += 1;
    if (text[start] === "\n") start += 1;
    let end = text.length;
    heading.lastIndex = start;
    let next;
    while ((next = heading.exec(text))) {
      if (next[1].length <= level) { end = next.index; break; }
    }
    if (end < text.length) {
      if (end > start && text[end - 1] === "\n") end -= 1;
      if (end > start && text[end - 1] === "\r") end -= 1;
    }
    let body = text.slice(start, end);
    if (body.includes("\r")) body = body.replace(/\r\n?/g, "\n");
    found.set(name, body);
    if (end >= text.length) break;
    heading.lastIndex = end;
  }
  return found;
}

/** @param {string} description @param {string} name */
export function section(description, name) {
  return sectionBodies(String(description ?? ""), [name]).get(name) ?? null;
}

/** @param {string} body */
function criteriaItems(body) {
  const items = [];
  let start = 0;
  for (;;) {
    const at = body.indexOf("\n", start);
    const line = at < 0 ? body.slice(start) : body.slice(start, at);
    const item = CRITERIA_ITEM.exec(line);
    if (item) items.push({ checked: item[1] !== " ", text: item[2].trim() });
    if (at < 0) break;
    start = at + 1;
  }
  return items;
}

/** @param {string} body */
function countCriteria(body) {
  const items = criteriaItems(body);
  return { done: items.filter(item => item.checked).length, total: items.length };
}

/** @param {string} description */
export function acceptanceCriteria(description) {
  const body = section(description, "Acceptance criteria");
  return body === null ? null : countCriteria(body);
}

/** Unchecked acceptance-criteria item texts, or [] when there is no criteria list. @param {string} description */
export function uncheckedAcceptanceCriteria(description) {
  const body = section(description, "Acceptance criteria");
  if (body === null) return [];
  return criteriaItems(body).filter(item => !item.checked).map(item => item.text);
}

/** @param {string} description @param {{ bug?: boolean }} [options] */
export function descriptionFacts(description, options = {}) {
  const names = options.bug ? ["Acceptance criteria", ...BUG_SECTIONS] : ["Acceptance criteria"];
  const bodies = sectionBodies(String(description ?? ""), names);
  const body = bodies.get("Acceptance criteria");
  const criteria = body === undefined ? null : countCriteria(body);
  if (!options.bug) return { criteria, bugStart: undefined };
  const missing = BUG_SECTIONS.filter(name => !bodies.get(name)?.replace(/^\s*\d+\.\s*$/gm, "").trim());
  return { criteria, bugStart: missing.length ? `a bug needs "## ${missing.join("\", \"## ")}" filled in` : null };
}

/** @param {{ done: number, total: number } | null} criteria */
export function criteriaProblem(criteria) {
  if (!criteria) return "no \"## Acceptance criteria\" list";
  if (criteria.total === 0) return "its \"## Acceptance criteria\" section has no \"- [ ]\" items";
  return null;
}

/** @param {{kind: string | null, description: string}} ticket */
export function startProblem(ticket) {
  if (ticket.kind === "story") return criteriaProblem(descriptionFacts(ticket.description).criteria);
  if (ticket.kind === "bug") return descriptionFacts(ticket.description, { bug: true }).bugStart ?? null;
  return null;
}

/** @param {string} from @param {string} to @param {string} [resolution] */
export function isGated(from, to, resolution = "done") {
  return from === "backlog" && to !== "backlog" && !(to === "done" && resolution === "wont-do");
}

/** A new ticket has no description yet, so only Backlog or a kind that needs nothing can take one. */
export function newStartProblem(kind, stage) {
  return stage === "backlog" ? null : startProblem({ kind, description: "" });
}

/** @param {string} title */
export function looksLikeUserStory(title) {
  return /^\s*as an?\s/i.test(String(title ?? ""));
}
export const USER_STORY_WARNING = "Titles that start with \"As a\" read as a user story. Keep the title short and put the story in the description.";

/** @param {number | null} stageAt @param {number} [now] */
export function daysInStage(stageAt, now = Date.now()) {
  return stageAt === null || stageAt === undefined ? null : Math.max(0, Math.floor((now - stageAt) / DAY_MS));
}


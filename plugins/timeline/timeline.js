// @ts-check
// The timeline file: its shape, its checks, and what the panel and `kg timeline show` derive from it.
// Pure: no kagan imports, so `node --test` runs it.

export const STATUSES = /** @type {const} */ (["done", "now", "next", "blocked", "dropped"]);

/**
 * @typedef {typeof STATUSES[number]} Status
 * @typedef {{ label: string, url?: string, path?: string }} Link
 * @typedef {{ id: string, name: string, status: Status, when?: string, who?: string,
 *   after?: string[], waitsOn?: string, decisions?: string[], links?: Link[], note?: string }} Step
 * @typedef {{ id: string, title: string, by?: string, date?: string, why?: string,
 *   replaces?: string, links?: Link[] }} Decision
 * @typedef {{ version: 1, title: string, destination: string, updated?: string,
 *   steps: Step[], decisions: Decision[] }} Timeline
 */

/**
 * Parses and checks the text of a timeline file. Every problem is named with its JSON path,
 * so an agent can fix them all in one edit.
 * @param {string} text
 * @returns {{ ok: true, timeline: Timeline } | { ok: false, errors: string[] }}
 */
export function parseTimeline(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return { ok: false, errors: [`not JSON: ${error instanceof Error ? error.message : error}`] }; }
  /** @type {string[]} */
  const errors = [];
  if (!isObject(raw)) return { ok: false, errors: ["the file must hold one JSON object"] };
  if (raw.version !== 1) errors.push("version: must be 1");
  requireText(raw, "title", "", errors);
  requireText(raw, "destination", "", errors);
  optionalText(raw, "updated", "", errors);
  const steps = listAt(raw, "steps", errors);
  const decisions = listAt(raw, "decisions", errors);

  const stepIds = uniqueIds(steps, "steps", errors);
  const decisionIds = uniqueIds(decisions, "decisions", errors);

  steps.forEach((step, ix) => {
    const at = `steps[${ix}].`;
    if (!isObject(step)) { errors.push(`steps[${ix}]: must be an object`); return; }
    requireText(step, "name", at, errors);
    if (!STATUSES.includes(step.status)) errors.push(`${at}status: must be one of ${STATUSES.join(", ")}`);
    for (const key of ["when", "who", "waitsOn", "note"]) optionalText(step, key, at, errors);
    refs(step, "after", stepIds, "a step id", at, errors);
    refs(step, "decisions", decisionIds, "a decision id", at, errors);
    links(step, at, errors);
    if (step.status === "blocked" && !step.waitsOn && !(Array.isArray(step.after) && step.after.length)) {
      errors.push(`${at}waitsOn: a blocked step must say what it waits on (waitsOn or after)`);
    }
  });
  decisions.forEach((decision, ix) => {
    const at = `decisions[${ix}].`;
    if (!isObject(decision)) { errors.push(`decisions[${ix}]: must be an object`); return; }
    requireText(decision, "title", at, errors);
    for (const key of ["by", "date", "why"]) optionalText(decision, key, at, errors);
    if (decision.replaces !== undefined && !decisionIds.has(decision.replaces)) errors.push(`${at}replaces: "${decision.replaces}" is not a decision id`);
    links(decision, at, errors);
  });

  return errors.length ? { ok: false, errors } : { ok: true, timeline: /** @type {Timeline} */ (raw) };
}

/**
 * What the reader needs at a glance. `ready` is wayfinder's frontier: next steps whose
 * `after` steps are all finished. `held` are next steps still waiting for one.
 * @param {Timeline} timeline
 */
export function overview(timeline) {
  const byId = new Map(timeline.steps.map(step => [step.id, step]));
  const finished = (/** @type {string} */ id) => ["done", "dropped"].includes(byId.get(id)?.status ?? "");
  const open = (/** @type {Step} */ step) => (step.after ?? []).filter(id => !finished(id));
  const next = timeline.steps.filter(step => step.status === "next");
  return {
    now: timeline.steps.filter(step => step.status === "now"),
    ready: next.filter(step => open(step).length === 0),
    held: next.filter(step => open(step).length > 0),
    blocked: timeline.steps.filter(step => step.status === "blocked"),
    done: timeline.steps.filter(step => step.status === "done").length,
    total: timeline.steps.filter(step => step.status !== "dropped").length,
    /** Names of the unfinished steps a step waits for. */
    openAfter: (/** @type {Step} */ step) => open(step).map(id => byId.get(id)?.name ?? id),
  };
}

/** The decision a later one replaced, by id, so the index can mark it. */
export function replacedBy(/** @type {Timeline} */ timeline) {
  return new Map(timeline.decisions.filter(d => d.replaces).map(d => [/** @type {string} */ (d.replaces), d.id]));
}

/**
 * The plain text `kg timeline show` prints: what an agent reads before choosing work.
 * @param {Timeline} timeline
 */
export function describe(timeline) {
  const o = overview(timeline);
  const decisions = new Map(timeline.decisions.map(d => [d.id, d]));
  const why = (/** @type {Step} */ step) => (step.decisions ?? []).map(id => `${id} ${decisions.get(id)?.title ?? ""}`.trim());
  const line = (/** @type {Step} */ step, /** @type {string[]} */ extra) =>
    `- ${step.name} [${step.id}]${step.when ? ` (${step.when})` : ""}${[...extra, ...why(step)].map(part => `\n    ${part}`).join("")}`;
  const section = (/** @type {string} */ title, /** @type {string[]} */ lines) => lines.length ? [`${title}:`, ...lines, ""] : [];
  return [
    `${timeline.title}${timeline.updated ? ` (updated ${timeline.updated})` : ""}`,
    `Destination: ${timeline.destination}`,
    `Progress: ${o.done} of ${o.total} steps done`,
    "",
    ...section("Now", o.now.map(step => line(step, step.who ? [`who: ${step.who}`] : []))),
    ...section("Ready next", o.ready.map(step => line(step, []))),
    ...section("Next, after other steps", o.held.map(step => line(step, [`after: ${o.openAfter(step).join("; ")}`]))),
    ...section("Blocked", o.blocked.map(step => line(step, [
      ...(step.waitsOn ? [`waits on: ${step.waitsOn}`] : []),
      ...(o.openAfter(step).length ? [`after: ${o.openAfter(step).join("; ")}`] : []),
    ]))),
  ].join("\n").trimEnd();
}

function isObject(/** @type {unknown} */ value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireText(/** @type {any} */ object, /** @type {string} */ key, /** @type {string} */ at, /** @type {string[]} */ errors) {
  if (typeof object[key] !== "string" || !object[key].trim()) errors.push(`${at}${key}: must be non-empty text`);
}

function optionalText(/** @type {any} */ object, /** @type {string} */ key, /** @type {string} */ at, /** @type {string[]} */ errors) {
  if (object[key] !== undefined && typeof object[key] !== "string") errors.push(`${at}${key}: must be text`);
}

/** @returns {any[]} */
function listAt(/** @type {any} */ raw, /** @type {string} */ key, /** @type {string[]} */ errors) {
  if (Array.isArray(raw[key])) return raw[key];
  errors.push(`${key}: must be a list`);
  return [];
}

function uniqueIds(/** @type {any[]} */ items, /** @type {string} */ key, /** @type {string[]} */ errors) {
  const ids = new Set();
  items.forEach((item, ix) => {
    const id = isObject(item) ? item.id : undefined;
    if (typeof id !== "string" || !id.trim()) errors.push(`${key}[${ix}].id: must be non-empty text`);
    else if (ids.has(id)) errors.push(`${key}[${ix}].id: "${id}" is used twice`);
    else ids.add(id);
  });
  return ids;
}

function refs(/** @type {any} */ object, /** @type {string} */ key, /** @type {Set<string>} */ known, /** @type {string} */ what, /** @type {string} */ at, /** @type {string[]} */ errors) {
  const value = object[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) { errors.push(`${at}${key}: must be a list`); return; }
  for (const id of value) if (!known.has(id)) errors.push(`${at}${key}: "${id}" is not ${what}`);
}

function links(/** @type {any} */ object, /** @type {string} */ at, /** @type {string[]} */ errors) {
  const value = object.links;
  if (value === undefined) return;
  if (!Array.isArray(value)) { errors.push(`${at}links: must be a list`); return; }
  value.forEach((link, ix) => {
    const here = `${at}links[${ix}]`;
    if (!isObject(link) || typeof link.label !== "string" || !link.label.trim()) { errors.push(`${here}.label: must be non-empty text`); return; }
    const hasUrl = typeof link.url === "string" && /^https?:\/\//.test(link.url);
    const hasPath = typeof link.path === "string" && link.path.trim() !== "";
    if (hasUrl === hasPath) errors.push(`${here}: give exactly one of url (http or https) or path`);
  });
}

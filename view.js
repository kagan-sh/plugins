// @ts-check
// What the Timeline page draws, derived from the file and the folds left open.
// Pure: no kagan, DOM or file imports, so `node --test` runs it.
import { basename } from "path";
import { overview, replacedBy } from "./timeline.js";

const FINISHED = new Set(["done", "dropped"]);

/**
 * @typedef {import("./timeline.js").Timeline} Timeline
 * @typedef {import("./timeline.js").Step} Step
 * @typedef {import("./timeline.js").Decision} Decision
 * @typedef {import("./timeline.js").Link} Link
 * @typedef {"done" | "now" | "ready" | "next" | "blocked" | "dropped"} Look
 * @typedef {{ path: string, mtimeMs: number, timeline: Timeline | null, problems: string[] }} Shown
 * @typedef {{ error: string, shown: Shown | null }} State
 * @typedef {{ timeline: Timeline, ready: Set<string>, decisions: Map<string, Decision>, replaced: Map<string, string> }} Facts
 * @typedef {{ kind: "error" | "empty" | "problems", path: string, title: string, body: string }} NoticeModel
 * @typedef {{ id: string, title: string, why: string, facts: string, replaced: boolean }} DecisionModel
 * @typedef {{ kind: "url", key: string, url: string, label: string } | { kind: "file", key: string, label: string, path: string }} LinkModel
 * @typedef {{ people: string, decisions: DecisionModel[], links: LinkModel[], note: string, empty: boolean }} TraceModel
 * @typedef {{ id: string, name: string, look: Look, quiet: boolean, now: boolean, dropped: boolean,
 *   when: string, waits: string, open: boolean, last: boolean, trace: TraceModel | null }} StepModel
 * @typedef {{ kind: "timeline", path: string, title: string, destination: string, segments: Look[],
 *   finished: { summary: string, open: boolean, last: boolean, steps: StepModel[] },
 *   ahead: StepModel[],
 *   decisions: { count: number, open: boolean, items: DecisionModel[] } }} TimelineModel
 * @typedef {NoticeModel | TimelineModel} ViewModel
 */

/** A `next` step whose `after` steps are finished reads as ready: wayfinder's frontier. */
export function lookOf(/** @type {Step} */ step, /** @type {Set<string>} */ ready) {
  return /** @type {Look} */ (step.status === "next" && ready.has(step.id) ? "ready" : step.status);
}

/**
 * The notice or timeline the page draws for the thread on screen.
 * @param {State} state
 * @param {Set<string>} open
 * @returns {ViewModel}
 */
export function viewModel(state, open) {
  if (state.error) return { kind: "error", path: state.shown?.path ?? "", title: "Can't show the timeline", body: state.error };
  if (!state.shown) {
    return {
      kind: "empty",
      path: "",
      title: "No timeline for this thread",
      body: "An agent writes timeline.json next to the plan, then runs kg timeline use <path> in this thread.",
    };
  }
  if (!state.shown.timeline) {
    return {
      kind: "problems",
      path: state.shown.path,
      title: `${basename(state.shown.path)} has problems`,
      body: `${state.shown.problems.join("\n")}\n\nkg timeline check lists them too.`,
    };
  }
  const timeline = state.shown.timeline;
  /** @type {Facts} */
  const facts = {
    timeline,
    ready: new Set(overview(timeline).ready.map(step => step.id)),
    decisions: new Map(timeline.decisions.map(d => [d.id, d])),
    replaced: replacedBy(timeline),
  };
  const finished = timeline.steps.filter(step => FINISHED.has(step.status));
  const ahead = timeline.steps.filter(step => !FINISHED.has(step.status));
  const done = finished.filter(step => step.status === "done").length;
  const dropped = finished.length - done;
  const summary = [`${done} done`, dropped ? `${dropped} dropped` : ""].filter(Boolean).join(" · ");
  const finishedOpen = open.has("finished");
  const finishedLast = ahead.length === 0;
  const list = [...timeline.decisions].reverse();
  return {
    kind: "timeline",
    path: state.shown.path,
    title: timeline.title,
    destination: timeline.destination,
    segments: timeline.steps.filter(step => step.status !== "dropped").map(step => lookOf(step, facts.ready)),
    finished: {
      summary,
      open: finishedOpen,
      last: finishedLast && !finishedOpen,
      steps: finished.map((step, ix) => stepModel(step, finishedLast && ix === finished.length - 1, facts, open)),
    },
    ahead: ahead.map((step, ix) => stepModel(step, ix === ahead.length - 1, facts, open)),
    decisions: {
      count: list.length,
      open: open.has("decisions"),
      items: list.map(d => decisionModel(d, facts.replaced.get(d.id))),
    },
  };
}

/**
 * @param {Step} step
 * @param {boolean} last
 * @param {Facts} facts
 * @param {Set<string>} open
 * @returns {StepModel}
 */
function stepModel(step, last, facts, open) {
  const look = lookOf(step, facts.ready);
  const quiet = look === "done" || look === "dropped";
  return {
    id: step.id,
    name: step.name,
    look,
    quiet,
    now: look === "now",
    dropped: look === "dropped",
    when: Boolean(step.when) && !quiet ? step.when ?? "" : "",
    waits: look === "blocked" ? step.waitsOn ?? "" : "",
    open: open.has(step.id),
    last,
    trace: open.has(step.id) ? traceModel(step, facts) : null,
  };
}

/**
 * @param {Step} step
 * @param {Facts} facts
 * @returns {TraceModel}
 */
function traceModel(step, facts) {
  /** @type {DecisionModel[]} */
  const decisions = [];
  for (const id of step.decisions ?? []) {
    const decision = facts.decisions.get(id);
    if (decision) decisions.push(decisionModel(decision, facts.replaced.get(id)));
  }
  const people = [step.who, step.when].filter(Boolean).join(" · ");
  /** @type {LinkModel[]} */
  const links = (step.links ?? []).map((link, ix) => linkOf(step.id, ix, link));
  const note = step.note ?? "";
  return {
    people,
    decisions,
    links,
    note,
    empty: !decisions.length && !links.length && !note && !people,
  };
}

/**
 * @param {string} stepId
 * @param {number} ix
 * @param {Link} link
 * @returns {LinkModel}
 */
function linkOf(stepId, ix, link) {
  const key = `${stepId}:${ix}`;
  if (link.url) return { kind: "url", key, url: link.url, label: `↗ ${link.label}` };
  return { kind: "file", key, label: `▤ ${link.label}`, path: link.path ?? "" };
}

/**
 * @param {Decision} d
 * @param {string | undefined} replacedById
 * @returns {DecisionModel}
 */
function decisionModel(d, replacedById) {
  const facts = [d.by, d.date, replacedById && `replaced by ${replacedById}`].filter(Boolean).join(" · ");
  return { id: d.id, title: d.title, why: d.why ?? "", facts, replaced: Boolean(replacedById) };
}

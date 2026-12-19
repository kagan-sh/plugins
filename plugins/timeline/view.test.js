// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTimeline } from "./timeline.js";
import { viewModel } from "./view.js";

const base = () => ({
  version: 1,
  title: "Ship docs",
  destination: "Docs live in UAT",
  steps: [
    { id: "done", name: "Review the PR", status: "done", decisions: ["D1"], links: [{ label: "PR", url: "https://example.com/pr/1" }] },
    { id: "dropped", name: "Old plan", status: "dropped" },
    { id: "now", name: "Merge the PR", status: "now", who: "Sam", when: "14 Dec", note: "Cut 0.27 first.", links: [{ label: "Notes", path: "/plans/notes.md" }] },
    { id: "ready", name: "Write release notes", status: "next", when: "15 Dec", after: ["done"] },
    { id: "next", name: "Deploy to UAT", status: "next", after: ["now"] },
    { id: "blocked", name: "Ask the lead", status: "blocked", waitsOn: "Lead back (Wed)", decisions: ["D2"] },
  ],
  decisions: [
    { id: "D1", title: "Review today", by: "Sam", date: "11 Dec" },
    { id: "D2", title: "Ask in person", by: "Sam", date: "12 Dec", why: "Faster.", replaces: "D1" },
  ],
});

function timeline() {
  const parsed = parseTimeline(JSON.stringify(base()));
  assert.ok(parsed.ok);
  return parsed.timeline;
}

test("notices say what is wrong and what to do", () => {
  const open = new Set();
  assert.deepEqual(viewModel({ error: "Set the Plans folder first", shown: null }, open), {
    kind: "error",
    path: "",
    title: "Can't show the timeline",
    body: "Set the Plans folder first",
  });
  assert.deepEqual(viewModel({ error: "", shown: null }, open), {
    kind: "empty",
    path: "",
    title: "No timeline for this thread",
    body: "An agent writes timeline.json next to the plan, then runs kg timeline use <path> in this thread.",
  });
  assert.deepEqual(viewModel({ error: "", shown: { path: "/plans/plan.json", mtimeMs: 1, timeline: null, problems: ["version: must be 1", "steps: must be a list"] } }, open), {
    kind: "problems",
    path: "/plans/plan.json",
    title: "plan.json has problems",
    body: "version: must be 1\nsteps: must be a list\n\nkg timeline check lists them too.",
  });
});

test("the header segments skip dropped steps and mark ready next steps", () => {
  const model = viewModel({ error: "", shown: { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] } }, new Set());
  assert.equal(model.kind, "timeline");
  assert.ok(model.kind === "timeline");
  assert.equal(model.title, "Ship docs");
  assert.equal(model.destination, "Docs live in UAT");
  assert.deepEqual(model.segments, ["done", "now", "ready", "next", "blocked"]);
});

test("finished steps fold to one row and open only when asked", () => {
  const shown = { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] };
  const folded = viewModel({ error: "", shown }, new Set());
  assert.ok(folded.kind === "timeline");
  assert.equal(folded.finished.summary, "1 done · 1 dropped");
  assert.equal(folded.finished.open, false);
  assert.equal(folded.finished.last, false);
  assert.deepEqual(folded.finished.steps.map(step => [step.id, step.look]), [["done", "done"], ["dropped", "dropped"]]);
  assert.deepEqual(folded.ahead.map(step => step.id), ["now", "ready", "next", "blocked"]);
  assert.equal(folded.ahead.at(-1)?.last, true);
  assert.equal(folded.finished.steps[1]?.last, false);

  const open = viewModel({ error: "", shown }, new Set(["finished", "done"]));
  assert.ok(open.kind === "timeline");
  assert.equal(open.finished.open, true);
  assert.equal(open.finished.steps[0]?.open, true);
  assert.equal(open.finished.steps[0]?.trace?.links[0]?.kind, "url");
  assert.equal(open.finished.steps[1]?.last, false);
});

test("the last finished step closes the line when nothing is ahead", () => {
  const timelineValue = timeline();
  timelineValue.steps = timelineValue.steps.filter(step => step.status === "done" || step.status === "dropped");
  const open = viewModel({ error: "", shown: { path: "/plans/plan.json", mtimeMs: 1, timeline: timelineValue, problems: [] } }, new Set(["finished"]));
  assert.ok(open.kind === "timeline");
  assert.equal(open.finished.last, false);
  assert.equal(open.finished.steps[1]?.last, true);
});

test("a step trace carries people, decisions, sources and note", () => {
  const shown = { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] };
  const model = viewModel({ error: "", shown }, new Set(["now"]));
  assert.ok(model.kind === "timeline");
  const now = model.ahead[0];
  assert.equal(now?.look, "now");
  assert.equal(now?.now, true);
  assert.equal(now?.quiet, false);
  assert.equal(now?.when, "14 Dec");
  assert.deepEqual(now?.trace, {
    people: "Sam · 14 Dec",
    decisions: [],
    links: [{ kind: "file", key: "now:0", label: "▤ Notes", path: "/plans/notes.md" }],
    note: "Cut 0.27 first.",
    empty: false,
  });
});

test("quiet steps drop their date and a blocked step says what it waits on", () => {
  const shown = { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] };
  const model = viewModel({ error: "", shown }, new Set(["blocked", "ready"]));
  assert.ok(model.kind === "timeline");
  const ready = model.ahead.find(step => step.id === "ready");
  assert.equal(ready?.look, "ready");
  assert.equal(ready?.when, "15 Dec");
  const blocked = model.ahead.find(step => step.id === "blocked");
  assert.equal(blocked?.look, "blocked");
  assert.equal(blocked?.waits, "Lead back (Wed)");
  assert.equal(blocked?.trace?.decisions[0]?.id, "D2");
});

test("a note and a decision reason keep their line breaks", () => {
  const value = base();
  value.steps[2].note = "First line.\nSecond line.";
  value.decisions[1].why = "Reason one.\nReason two.";
  const parsed = parseTimeline(JSON.stringify(value));
  assert.ok(parsed.ok);
  const model = viewModel({ error: "", shown: { path: "/plans/plan.json", mtimeMs: 1, timeline: parsed.timeline, problems: [] } }, new Set(["now", "decisions"]));
  assert.ok(model.kind === "timeline");
  assert.equal(model.ahead.find(step => step.id === "now")?.trace?.note, "First line.\nSecond line.");
  assert.equal(model.decisions.items[0]?.why, "Reason one.\nReason two.");
});

test("a step with nothing recorded says so", () => {
  const shown = { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] };
  const model = viewModel({ error: "", shown }, new Set(["next"]));
  assert.ok(model.kind === "timeline");
  const next = model.ahead.find(step => step.id === "next");
  assert.equal(next?.trace?.empty, true);
});

test("decisions list newest first and mark replaced ones", () => {
  const shown = { path: "/plans/plan.json", mtimeMs: 1, timeline: timeline(), problems: [] };
  const folded = viewModel({ error: "", shown }, new Set());
  assert.ok(folded.kind === "timeline");
  assert.equal(folded.decisions.count, 2);
  assert.equal(folded.decisions.open, false);
  assert.deepEqual(folded.decisions.items, [
    { id: "D2", title: "Ask in person", why: "Faster.", facts: "Sam · 12 Dec", replaced: false },
    { id: "D1", title: "Review today", why: "", facts: "Sam · 11 Dec · replaced by D2", replaced: true },
  ]);
  const open = viewModel({ error: "", shown }, new Set(["decisions"]));
  assert.ok(open.kind === "timeline");
  assert.equal(open.decisions.open, true);
});

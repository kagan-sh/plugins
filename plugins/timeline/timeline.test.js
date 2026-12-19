// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, overview, parseTimeline, replacedBy } from "./timeline.js";

test("the shipped examples are valid timelines", () => {
  const read = (/** @type {string} */ path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const jsonBlock = (/** @type {string} */ markdown) => /```json\n([\s\S]*?)\n```/.exec(markdown)?.[1] ?? "";
  for (const text of [jsonBlock(read("./skills/timeline/SKILL.md")), jsonBlock(read("./README.md")), read("./docs/example/timeline.json")]) {
    const result = parseTimeline(text);
    assert.deepEqual(result.ok ? [] : result.errors, []);
  }
});

const base = () => ({
  version: 1,
  title: "Ship docs",
  destination: "Docs live in UAT",
  steps: [
    { id: "review", name: "Review the PR", status: "done", decisions: ["D1"] },
    { id: "merge", name: "Merge the PR", status: "now", who: "Sam", after: ["review"] },
    { id: "deploy", name: "Deploy to UAT", status: "next", after: ["merge"] },
    { id: "notes", name: "Write release notes", status: "next" },
    { id: "ask", name: "Ask the lead", status: "blocked", waitsOn: "Lead back (Wed)" },
    { id: "old", name: "Old plan", status: "dropped" },
  ],
  decisions: [
    { id: "D1", title: "Review today", by: "Sam" },
    { id: "D2", title: "Ask on Wed instead", replaces: "D1" },
  ],
});

const parse = (/** @type {unknown} */ value) => parseTimeline(JSON.stringify(value));

test("a good file parses", () => {
  const result = parse(base());
  assert.equal(result.ok, true);
});

test("every problem is named with its path", () => {
  const bad = base();
  bad.steps[1].status = "doing";
  bad.steps[2].after = ["nope"];
  bad.steps[0].decisions = ["D9"];
  bad.steps[4].waitsOn = undefined;
  bad.decisions[1].replaces = "D7";
  bad.steps.push({ id: "review", name: "Twice", status: "next" });
  const result = parse(bad);
  assert.equal(result.ok, false);
  assert.deepEqual(!result.ok && result.errors, [
    'steps[6].id: "review" is used twice',
    "steps[0].decisions: \"D9\" is not a decision id",
    "steps[1].status: must be one of done, now, next, blocked, dropped",
    'steps[2].after: "nope" is not a step id',
    "steps[4].waitsOn: a blocked step must say what it waits on (waitsOn or after)",
    'decisions[1].replaces: "D7" is not a decision id',
  ]);
});

test("a link needs exactly one of url or path", () => {
  const bad = base();
  Object.assign(bad.steps[0], { links: [{ label: "PR" }, { label: "both", url: "https://x.dev", path: "a.md" }, { label: "ftp", url: "ftp://x" }] });
  const result = parse(bad);
  assert.deepEqual(!result.ok && result.errors, [
    "steps[0].links[0]: give exactly one of url (http or https) or path",
    "steps[0].links[1]: give exactly one of url (http or https) or path",
    "steps[0].links[2]: give exactly one of url (http or https) or path",
  ]);
});

test("broken JSON says so", () => {
  const result = parseTimeline("{");
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.errors[0] : "", /^not JSON/);
});

test("overview splits next steps into ready and held", () => {
  const result = parse(base());
  assert.ok(result.ok);
  const o = overview(result.timeline);
  assert.deepEqual(o.now.map(s => s.id), ["merge"]);
  assert.deepEqual(o.ready.map(s => s.id), ["notes"]);
  assert.deepEqual(o.held.map(s => s.id), ["deploy"]);
  assert.deepEqual(o.openAfter(o.held[0]), ["Merge the PR"]);
  assert.deepEqual([o.done, o.total], [1, 5]);
});

test("a replaced decision points at the one that replaced it", () => {
  const result = parse(base());
  assert.ok(result.ok);
  assert.equal(replacedBy(result.timeline).get("D1"), "D2");
});

test("describe names steps, waits and decisions", () => {
  const result = parse(base());
  assert.ok(result.ok);
  assert.equal(describe(result.timeline), [
    "Ship docs",
    "Destination: Docs live in UAT",
    "Progress: 1 of 5 steps done",
    "",
    "Now:",
    "- Merge the PR [merge]\n    who: Sam",
    "",
    "Ready next:",
    "- Write release notes [notes]",
    "",
    "Next, after other steps:",
    "- Deploy to UAT [deploy]\n    after: Merge the PR",
    "",
    "Blocked:",
    "- Ask the lead [ask]\n    waits on: Lead back (Wed)",
  ].join("\n"));
});

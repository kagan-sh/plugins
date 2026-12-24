import { test } from "node:test";
import assert from "node:assert/strict";

import { answerCard, cardInputSchema, cardSummary, isComparing, isOpen, patchCard, type Card } from "./cards.ts";

const plan: Card = { type: "plan", steps: [{ text: "Read", state: "done" }, { text: "Write", state: "doing", note: "half" }, { text: "Ship" }] };
const check: Card = { type: "check", goal: "Try the build", items: [{ text: "Open it" }, { text: "Draw", how: "Press P" }, { text: "Undo" }] };
const decision: Card = { type: "decision", question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };

test("set changes one field, appends with -, and removes with null, also from a list", () => {
  const next = patchCard(plan, { "steps.1.state": "done", "steps.1.note": null, "steps.-": { text: "Rest" } });
  assert.deepEqual(next.type === "plan" && next.steps, [{ text: "Read", state: "done" }, { text: "Write", state: "done" }, { text: "Ship" }, { text: "Rest" }]);
  const shorter = patchCard(plan, { "steps.0": null });
  assert.deepEqual(shorter.type === "plan" && shorter.steps.map((step) => step.text), ["Write", "Ship"]);
  assert.equal(plan.steps.length, 3);
});

test("set refuses what would break the card, and never sets an answer", () => {
  assert.throws(() => patchCard(plan, { "steps.9.state": "done" }), /past the end/);
  assert.throws(() => patchCard(plan, { "steps.x": 1 }), /needs a number/);
  assert.throws(() => patchCard(plan, { "steps.0.state": "finished" }), /not valid/);
  assert.throws(() => patchCard(plan, { "__proto__.x": 1 }), /bad path/);
  assert.throws(() => patchCard(plan, { "steps.0.text.deep": 1 }), /goes through a value/);
  assert.throws(() => patchCard(decision, { "answer.pick": "a" }), /cannot be changed/);
});

test("an agent's card may not carry an answer, and a recommendation needs a reason and a real option", () => {
  assert.equal(cardInputSchema.safeParse({ ...decision, answer: { pick: "a" } }).success, false);
  assert.equal(cardInputSchema.safeParse({ ...decision, recommend: "a" }).success, false);
  assert.equal(cardInputSchema.safeParse({ ...decision, recommend: "z", why: "x" }).success, false);
  assert.equal(cardInputSchema.safeParse({ ...decision, recommend: "a", why: "x" }).success, true);
  assert.equal(cardInputSchema.safeParse({ ...decision, options: [decision.options[0], decision.options[0]] }).success, false);
});

test("an answer holds until the question changes", () => {
  const answered = answerCard(decision, { pick: "a", text: " sure " });
  assert.deepEqual(answered.answer, { pick: "a", text: "sure" });
  assert.equal(isOpen(answered), false);
  assert.equal(isOpen(patchCard(answered, { confidence: "high" })), false);
  assert.equal(isOpen(patchCard(answered, { question: "And now?" })), true);
  assert.throws(() => answerCard(decision, { pick: "z" }), /No option/);
  assert.throws(() => answerCard(decision, { text: "  " }), /Pick an option/);
  assert.throws(() => answerCard(plan, { text: "x" }), /asks nothing/);
});

test("results hold until the items change, and name only items that exist", () => {
  const answered = answerCard(check, { results: [{ item: 1, works: false, note: "no line" }, { item: 0, works: true }] });
  assert.equal(isOpen(check), true);
  assert.equal(isOpen(answered), false);
  assert.equal(isOpen(patchCard(answered, { "items.-": { text: "Zoom" } })), true);
  assert.equal(cardSummary(answered), 'check "Try the build" answered, 1 work, 1 broken, 1 not tried; broken: 1 "Draw" ("no line")');
  assert.throws(() => answerCard(check, { results: [{ item: 3, works: true }] }), /No item 3/);
  assert.throws(() => answerCard(check, { text: "fine" }), /at least one item/);
  assert.throws(() => answerCard(answered, { results: [{ item: 0, works: true }] }), /already answered/);
  assert.equal(cardInputSchema.safeParse({ ...check, answer: { results: [{ item: 0, works: true }] } }).success, false);
});

test("a draft keeps the words the person approved, until the agent writes new ones", () => {
  const draft: Card = { type: "draft", for: "Slack to Dana", text: "Docs are done" };
  assert.equal(cardSummary(draft), 'draft "Slack to Dana" open, 13 characters');
  assert.equal(cardSummary(answerCard(draft, { text: "Docs are done " })), 'draft "Slack to Dana" approved as written');
  const changed = answerCard(draft, { text: "Docs are ready" });
  assert.equal(cardSummary(changed), 'draft "Slack to Dana" approved with changes "Docs are ready"');
  assert.equal(isOpen(patchCard(changed, { text: "Docs are out" })), true);
  assert.throws(() => answerCard(draft, { text: " " }), /needs words/);
});

test("options stand side by side once one has something to look at", () => {
  assert.equal(isComparing(decision), false);
  assert.equal(isComparing({ ...decision, options: [{ id: "a", label: "A", pros: ["fast"] }, { id: "b", label: "B" }] }), true);
});

test("a summary says where the card stands", () => {
  assert.equal(cardSummary(plan), 'plan 1/3 done, step 1 doing "Write"');
  assert.equal(cardSummary(decision), 'decision "Which?" open, options a b');
});

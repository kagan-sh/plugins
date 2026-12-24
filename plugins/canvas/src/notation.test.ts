import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { layoutNotes } from "./diagram.ts";
import { applyOps, emptyDoc } from "./model.ts";
import { readOps } from "./notation.ts";

test("short ops become the full ones", () => {
  assert.deepEqual(
    readOps([
      { add: "plan", as: "p", title: "Release", near: "c1 below", steps: [{ text: "Ship" }] },
      { add: "arrow", from: "a", to: "b" },
      { update: "c1", set: { "steps.0.state": "done" } },
      { move: "b1", dy: 40 },
      { delete: ["b1", "a2"] },
      { clear: true },
    ]),
    [
      { op: "add", as: "p", element: { type: "card", title: "Release", near: { id: "c1", side: "below" }, card: { type: "plan", steps: [{ text: "Ship" }] } } },
      { op: "add", element: { type: "arrow", x1: 0, y1: 0, x2: 0, y2: 0, from: "a", to: "b" } },
      { op: "update", id: "c1", patch: { set: { "steps.0.state": "done" } } },
      { op: "move", id: "b1", dx: 0, dy: 40 },
      { op: "delete", id: "b1" },
      { op: "delete", id: "a2" },
      { op: "clear" },
    ],
  );
});

test("a full op passes as it is, and a wrong one is refused", () => {
  const full = { op: "add", element: { type: "note", text: "hi" } };
  assert.deepEqual(readOps([full]), [full]);
  assert.throws(() => readOps([{ add: "plam", steps: [] }]), /not valid/);
  assert.throws(() => readOps([{ add: "plan", stps: [] }]), /not valid/);
  assert.throws(() => readOps([{ explode: 1 }]), /not valid/);
  assert.throws(() => readOps("x"), /not valid/);
});

test("a box without a size fits its label, up to a width where it wraps", () => {
  const size = (label: string) => {
    const [op] = readOps([{ add: "box", x: 0, y: 0, label }]);
    return op?.op === "add" && op.element.type === "box" ? [op.element.w, op.element.h] : [];
  };
  assert.deepEqual(size("web"), [200, 80]);
  assert.equal(size("order service worker")[0]! > 200, true);
  const [w, h] = size("a long label that goes on and on until it cannot stay on one single line of a box");
  assert.equal(w, 320);
  assert.equal(h! > 80, true);
});

/** The skill teaches the format, so every example in it must run. */
for (const file of ["SKILL.md", "diagram.md"])
  test(`the examples in ${file} work in one call`, () => {
    const text = readFileSync(new URL(`../skills/canvas/${file}`, import.meta.url), "utf8");
    const examples = [...text.matchAll(/```json\n([\s\S]*?)```/g)].flatMap((block) => block[1]!.trim().split("\n")).map((line) => JSON.parse(line) as unknown);
    assert.ok(examples.length >= 5);
    const { doc, added } = applyOps(emptyDoc("board"), readOps(examples));
    assert.ok(added.length >= 5);
    assert.deepEqual(layoutNotes(doc), []);
  });

import { test } from "node:test";
import assert from "node:assert/strict";

import { copyElements, pasteOps } from "./clip.ts";
import { exportText, layoutNotes } from "./diagram.ts";
import { saveAnswer, applyOps, emptyDoc, fitHeights, type Doc, type Element, type ElementInput, type Op } from "./model.ts";
import { GAP } from "./place.ts";

const build = (...ops: Op[]) => applyOps(emptyDoc("board"), ops, "thr_1").doc;
const get = (doc: Doc, id: string) => doc.elements.find((e) => e.id === id)!;
const at = (e: Element) => ("w" in e ? [e.x, e.y, e.w, e.h] : null);
const visual = (extra: object = {}): Op => ({ op: "add", element: { type: "visual", html: "<p>hi</p>", ...extra } });
type CardInput = Extract<ElementInput, { type: "card" }>["card"];
const plan: CardInput = { type: "plan", steps: [{ text: "Read" }] };
const question: CardInput = { type: "decision", question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };

test("a visual without a place goes under what is there; near puts it beside, clear of others", () => {
  const doc = build(visual({ h: 100 }), visual({ h: 100 }), { op: "add", element: { type: "note", text: "look", near: { id: "v1" } } }, visual({ h: 50, near: { id: "v1", side: "right" } }));
  assert.deepEqual(at(get(doc, "v1")), [0, 0, 420, 100]);
  assert.deepEqual(at(get(doc, "v2")), [0, 100 + GAP, 420, 100]);
  assert.deepEqual(at(get(doc, "n3")), [420 + GAP, 0, 220, 120]);
  assert.deepEqual(at(get(doc, "v4")), [420 + GAP, 120 + GAP, 420, 50]);
  assert.deepEqual(layoutNotes(doc), []);
});

test("a place is x and y together, or near, and the author comes from the host only", () => {
  assert.throws(() => build(visual({ x: 1 })), /both "x" and "y"/);
  assert.throws(() => build(visual(), visual({ x: 1, y: 1, near: { id: "v1" } })), /not both/);
  assert.throws(() => build(visual({ by: "thr_9" })), /not valid/);
  const doc = build(visual());
  assert.equal((get(doc, "v1") as { by?: string }).by, "thr_1");
});

test("a taller visual pushes what is under it, with the marks on it, and nothing else", () => {
  let doc = build(visual({ x: 0, y: 0 }), visual({ x: 0, y: 280 }), visual({ x: 900, y: 280 }), { op: "add", element: { type: "path", points: [[10, 300], [60, 340]] } });
  doc = fitHeights(doc, [{ id: "v1", h: 340 }]);
  assert.deepEqual(at(get(doc, "v1")), [0, 0, 420, 340]);
  assert.deepEqual(at(get(doc, "v2")), [0, 380, 420, 240]);
  assert.deepEqual(at(get(doc, "v3")), [900, 280, 420, 240]);
  assert.deepEqual((get(doc, "p4") as { points: unknown }).points, [[10, 400], [60, 440]]);
  assert.equal(fitHeights(doc, [{ id: "v1", h: 341 }, { id: "v99", h: 5 }]), doc);
});

test("a fixed height stays until h is null", () => {
  let doc = build(visual({ h: 100 }));
  assert.equal(fitHeights(doc, [{ id: "v1", h: 300 }]), doc);
  doc = applyOps(doc, [{ op: "update", id: "v1", patch: { h: null } }]).doc;
  assert.equal((get(fitHeights(doc, [{ id: "v1", h: 300 }]), "v1") as { h: number }).h, 300);
  assert.throws(() => build({ op: "add", element: { type: "box", x: 0, y: 0, w: 9, h: 9 } }, { op: "update", id: "b1", patch: { h: null } }), /is a number/);
});

test("notes and strokes drawn on a visual move with it, and the read says what they are on", () => {
  const doc = applyOps(build(visual({ x: 0, y: 0, h: 300 })), [
    { op: "add", element: { type: "note", x: 100, y: 100, text: "too big" } },
    { op: "add", element: { type: "path", points: [[20, 20], [40, 40]] } },
    { op: "move", id: "v1", dx: 1000, dy: 0 },
  ]).doc;
  assert.deepEqual(at(get(doc, "n2")), [1100, 100, 220, 120]);
  assert.match(exportText(doc), /n2 note 1100,100 220x120 from the person on v1 "too big"/);
  assert.match(exportText(doc), /p3 freehand .* on v1/);
  assert.deepEqual(layoutNotes(doc), []);
});

test("two cards on one spot are reported; an arrow holds a card, and leaves with it", () => {
  const doc = build(
    { op: "add", as: "q", element: { type: "card", card: question, x: 0, y: 0 } },
    { op: "add", as: "plan", element: { type: "card", card: plan, x: 20, y: 20, w: 100, h: 50 } },
    { op: "add", as: "web", element: { type: "box", x: 900, y: 0, w: 100, h: 80 } },
    { op: "add", element: { type: "arrow", x1: 0, y1: 0, x2: 0, y2: 0, from: "q", to: "web" } },
  );
  assert.deepEqual(layoutNotes(doc).map((note) => note.text), ["c1 overlaps c2"]);
  assert.equal(applyOps(doc, [{ op: "delete", id: "c1" }]).doc.elements.length, 2);
  assert.throws(() => applyOps(doc, [{ op: "add", element: { type: "arrow", x1: 0, y1: 0, x2: 1, y2: 1, from: "a4" } }]), /not a box, note, card or visual/);
});

test("set patches a card, and a card's keys do not fit a visual", () => {
  const doc = build({ op: "add", element: { type: "card", title: "Work", card: plan } }, visual());
  const next = applyOps(doc, [{ op: "update", id: "c1", patch: { set: { "steps.0.state": "done" } } }]).doc;
  assert.match(exportText(next), /c1 card .* "Work" plan 1\/1 done/);
  assert.throws(() => applyOps(doc, [{ op: "update", id: "v2", patch: { set: { a: 1 } } }]), /has no "set"/);
});

test("a note grows to hold its words", () => {
  const doc = build({ op: "add", element: { type: "note", text: "a" } }, { op: "update", id: "n1", patch: { text: "one\ntwo\nthree\nfour\nfive\nsix\nseven" } });
  assert.equal((get(doc, "n1") as { h: number }).h, 164);
});

test("a pasted question is open again, is nobody's, and still fits its content", () => {
  const doc = saveAnswer(build({ op: "add", element: { type: "card", card: question } }), "c1", { pick: "a" });
  const pasted = applyOps(doc, pasteOps(copyElements(["c1"], doc.elements), 500, 0)).doc.elements[1]!;
  assert.ok(pasted.type === "card" && pasted.card.type === "decision");
  assert.deepEqual([pasted.x, pasted.fit, pasted.by, pasted.card.answer], [500, true, undefined, undefined]);
});

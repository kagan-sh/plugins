import { test } from "node:test";
import assert from "node:assert/strict";

import { cardInputSchema, cardSchema, resultSchema } from "./cards.ts";
import { docSchema, elementInputSchema, elementSchema, opSchema } from "./model.ts";
import { lookSchema, pageRequestSchema, pluginMessageSchema, PNG_CHUNK_CHARS } from "./protocol.ts";

type Case = { name: string; max: number; parse: (text: string) => boolean };
const elem = (el: unknown) => elementInputSchema.safeParse(el).success;
const docElem = (el: unknown) => elementSchema.safeParse(el).success;
const cardInput = (el: unknown) => cardInputSchema.safeParse(el).success;
const card = (el: unknown) => cardSchema.safeParse(el).success;
const op = (el: unknown) => opSchema.safeParse(el).success;
const page = (el: unknown) => pageRequestSchema.safeParse(el).success;
const message = (el: unknown) => pluginMessageSchema.safeParse(el).success;
const box = { type: "box", x: 0, y: 0, w: 10, h: 10 };
const seated = { x: 0, y: 0, w: 100, h: 100 };

const cases: Case[] = [
  { name: "box label", max: 200, parse: (label) => elem({ ...box, label }) },
  { name: "arrow label", max: 200, parse: (label) => elem({ type: "arrow", x1: 0, y1: 0, x2: 0, y2: 0, label }) },
  { name: "text text", max: 500, parse: (text) => elem({ type: "text", x: 0, y: 0, text }) },
  { name: "note text", max: 2000, parse: (text) => elem({ type: "note", text }) },
  { name: "visual title", max: 120, parse: (title) => elem({ type: "visual", title, html: "<p></p>" }) },
  { name: "visual html", max: 65_536, parse: (html) => elem({ type: "visual", html }) },
  { name: "visual css", max: 32_768, parse: (css) => elem({ type: "visual", html: "<p></p>", css }) },
  { name: "card title", max: 120, parse: (title) => elem({ type: "card", title, card: { type: "plan", steps: [{ text: "a" }] } }) },
  { name: "note by", max: 200, parse: (by) => docElem({ type: "note", id: "n1", ...seated, text: "a", by }) },
  { name: "update label", max: 200, parse: (label) => op({ op: "update", id: "b1", patch: { label } }) },
  { name: "update text", max: 2000, parse: (text) => op({ op: "update", id: "t1", patch: { text } }) },
  { name: "update title", max: 120, parse: (title) => op({ op: "update", id: "v1", patch: { title } }) },
  { name: "update html", max: 65_536, parse: (html) => op({ op: "update", id: "v1", patch: { html } }) },
  { name: "update css", max: 32_768, parse: (css) => op({ op: "update", id: "v1", patch: { css } }) },
  { name: "plan step text", max: 300, parse: (text) => cardInput({ type: "plan", steps: [{ text }] }) },
  { name: "plan step note", max: 300, parse: (note) => cardInput({ type: "plan", steps: [{ text: "a", note }] }) },
  { name: "plan assumption", max: 300, parse: (text) => cardInput({ type: "plan", steps: [{ text: "a" }], assumptions: [text] }) },
  { name: "finding claim", max: 600, parse: (claim) => cardInput({ type: "finding", claim }) },
  { name: "finding evidence", max: 600, parse: (text) => cardInput({ type: "finding", claim: "a", evidence: [{ kind: "claim", text }] }) },
  { name: "option label", max: 120, parse: (label) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label }, { id: "b", label: "b" }] }) },
  { name: "option detail", max: 400, parse: (detail) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label: "a", detail }, { id: "b", label: "b" }] }) },
  { name: "option show", max: 16_384, parse: (show) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label: "a", show }, { id: "b", label: "b" }] }) },
  { name: "option pro", max: 200, parse: (pro) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label: "a", pros: [pro] }, { id: "b", label: "b" }] }) },
  { name: "option con", max: 200, parse: (con) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label: "a", cons: [con] }, { id: "b", label: "b" }] }) },
  { name: "decision question", max: 300, parse: (question) => cardInput({ type: "decision", question, options: [{ id: "a", label: "a" }, { id: "b", label: "b" }] }) },
  { name: "decision why", max: 600, parse: (why) => cardInput({ type: "decision", question: "q", options: [{ id: "a", label: "a" }, { id: "b", label: "b" }], recommend: "a", why }) },
  { name: "check goal", max: 300, parse: (goal) => cardInput({ type: "check", goal, items: [{ text: "a" }] }) },
  { name: "check item text", max: 300, parse: (text) => cardInput({ type: "check", goal: "g", items: [{ text }] }) },
  { name: "check item how", max: 400, parse: (how) => cardInput({ type: "check", goal: "g", items: [{ text: "a", how }] }) },
  { name: "result note", max: 1000, parse: (note) => resultSchema.safeParse({ item: 0, works: true, note }).success },
  { name: "draft for", max: 200, parse: (value) => cardInput({ type: "draft", for: value, text: "a" }) },
  { name: "draft text", max: 8000, parse: (text) => cardInput({ type: "draft", for: "a", text }) },
  { name: "decision answer text", max: 8000, parse: (text) => card({ type: "decision", question: "q", options: [{ id: "a", label: "a" }, { id: "b", label: "b" }], answer: { text } }) },
  { name: "draft answer text", max: 8000, parse: (text) => card({ type: "draft", for: "a", text: "a", answer: { text } }) },
  { name: "canvas name", max: 200, parse: (name) => page({ id: 1, call: "open", name }) },
  { name: "thread id", max: 200, parse: (threadId) => page({ id: 1, call: "open", threadId }) },
  { name: "element id", max: 60, parse: (element) => page({ id: 1, call: "note", name: "board", element }) },
  { name: "field value", max: 2000, parse: (value) => page({ id: 1, call: "press", name: "board", element: "v1", action: "go", value, fields: {} }) },
  { name: "upload id", max: 64, parse: (upload) => page({ id: 1, call: "pngChunk", upload, index: 0, last: true, data: "a" }) },
  { name: "png data", max: PNG_CHUNK_CHARS, parse: (data) => page({ id: 1, call: "pngChunk", upload: "u", index: 0, last: true, data }) },
  { name: "answer pick", max: 32, parse: (pick) => page({ id: 1, call: "answer", name: "board", element: "c1", pick }) },
  { name: "answer text", max: 8000, parse: (text) => page({ id: 1, call: "answer", name: "board", element: "c1", text }) },
  { name: "press action", max: 200, parse: (action) => page({ id: 1, call: "press", name: "board", element: "v1", action, fields: {} }) },
  { name: "press value", max: 2000, parse: (value) => page({ id: 1, call: "press", name: "board", element: "v1", action: "go", value, fields: {} }) },
  { name: "image file", max: 100, parse: (file) => page({ id: 1, call: "image", file, part: 0 }) },
  { name: "error message", max: 2000, parse: (error) => message({ reply: 1, ok: false, error }) },
  { name: "look name", max: 200, parse: (name) => lookSchema.safeParse({ name, box: { x: 0, y: 0, w: 1, h: 1 } }).success },
];

for (const { name, max, parse } of cases) {
  test(`${name} limit is ${max} code points, not UTF-16 units`, () => {
    for (const [kind, unit] of [["letters", "a"], ["emoji", "😀"]] as const) {
      assert.equal(parse(unit.repeat(max)), true, `${kind} at ${max}`);
      assert.equal(parse(unit.repeat(max - 1)), true, `${kind} one under`);
      assert.equal(parse(unit.repeat(max + 1)), false, `${kind} one over`);
    }
  });
}

test("a field key limit counts code points too", () => {
  for (const [kind, unit] of [["letters", "a"], ["emoji", "😀"]] as const) {
    assert.equal(page({ id: 1, call: "press", name: "board", element: "v1", action: "go", fields: { [unit.repeat(60)]: "x" } }), true, `${kind} at 60`);
    assert.equal(page({ id: 1, call: "press", name: "board", element: "v1", action: "go", fields: { [unit.repeat(59)]: "x" } }), true, `${kind} one under`);
    assert.equal(page({ id: 1, call: "press", name: "board", element: "v1", action: "go", fields: { [unit.repeat(61)]: "x" } }), false, `${kind} one over`);
  }
});

test("text-limited id fields keep their own pattern after the length check", () => {
  for (const [kind, unit] of [["letters", "a"], ["emoji", "😀"]] as const) {
    assert.equal(op({ op: "update", id: "a1", patch: { to: unit.repeat(60) } }), kind === "letters");
    assert.equal(op({ op: "update", id: "a1", patch: { to: unit.repeat(61) } }), false, `${kind} one over`);
  }
});

test("a missing field says it is missing", () => {
  const missing = (input: unknown, path: string[]) => {
    const result = elementInputSchema.safeParse(input);
    assert.equal(result.success, false);
    assert.deepEqual(result.success ? [] : result.error.issues[0]!.path, path);
    assert.match(result.success ? "" : result.error.issues[0]!.message, /is missing/);
  };
  missing({ type: "box", y: 0, w: 10, h: 10 }, ["x"]);
  missing({ type: "text", x: 0, y: 0 }, ["text"]);
  missing({ type: "path" }, ["points"]);
  missing({ type: "note" }, ["text"]);
  const pageMissing = pageRequestSchema.safeParse({ id: 1 });
  assert.equal(pageMissing.success, false);
  assert.match(pageMissing.success ? "" : pageMissing.error.issues[0]!.message, /is missing/);
  const cardMissing = cardInputSchema.safeParse({ type: "draft", text: "a" });
  assert.equal(cardMissing.success, false);
  assert.match(cardMissing.success ? "" : cardMissing.error.issues[0]!.message, /is missing/);
});

test("a doc revision must be a safe whole number, and a record is a plain object", () => {
  assert.equal(docSchema.safeParse({ name: "board", rev: 2 ** 60, next: 1, elements: [] }).success, false);
  assert.equal(docSchema.safeParse({ name: "board", rev: 1, next: 2 ** 60, elements: [] }).success, false);
  assert.equal(pageRequestSchema.safeParse({ id: 1, call: "press", name: "board", element: "v1", action: "go", fields: new Date() }).success, false);
});

test("a saved 150 emoji box label opens and moves", () => {
  const label = "😀".repeat(150);
  const doc = docSchema.safeParse({ name: "board", rev: 1, next: 2, elements: [{ ...box, type: "box", id: "b1", label }] });
  assert.equal(doc.success, true);
  assert.equal(doc.success && doc.data.elements[0]!.type === "box" && doc.data.elements[0]!.label!.length, 300);
  assert.equal(op({ op: "move", id: "b1", dx: 1, dy: 0 }), true);
});

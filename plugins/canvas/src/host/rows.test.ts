import { test } from "node:test";
import assert from "node:assert/strict";

import { emptyDoc, type Element } from "../model.ts";
import { docOf, elementsOf } from "./rows.ts";

const box: Element = { type: "box", id: "b1", x: 0, y: 0, w: 100, h: 80 };
const doc = { ...emptyDoc("board"), rev: 2, next: 2, elements: [box] };

test("a saved document reads back", () => {
  assert.deepEqual(docOf(JSON.stringify(doc), "board"), doc);
});

test("a corrupt document fails with a sentence that names the canvas", () => {
  for (const bad of ["{", "null", '{"name":"board"}']) assert.throws(() => docOf(bad, "board"), /canvas "board" could not be read/);
});

test("a step gives its elements, and one from an old format gives none", () => {
  assert.deepEqual(elementsOf({ id: 1, elements: JSON.stringify([box]) }), [box]);
  assert.equal(elementsOf({ id: 1, elements: '[{"kind":"old"}]' }), undefined);
  assert.equal(elementsOf({ id: 1, elements: "not json" }), undefined);
});

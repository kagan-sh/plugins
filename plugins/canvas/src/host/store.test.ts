import { test } from "node:test";
import assert from "node:assert/strict";

import { applyOps, type Doc } from "../model.ts";
import { memoryDatabase } from "../../test/sqlite.mjs";
import { createSqlRows } from "./sql.ts";
import { DOC_MAX_BYTES, UNDO_DEPTH, createStore } from "./store.ts";

const memoryRows = () => createSqlRows(memoryDatabase());

const add = (label: string) => (doc: Doc) => applyOps(doc, [{ op: "add", element: { type: "box", x: 0, y: 0, w: 100, h: 80, label } }]);

test("opening a new canvas saves it empty, and opening it again reads the same doc", async () => {
  const rows = memoryRows();
  const store = createStore(rows);
  const first = await store.open("board");
  assert.deepEqual(first, { name: "board", rev: 0, next: 1, elements: [] });
  assert.deepEqual(await store.listNames(), ["board"]);
  const second = await store.open("board");
  assert.equal(second.rev, 0);
});

test("an edit pushes the pre-change elements, and undo and redo walk the stacks", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  await store.change("board", add("a"));
  await store.change("board", add("b"));
  assert.equal((await store.read("board")).elements.length, 2);

  assert.deepEqual(
    (await store.step("board", "undo")).elements.map((element) => element.type === "box" && element.label),
    ["a"],
  );
  assert.equal((await store.step("board", "undo")).elements.length, 0);
  assert.equal((await store.step("board", "redo")).elements.length, 1);
  // A new edit drops the redo steps, as every editor does.
  await store.change("board", add("c"));
  await assert.rejects(store.step("board", "redo"), /Nothing to redo/);
  assert.deepEqual(
    (await store.read("board")).elements.map((element) => element.type === "box" && element.label),
    ["a", "c"],
  );
});

test("undo keeps at most UNDO_DEPTH steps", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  for (let i = 0; i < UNDO_DEPTH + 5; i++) await store.change("board", add(`box ${i}`));
  for (let i = 0; i < UNDO_DEPTH; i++) await store.step("board", "undo");
  await assert.rejects(store.step("board", "undo"), /Nothing to undo/);
  assert.equal((await store.read("board")).elements.length, 5);
});

test("two edits sent together run one after the other, so neither is lost", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  await Promise.all([store.change("board", add("a")), store.change("board", add("b"))]);
  assert.equal((await store.read("board")).elements.length, 2);
});

test("a canvas can be looked up without making it or throwing when missing", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  assert.equal(await store.find("missing"), undefined);
  assert.equal((await store.find("board"))?.name, "board");
});

test("reading or editing a canvas that does not exist names the real ones", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  await assert.rejects(store.read("nope"), /No canvas named "nope"\. Known canvases: board\./);
  await assert.rejects(store.change("nope", add("a")), /No canvas named "nope"/);
});

test("deleting removes the raw name and its normalized row", async () => {
  const rows = memoryRows();
  await rows.migrate();
  await rows.save("My App", "{}", 1);
  const store = createStore(rows);
  assert.deepEqual(await store.listNames(), ["My App"]);
  assert.deepEqual(await store.remove("My App"), []);
});

test("a failed migration is retried on the next store call", async () => {
  const rows = memoryRows();
  let calls = 0;
  const store = createStore({
    ...rows,
    async migrate() {
      if (++calls === 1) throw new Error("database is locked");
      return rows.migrate();
    },
  });
  await assert.rejects(store.listNames(), /database is locked/);
  assert.deepEqual(await store.listNames(), []);
  await store.listNames();
  assert.equal(calls, 2);
});

test("a corrupt saved document fails with a sentence that names the canvas", async () => {
  const rows = memoryRows();
  await rows.migrate();
  await rows.save("board", "{", 1);
  const store = createStore(rows);
  await assert.rejects(store.read("board"), /canvas "board" could not be read/);
});

test("a measured height is saved without an undo step, and no news saves nothing", async () => {
  const rows = memoryRows();
  const store = createStore(rows);
  await store.open("board");
  await store.change("board", add("a"));
  const before = await rows.get("board");
  assert.equal((await store.settle("board", (doc) => doc)).rev, 1);
  assert.equal(await rows.get("board"), before);
  await store.settle("board", (doc) => ({ ...doc, rev: doc.rev + 1 }));
  assert.equal((await store.step("board", "undo")).elements.length, 0);
  await assert.rejects(store.step("board", "undo"), /Nothing to undo/);
});

test("a measured height does not reorder canvases by last edit", async () => {
  const store = createStore(memoryRows());
  await store.open("a");
  await store.change("a", add("x"));
  await new Promise((resolve) => setTimeout(resolve, 2));
  await store.open("b");
  await store.change("b", add("y"));
  assert.deepEqual(await store.listNames(), ["b", "a"]);
  await store.settle("a", (doc) => ({ ...doc, rev: doc.rev + 1 }));
  assert.deepEqual(await store.listNames(), ["b", "a"]);
});

test("a canvas too big for one page message refuses to grow, and may shrink", async () => {
  const store = createStore(memoryRows());
  await store.open("board");
  const visual = (html: string) => (doc: Doc) => applyOps(doc, [{ op: "add", element: { type: "visual", html } }]);
  const heavy = "é".repeat(32_000);
  for (let i = 0; i < Math.floor(DOC_MAX_BYTES / 64_200); i++) await store.change("board", visual(heavy));
  await assert.rejects(store.change("board", visual(heavy)), /Canvas "board" is full/);
  await store.change("board", (doc) => applyOps(doc, [{ op: "delete", id: "v1" }]));
});

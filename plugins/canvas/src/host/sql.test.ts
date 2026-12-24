import { test } from "node:test";
import assert from "node:assert/strict";

import { memoryDatabase } from "../../test/sqlite.mjs";
import { CREATE_DIAGRAMS, createSqlRows } from "./sql.ts";
import { createStore } from "./store.ts";

const box = (label: string) => ({ type: "box", id: "b1", x: 0, y: 0, w: 100, h: 80, label });
const doc = (name: string, label: string) => JSON.stringify({ name, rev: 9, next: 2, elements: [box(label)] });

test("the first migration is the 0.1.6 table, word for word", async () => {
  // kagan refuses to migrate when an applied statement changed.
  assert.match(CREATE_DIAGRAMS, /^CREATE TABLE IF NOT EXISTS diagrams \(\n      name TEXT PRIMARY KEY,\n      doc TEXT NOT NULL,\n      history TEXT NOT NULL,\n      future TEXT NOT NULL,\n      updated_at INTEGER NOT NULL\n    \)$/);
});

test("undo and redo steps saved before 2.0.0 still work, and damaged ones are dropped", async () => {
  const database = memoryDatabase();
  await database.migrate([CREATE_DIAGRAMS]);
  const old = (name: string, history: string, future: string) => database.db.prepare("INSERT INTO diagrams VALUES (?, ?, ?, ?, 1)").run(name, doc(name, "now"), history, future);
  old("board", JSON.stringify([[], [box("one")], [box("two")]]), JSON.stringify([[box("later")], [box("next")]]));
  old("broken", "not json", '{"elements":[]}');
  old("ancient", '["old shape"]', "[]");
  const store = createStore(createSqlRows(database));
  const label = async (direction: "undo" | "redo") => {
    const element = (await store.step("board", direction)).elements[0];
    return element?.type === "box" ? element.label : undefined;
  };
  assert.deepEqual([await label("redo"), await label("undo"), await label("undo"), await label("undo"), await label("undo")], ["next", "now", "two", "one", undefined]);
  await assert.rejects(store.step("board", "undo"), /Nothing to undo/);
  for (const name of ["broken", "ancient"]) {
    assert.equal((await store.read(name)).elements.length, 1);
    await assert.rejects(store.step(name, "undo"), /Nothing to undo/);
  }
});

test("names come back newest first, and a delete takes the steps along", async () => {
  const database = memoryDatabase();
  const rows = createSqlRows(database);
  await rows.migrate();
  await rows.save("a", doc("a", "x"), 1);
  await rows.save("b", doc("b", "x"), 2, { push: "[]", depth: 25 });
  assert.deepEqual(await rows.names(), ["b", "a"]);
  await rows.remove(["b", "B"]);
  assert.deepEqual(await rows.names(), ["a"]);
  assert.equal(await rows.last("b", "history"), undefined);
});

test("an edit writes one step however long the history is", async () => {
  const database = memoryDatabase();
  const store = createStore(createSqlRows(database));
  await store.open("board");
  const heavy = "x".repeat(20_000);
  let read = 0;
  const query = database.query;
  database.query = async (sql, params) => {
    const found = await query(sql, params);
    read += JSON.stringify(found).length;
    return found;
  };
  const edit = () => store.change("board", (was) => ({ doc: { ...was, rev: was.rev + 1, elements: [{ type: "visual", id: "v1", x: 0, y: 0, w: 10, h: 10, html: heavy }] } }));
  for (let i = 0; i < 30; i++) await edit();
  read = 0;
  await edit();
  assert.ok(read < 25_000, `an edit read ${read} characters`);
  assert.equal(database.db.prepare("SELECT count(*) AS n FROM steps").get()?.n, 25);
});

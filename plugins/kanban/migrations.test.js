// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { seedMigrations, query, run } = await import("./test/support/kagan-database.js");
const store = await import("./store.js");

// The two statements a released version edited in place, in the form it recorded.
const RECORDED = {
  "ALTER TABLE ticket ADD COLUMN kind TEXT": "ALTER TABLE ticket ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('story', 'bug', 'task'))",
  "ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done'": "ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done' CHECK (resolution IN ('done', 'wont-do'))",
};
// The release that edited them shipped the first 18 statements; the rest came after.
seedMigrations(store.MIGRATIONS.slice(0, 18).map(sql => RECORDED[sql] ?? sql));

test("a board that recorded the edited statements opens and records the current list", async () => {
  await run("INSERT INTO kv VALUES (?, ?)", ["seen:tkt_1", "1700000000000"]);
  await store.ready();
  const rows = await query("SELECT sql FROM _kagan_migrations ORDER BY position", []);
  assert.deepEqual(rows.map(row => String(row.sql)), store.MIGRATIONS);
  assert.equal(Number((await query("SELECT COUNT(*) AS n FROM ticket", []))[0].n), 0);
  assert.equal(await store.kvGet("seen:tkt_1"), "1700000000000", "the repair keeps the board's data");
  const indexes = (await query("SELECT name FROM sqlite_master WHERE type = 'index'", [])).map(row => String(row.name));
  for (const name of ["ticket_thread_ticket", "handoff_source_thread", "ticket_project_stage"]) {
    assert.ok(indexes.includes(name), `${name} is present`);
  }
});

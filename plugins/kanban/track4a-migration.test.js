// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { seedMigrations, query, run } = await import("./test/support/kagan-database.js");
const store = await import("./store.js");

const NEW_MIGRATIONS = [
  "CREATE TABLE pr_verdict (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, project_id TEXT NOT NULL, pr_number INTEGER, base_branch TEXT, head_sha TEXT NOT NULL, patch_id TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('PASS','PASS+NOTES','FAIL')), verifier_thread_id TEXT, verifier_role TEXT, notes TEXT, verified_at INTEGER NOT NULL)",
  "CREATE INDEX pr_verdict_ticket ON pr_verdict(ticket_id, id)",
  "ALTER TABLE ticket ADD COLUMN pr_number INTEGER",
  "ALTER TABLE ticket ADD COLUMN stack_parent_ticket_id TEXT REFERENCES ticket(id) ON DELETE SET NULL",
  "ALTER TABLE ticket ADD COLUMN stack_base_branch TEXT",
];

test("Track 4A statements are appended verbatim without editing prior migrations", () => {
  assert.equal(store.MIGRATIONS.length > NEW_MIGRATIONS.length, true);
  assert.deepEqual(store.MIGRATIONS.slice(-NEW_MIGRATIONS.length), NEW_MIGRATIONS);
  assert.equal(store.MIGRATIONS[store.MIGRATIONS.length - NEW_MIGRATIONS.length - 1], "ALTER TABLE handoff_source ADD COLUMN window_id TEXT");
});

test("a Track 3B board upgrades cleanly with pr_verdict and stack columns", async () => {
  const prior = store.MIGRATIONS.slice(0, store.MIGRATIONS.length - NEW_MIGRATIONS.length);
  seedMigrations(prior);
  await run(
    "INSERT INTO ticket (id, project_id, number, title, stage, description, created_at, updated_at, kind, resolution) VALUES ('tkt_t3b', 'prj_t3b', 1, 'Track 3B ticket', 'backlog', '', 1, 1, 'task', 'done')",
    [],
  );
  await store.ready();
  const rows = await query("SELECT sql FROM _kagan_migrations ORDER BY position", []);
  assert.deepEqual(rows.map(row => String(row.sql)), store.MIGRATIONS);
  const ticket = await store.ticketRow("tkt_t3b");
  assert.equal(ticket.prNumber, null);
  assert.equal(ticket.stackParentTicketId, null);
  assert.equal(ticket.stackBaseBranch, null);
  const tables = (await query("SELECT name FROM sqlite_master WHERE type = 'table'", [])).map(row => String(row.name));
  assert.ok(tables.includes("pr_verdict"));
  const indexes = (await query("SELECT name FROM sqlite_master WHERE type = 'index'", [])).map(row => String(row.name));
  assert.ok(indexes.includes("pr_verdict_ticket"));
  const verdictColumns = (await query("PRAGMA table_info(pr_verdict)", [])).map(row => String(row.name));
  for (const name of ["ticket_id", "project_id", "pr_number", "base_branch", "head_sha", "patch_id", "verdict", "verifier_thread_id", "verifier_role", "notes", "verified_at"]) {
    assert.ok(verdictColumns.includes(name), `${name} exists on pr_verdict`);
  }
});

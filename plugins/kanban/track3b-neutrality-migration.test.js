// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { seedMigrations, query, run } = await import("./test/support/kagan-database.js");
const store = await import("./store.js");

const ORIGINAL_25 = [
  "CREATE TABLE ticket (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('backlog','in-progress','review','done')), description TEXT NOT NULL DEFAULT '', proposed INTEGER NOT NULL DEFAULT 0, issue_repo TEXT, issue_number INTEGER, issue_url TEXT, environment_id TEXT, pending_stage TEXT, parent_id TEXT REFERENCES ticket(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project_id, number))",
  "CREATE UNIQUE INDEX ticket_issue ON ticket(project_id, issue_repo COLLATE NOCASE, issue_number) WHERE issue_repo IS NOT NULL",
  "CREATE TABLE ticket_thread (thread_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, persona TEXT, archived_by_done INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE comment (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, body TEXT NOT NULL, thread_id TEXT, persona TEXT, github_login TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX comment_ticket ON comment(ticket_id, created_at)",
  "CREATE TABLE handoff (ticket_id TEXT PRIMARY KEY REFERENCES ticket(id) ON DELETE CASCADE, persona TEXT, prompt TEXT NOT NULL, consolidate INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, next_thread_id TEXT)",
  "CREATE TABLE handoff_source (ticket_id TEXT REFERENCES handoff(ticket_id) ON DELETE CASCADE, thread_id TEXT NOT NULL, baseline TEXT, queued_id TEXT, asked_at INTEGER NOT NULL, comment_id TEXT, PRIMARY KEY(ticket_id, thread_id))",
  "CREATE TABLE linked_repo (project_id TEXT NOT NULL, repo TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(project_id, repo))",
  "CREATE TABLE unlinked_repo (project_id TEXT NOT NULL, repo TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(project_id, repo))",
  "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "ALTER TABLE ticket ADD COLUMN kind TEXT",
  "ALTER TABLE ticket ADD COLUMN resolution TEXT NOT NULL DEFAULT 'done'",
  "ALTER TABLE ticket ADD COLUMN stage_at INTEGER",
  "ALTER TABLE ticket ADD COLUMN rank REAL",
  "CREATE TABLE ticket_block (blocked_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, blocker_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, PRIMARY KEY (blocked_id, blocker_id))",
  "CREATE INDEX ticket_block_blocker ON ticket_block (blocker_id)",
  "CREATE TABLE board_rules (project_id TEXT PRIMARY KEY, age_warn_days INTEGER NOT NULL DEFAULT 14, wip_limit INTEGER)",
  "UPDATE ticket SET rank = (SELECT ordered.n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY proposed DESC, (pending_stage IS NOT NULL) DESC, updated_at DESC, number) AS n FROM ticket WHERE stage = 'backlog') AS ordered WHERE ordered.id = ticket.id) WHERE stage = 'backlog' AND rank IS NULL",
  "ALTER TABLE ticket ADD COLUMN pending_scope TEXT",
  "CREATE TABLE stage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE, stage TEXT NOT NULL, resolution TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE INDEX stage_history_ticket ON stage_history (ticket_id, at)",
  "INSERT INTO stage_history (ticket_id, stage, resolution, at) SELECT id, stage, resolution, COALESCE(stage_at, created_at) FROM ticket WHERE id NOT IN (SELECT ticket_id FROM stage_history)",
  "CREATE INDEX ticket_thread_ticket ON ticket_thread(ticket_id)",
  "CREATE INDEX handoff_source_thread ON handoff_source(thread_id)",
  "CREATE INDEX ticket_project_stage ON ticket(project_id, stage)"
];

test("the original 25 migrations are preserved verbatim at their positions", async () => {
  assert.equal(store.MIGRATIONS.length > 25, true);
  assert.deepEqual(store.MIGRATIONS.slice(0, 25), ORIGINAL_25);
});

test("a board migrated through the original 25 upgrades cleanly to Track 3B columns and tables", async () => {
  seedMigrations(ORIGINAL_25);
  await run("INSERT INTO ticket (id, project_id, number, title, stage, description, created_at, updated_at) VALUES ('tkt_old', 'prj_old', 1, 'Old', 'backlog', '', 1, 1)", []);
  await run("INSERT INTO ticket_thread (thread_id, ticket_id, persona) VALUES ('thr_old', 'tkt_old', NULL)", []);
  await run("INSERT INTO handoff (ticket_id, persona, prompt, consolidate, status, error, next_thread_id) VALUES ('tkt_old', NULL, 'p', 0, 'handing-off', NULL, NULL)", []);
  await store.ready();
  const rows = await query("SELECT sql FROM _kagan_migrations ORDER BY position", []);
  assert.deepEqual(rows.map(row => String(row.sql)), store.MIGRATIONS);
  const ticket = await store.ticketRow("tkt_old");
  assert.equal(ticket.maxFixRounds, 2);
  assert.equal(ticket.maxHandoffRollovers, 3);
  assert.equal(ticket.fixRounds, 0);
  assert.equal(ticket.handoffRollovers, 0);
  assert.equal(ticket.tokensUsed, 0);
  assert.equal(ticket.budgetLimited, false);
  assert.equal(ticket.blockedReason, null);
  assert.deepEqual(ticket.blockerHistory, []);
  assert.equal(ticket.budgetTokens, null);
  assert.equal(ticket.gates, null);
  assert.equal(ticket.rollover, null);
  assert.equal(ticket.prNumber, null);
  assert.equal(ticket.stackParentTicketId, null);
  assert.equal(ticket.stackBaseBranch, null);
  assert.equal(await store.threadRole("thr_old"), "writer");
  const job = await import("./store-handoff.js").then(mod => mod.readHandoff("tkt_old"));
  assert.equal(job.status, "failed");
  assert.match(job.error, /Interrupted/);
  const tables = (await query("SELECT name FROM sqlite_master WHERE type = 'table'", [])).map(row => String(row.name));
  for (const name of ["project_mode", "mode_transition", "effect_ledger", "thread_telemetry", "review_verdict", "pr_verdict"]) {
    assert.ok(tables.includes(name), `${name} exists`);
  }
  const indexes = (await query("SELECT name FROM sqlite_master WHERE type = 'index'", [])).map(row => String(row.name));
  for (const name of ["mode_transition_project", "effect_ledger_ticket", "thread_telemetry_ticket", "review_verdict_ticket", "pr_verdict_ticket"]) {
    assert.ok(indexes.includes(name), `${name} exists`);
  }
});

test("product sources and docs contain zero stack-specific strings", async () => {
  const forbidden = ["car" + "go", "xt" + "ask", "verify-" + "receipt.json", "k" + "go", "ms-build" + "-slot", "kagan-sh" + "/kagan", "deep" + "seek", "claude-" + "opus", "gpt-" + "4", "gpt-" + "5"];
  const files = [];
  for (const entry of await readdir(new URL("./", import.meta.url), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js")) files.push(new URL(`./${entry.name}`, import.meta.url));
  }
  const ui = await readdir(new URL("./ui/", import.meta.url), { withFileTypes: true });
  for (const entry of ui) if (entry.isFile() && entry.name.endsWith(".js")) files.push(new URL(`./ui/${entry.name}`, import.meta.url));
  files.push(
    new URL("./kagan.json", import.meta.url),
    new URL("./README.md", import.meta.url),
    new URL("./skills/kanban/SKILL.md", import.meta.url),
  );
  assert.ok(files.length > 20);
  for (const required of ["stack.js", "policy.js"]) {
    assert.ok(files.some(file => file.pathname.endsWith(`/${required}`)), `${required} is covered by the neutrality scan`);
  }
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const lower = text.toLowerCase();
    for (const needle of forbidden) {
      assert.equal(lower.includes(needle), false, `${file.pathname} contains ${needle}`);
    }
  }
});

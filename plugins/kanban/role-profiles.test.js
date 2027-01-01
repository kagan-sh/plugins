// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { seedMigrations, query, run } = await import("./test/support/kagan-database.js");
const store = await import("./store.js");
const rules = await import("./rules.js");
const telemetry = await import("./telemetry.js");
const mode = await import("./mode.js");
const handoff = await import("./handoff.js");
const handoffStore = await import("./store-handoff.js");
const rollover = await import("./rollover.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { execute } = await import("./cli.js");

const APPENDED = "ALTER TABLE board_rules ADD COLUMN role_profiles_json TEXT";
const recordedIndex = store.MIGRATIONS.indexOf(APPENDED);
const recorded = store.MIGRATIONS[recordedIndex];
const prior = store.MIGRATIONS.slice(0, recordedIndex);
seedMigrations(prior);
await run("INSERT INTO board_rules (project_id, age_warn_days, wip_limit) VALUES (?, ?, ?)", ["prj_upgrade", 5, 2]);
await store.ready();

const HANDOFF = "## Handoff\n\n### Goal\nShip it\n\n### Completed\n- A change\n\n### Verified\nTests pass\n";

function uid(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
}

async function project() {
  const id = uid("prj");
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("role_profiles_json is an append-only board_rules migration that keeps prior rules", async () => {
  assert.equal(recorded, APPENDED);
  const columns = (await query("PRAGMA table_info(board_rules)", [])).map(row => String(row.name));
  assert.ok(columns.includes("role_profiles_json"));
  const upgraded = await store.boardRules("prj_upgrade");
  assert.equal(upgraded.ageWarnDays, 5);
  assert.equal(upgraded.wipLimit, 2);
  assert.equal(upgraded.roleProfiles, null);
  const rows = await query("SELECT sql FROM _kagan_migrations ORDER BY position", []);
  assert.deepEqual(rows.map(row => String(row.sql)), store.MIGRATIONS);
});

test("role profiles validate roles, program, link and string options", () => {
  const normalized = rules.normalizeRoleProfiles({
    implementer: { program: "  agent-one  ", link: "acp", options: { mode: "build", profile: "fast" } },
    writer: { program: "agent-two", link: "terminal" },
    reviewer: { program: "agent-three", options: { depth: "full" } },
    backlog: { link: "terminal" },
    supervisor: { program: "agent-supervisor" },
  });
  assert.deepEqual(normalized, {
    implementer: { program: "agent-one", link: "acp", options: { mode: "build", profile: "fast" } },
    writer: { program: "agent-two", link: "terminal" },
    reviewer: { program: "agent-three", options: { depth: "full" } },
    backlog: { link: "terminal" },
    supervisor: { program: "agent-supervisor" },
  });
  assert.equal(rules.normalizeRoleProfiles(null), null);
  assert.deepEqual(rules.normalizeRoleProfiles({}), {});
  assert.throws(() => rules.normalizeRoleProfiles([]), /object by role/);
  assert.throws(() => rules.normalizeRoleProfiles("bad"), /object by role/);
  assert.throws(() => rules.normalizeRoleProfiles({ planner: { program: "x" } }), /Unknown role profile role planner/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: [] }), /must be an object/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { model: "x" } }), /Unknown role profile field model/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { program: "  " } }), /non-empty string/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { program: 7 } }), /non-empty string/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { link: "socket" } }), /acp or terminal/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { options: [] } }), /object of strings/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { options: { depth: 2 } } }), /string map/);
  assert.throws(() => rules.normalizeRoleProfiles({ reviewer: { options: { " ": "x" } } }), /non-empty keys/);
});

test("resolveRoleProfile looks up each role and maps writer to implementer both ways", () => {
  const profiles = {
    implementer: { program: "build-cli" },
    writer: { program: "write-cli" },
    reviewer: { program: "review-cli" },
    backlog: { program: "backlog-cli" },
    supervisor: { program: "supervisor-cli" },
  };
  assert.equal(rules.resolveRoleProfile(profiles, "writer").program, "write-cli");
  assert.equal(rules.resolveRoleProfile(profiles, "implementer").program, "build-cli");
  assert.equal(rules.resolveRoleProfile({ implementer: profiles.implementer }, "writer").program, "build-cli");
  assert.equal(rules.resolveRoleProfile({ writer: profiles.writer }, "implementer").program, "write-cli");
  assert.equal(rules.resolveRoleProfile(profiles, "reviewer").program, "review-cli");
  assert.equal(rules.resolveRoleProfile(profiles, "backlog").program, "backlog-cli");
  assert.equal(rules.resolveRoleProfile(profiles, "supervisor").program, "supervisor-cli");
  assert.equal(rules.resolveRoleProfile(profiles, "planner"), null);
  assert.equal(rules.resolveRoleProfile(null, "writer"), null);
});

test("kg kanban rules validates, persists, exposes and clears role profiles", async () => {
  const projectId = await project();
  const profiles = { implementer: { program: "worker-a", link: "acp", options: { flag: "on" } } };
  const set = await execute({ command: "rules", argv: ["--role-profiles", JSON.stringify(profiles), "--json"], projectId, threadId: null });
  assert.deepEqual(set.roleProfiles, profiles);
  const read = await execute({ command: "rules", argv: ["--json"], projectId, threadId: null });
  assert.deepEqual(read.roleProfiles, profiles);
  const brief = await execute({ command: "brief", argv: ["--json"], projectId, threadId: null });
  assert.deepEqual(brief.rules.roleProfiles, profiles);
  assert.deepEqual(brief.roleProfiles, profiles);
  await assert.rejects(() => execute({ command: "rules", argv: ["--role-profiles", "not json"], projectId, threadId: null }), /valid JSON/);
  await assert.rejects(() => execute({ command: "rules", argv: ["--role-profiles", JSON.stringify({ reviewer: { link: "socket" } })], projectId, threadId: null }), /acp or terminal/);
  assert.deepEqual((await store.boardRules(projectId)).roleProfiles, profiles);
  const cleared = await execute({ command: "rules", argv: ["--role-profiles", "", "--json"], projectId, threadId: null });
  assert.equal(cleared.roleProfiles, null);
  await execute({ command: "rules", argv: ["--role-profiles", JSON.stringify(profiles), "--json"], projectId, threadId: null });
  const clearedNull = await execute({ command: "rules", argv: ["--role-profiles", "null", "--json"], projectId, threadId: null });
  assert.equal(clearedNull.roleProfiles, null);
});

test("spawnForTicket passes profile program, link and options to threads.spawn with fallbacks", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Profile start", kind: "task" });
  await store.setBoardRules(projectId, {
    roleProfiles: {
      implementer: { program: "worker-generic", link: "acp", options: { reasoning: "high" } },
      reviewer: { program: "review-generic", link: "terminal", options: { depth: "full" } },
    },
  });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", ticket.id, "--json"], projectId, threadId: null });
  const writerSpawn = threads.state.spawned.at(-1);
  assert.equal(writerSpawn.options.program, "worker-generic");
  assert.equal(writerSpawn.options.link, "acp");
  assert.deepEqual(writerSpawn.options.options, { reasoning: "high" });
  assert.equal(writerSpawn.options.metadata.role, "writer");
  assert.equal(await store.threadRole(writerSpawn.id), "writer");

  const reviewTicket = await store.createTicket({ projectId, title: "Profile review", kind: "task", stage: "review" });
  await execute({ command: "ticket", argv: ["start", reviewTicket.id, "--role", "reviewer", "--json"], projectId, threadId: null });
  const reviewSpawn = threads.state.spawned.at(-1);
  assert.equal(reviewSpawn.options.program, "review-generic");
  assert.equal(reviewSpawn.options.link, "terminal");
  assert.deepEqual(reviewSpawn.options.options, { depth: "full" });
  assert.equal(reviewSpawn.options.metadata.role, "reviewer");

  host.state.values.defaultProgram = "host-default";
  try {
    const fallbackProject = await project();
    await store.setBoardRules(fallbackProject, { roleProfiles: { writer: { link: "terminal" } } });
    const fallbackTicket = await store.createTicket({ projectId: fallbackProject, title: "Fallback start", kind: "task" });
    await execute({ command: "ticket", argv: ["start", fallbackTicket.id, "--json"], projectId: fallbackProject, threadId: null });
    const fallbackSpawn = threads.state.spawned.at(-1);
    assert.equal(fallbackSpawn.options.program, "host-default");
    assert.equal(fallbackSpawn.options.link, "terminal");
    assert.equal(Object.hasOwn(fallbackSpawn.options, "options"), false);

    const plainProject = await project();
    const plainTicket = await store.createTicket({ projectId: plainProject, title: "Plain start", kind: "task" });
    await execute({ command: "ticket", argv: ["start", plainTicket.id, "--json"], projectId: plainProject, threadId: null });
    const plainSpawn = threads.state.spawned.at(-1);
    assert.equal(plainSpawn.options.program, "host-default");
    assert.equal(Object.hasOwn(plainSpawn.options, "link"), false);
    assert.equal(Object.hasOwn(plainSpawn.options, "options"), false);
  } finally {
    host.state.values.defaultProgram = "claude";
  }
});

test("auto-rollover carries the source role into the successor profile", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Rollover profile", kind: "task", stage: "in-progress" });
  await store.setBoardRules(projectId, {
    roleProfiles: {
      implementer: { program: "build-cli" },
      reviewer: { program: "review-cli", link: "acp", options: { role: "review" } },
    },
  });
  await mode.setMode(projectId, { mode: "auto" });
  threads.state.spawned.length = 0;
  threads.state.sendIfIdleCalls.length = 0;
  threads.state.pasted.length = 0;
  const sourceId = uid("thr");
  threads.addThread(sourceId, { projectId, title: sourceId, status: "idle" });
  await store.attach(ticket.id, sourceId, null, "reviewer");
  await telemetry.recordUsage(sourceId, { used: 9000, size: 10000 });
  const outcome = await rollover.evaluateRollover(ticket.id, sourceId);
  assert.equal(outcome.action, "rollover");
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.role, "reviewer");
  threads.state.output = "before\n";
  await handoff.collectHandoff(sourceId, { lastAssistantMessage: { text: HANDOFF, seq: 10 } });
  assert.equal(threads.state.spawned.length, 1);
  const spawned = threads.state.spawned[0];
  assert.equal(spawned.options.program, "review-cli");
  assert.equal(spawned.options.link, "acp");
  assert.deepEqual(spawned.options.options, { role: "review", mode: "auto" });
  assert.equal(spawned.options.metadata.role, "reviewer");
});

test("manifest adds agy, keeps powers and fits the rules usage limit", async () => {
  const manifest = JSON.parse(await readFile(new URL("./kagan.json", import.meta.url), "utf8"));
  assert.ok(manifest.settings.defaultProgram.options.includes("agy"));
  assert.deepEqual(manifest.powers, {
    run: [{ program: "gh" }, { program: "git" }],
    areas: ["threads", "database", "process"],
    openUrl: true,
  });
  const rulesCommand = manifest.cli[0].commands.find(command => command.name === "rules");
  assert.ok(rulesCommand.usage.length <= 200, `rules usage is ${rulesCommand.usage.length} chars`);
  assert.match(rulesCommand.usage, /--role-profiles/);
});

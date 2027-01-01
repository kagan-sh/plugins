// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const telemetry = await import("./telemetry.js");
const rollover = await import("./rollover.js");
const mode = await import("./mode.js");
const handoffStore = await import("./store-handoff.js");
const handoff = await import("./handoff.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { eventJob } = await import("./test/support/event-job.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

async function setup(stage = "in-progress", extra = {}) {
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const ticket = await store.createTicket({ projectId, title: "Rollover", kind: "task", stage, ...extra });
  const threadId = uid("thr");
  threads.state.threads.clear();
  threads.state.sent.length = 0;
  threads.state.sendIfIdleCalls.length = 0;
  threads.state.spawned.length = 0;
  threads.state.pasted.length = 0;
  threads.addThread(threadId, { projectId, title: threadId, status: "idle" });
  await store.attach(ticket.id, threadId, null, "writer");
  return { projectId, ticket, threadId };
}

test("thread_telemetry records usage, turn, idle and waiting events", async () => {
  const { ticket, threadId } = await setup();
  await telemetry.recordUsage(threadId, { used: 1200, size: 10000 });
  let row = await telemetry.getTelemetry(threadId);
  assert.equal(row.usedTokens, 1200);
  assert.equal(row.contextSize, 10000);
  assert.equal(row.contextPct, 12);
  await telemetry.recordTurnEvent(threadId, "thread.turn.started");
  assert.equal((await telemetry.getTelemetry(threadId)).busy, true);
  await telemetry.recordTurnEvent(threadId, "thread.turn.ended", { outcome: "completed", lastAssistantMessage: { text: "hello", seq: 7 } });
  row = await telemetry.getTelemetry(threadId);
  assert.equal(row.busy, false);
  assert.equal(row.lastOutcome, "completed");
  assert.equal(row.lastAssistantText, "hello");
  assert.equal(row.lastAssistantSeq, 7);
  assert.equal(row.lastTurnEndedAt > 0, true);
  await telemetry.recordTurnEvent(threadId, "thread.idle");
  assert.equal((await telemetry.getTelemetry(threadId)).idleSince > 0, true);
  await telemetry.recordTurnEvent(threadId, "thread.waiting");
  assert.equal((await telemetry.getTelemetry(threadId)).waitingSince > 0, true);
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 1200);
});

test("concurrent usage and turn events on a new thread never collide on ensureRow", async () => {
  const { ticket, threadId } = await setup();
  await Promise.all([
    telemetry.recordUsage(threadId, { used: 1500, size: 10000 }),
    telemetry.recordTurnEvent(threadId, "thread.turn.started"),
  ]);
  const row = await telemetry.getTelemetry(threadId);
  assert.equal(row.threadId, threadId);
  assert.equal(row.ticketId, ticket.id);
  assert.equal(row.role, "writer");
  assert.equal(row.usedTokens, 1500);
  assert.equal(row.contextSize, 10000);
  assert.equal(row.contextPct, 15);
  assert.equal(row.busy, true);
  assert.equal(row.lastEvent, "thread.turn.started");
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 1500);
});

test("recordUsage warns when the provider compacts context mid-turn", async () => {
  const { threadId } = await setup();
  host.state.logs.length = 0;
  await telemetry.recordTurnEvent(threadId, "thread.turn.started");
  await telemetry.recordUsage(threadId, { used: 60000, size: 100000 });
  assert.equal(host.state.logs.some(entry => /compact/i.test(entry.message)), false);
  const dropped = await telemetry.recordUsage(threadId, { used: 4000, size: 100000 });
  assert.equal(dropped.compacted, true);
  const row = await telemetry.getTelemetry(threadId);
  assert.equal(row.usedTokens, 4000);
  assert.equal(row.contextPct, 4);
  assert.equal(row.compactionFromTokens, 60000);
  assert.equal(row.compactionToTokens, 4000);
  assert.equal(row.compactionFromPct, 60);
  assert.equal(row.compactionAt > 0, true);
  assert.ok(host.state.logs.some(entry => entry.level === "warn" && /Provider compacted at 60% before rollover/.test(entry.message)));
  host.state.logs.length = 0;
  const small = await telemetry.recordUsage(threadId, { used: 1000, size: 100000 });
  assert.equal(small.compacted, false);
  assert.equal(host.state.logs.some(entry => /compact/i.test(entry.message)), false);
});

test("rollover config merges defaults, host settings, project rules and role overrides", async () => {
  const defaults = telemetry.resolveRolloverConfig({}, "implementer");
  assert.deepEqual({ ...defaults }, {
    handoffWarnRatio: 0.35, handoffTurnEndRatio: 0.5, handoffHardRatio: 0.7,
    handoffReserveTokens: 24000, handoffScope: "total",
  });
  host.state.values.handoffWarnRatio = "0.2";
  host.state.values.handoffRoleOverrides = JSON.stringify({ supervisor: { handoffHardRatio: 0.9 } });
  try {
    const fromHost = telemetry.resolveRolloverConfig({}, "supervisor");
    assert.equal(fromHost.handoffWarnRatio, 0.2);
    assert.equal(fromHost.handoffHardRatio, 0.9);
    const project = telemetry.resolveRolloverConfig({
      handoffTurnEndRatio: 0.6,
      handoffScope: "after-prefix",
      handoffReserveTokens: 2000,
      handoffRoleOverrides: { reviewer: { handoffWarnRatio: 0.1 } },
    }, "reviewer");
    assert.equal(project.handoffTurnEndRatio, 0.6);
    assert.equal(project.handoffScope, "after-prefix");
    assert.equal(project.handoffReserveTokens, 2000);
    assert.equal(project.handoffWarnRatio, 0.1);
  } finally {
    host.reset();
  }
});

test("total and after-prefix scopes use different denominators", () => {
  const total = telemetry.contextRatio(4000, 10000, { handoffScope: "total", handoffReserveTokens: 2000 });
  const after = telemetry.contextRatio(4000, 10000, { handoffScope: "after-prefix", handoffReserveTokens: 2000 });
  assert.equal(total, 0.4);
  assert.equal(after, 0.5);
  assert.equal(telemetry.contextPercent(4000, 10000), 40);
});

test("thresholds warn at warn ratio, then roll over at turn end in auto mode", async () => {
  const { projectId, ticket, threadId } = await setup();
  await mode.setMode(projectId, { mode: "auto" });
  await telemetry.recordUsage(threadId, { used: 4000, size: 10000 });
  const warn = await rollover.evaluateRollover(ticket.id, threadId);
  assert.equal(warn.action, "warn");
  await telemetry.recordUsage(threadId, { used: 6000, size: 10000 });
  const rolled = await rollover.evaluateRollover(ticket.id, threadId);
  assert.equal(rolled.action, "rollover");
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.status, "collecting");
  assert.equal(job.windowId, `${ticket.id}:w1`);
  assert.equal(job.modeEpoch, 1);
  assert.equal(job.sourceSeq >= 0, true);
  assert.equal(threads.state.sendIfIdleCalls.length, 1);
  assert.match(threads.state.sendIfIdleCalls[0].text, /## Handoff/);
  const fresh = await store.ticketRow(ticket.id);
  assert.equal(fresh.handoffRollovers, 1);
  assert.equal(fresh.rollover.auto, true);
});

test("manual mode refuses rollover, supervised mode allows it, and archived threads are ignored", async () => {
  const manual = await setup();
  await telemetry.recordUsage(manual.threadId, { used: 8000, size: 10000 });
  const refused = await rollover.evaluateRollover(manual.ticket.id, manual.threadId);
  assert.equal(refused.action, "mode-refused");
  assert.equal(await handoffStore.readHandoff(manual.ticket.id), null);
  await mode.setMode(manual.projectId, { mode: "supervised" });
  const allowed = await rollover.evaluateRollover(manual.ticket.id, manual.threadId);
  assert.equal(allowed.action, "rollover");
  const archived = await setup();
  await mode.setMode(archived.projectId, { mode: "auto" });
  await telemetry.recordUsage(archived.threadId, { used: 9000, size: 10000 });
  threads.state.threads.get(archived.threadId).archivedAt = 1;
  assert.equal(await rollover.evaluateRollover(archived.ticket.id, archived.threadId), null);
});

test("turn-boundary guard suppresses auto-handoff after fresh prompt injection until a turn ends", async () => {
  const { projectId, ticket, threadId } = await setup();
  await mode.setMode(projectId, { mode: "auto" });
  await telemetry.markPromptInjected(threadId, { ticketId: ticket.id, projectId });
  await telemetry.recordUsage(threadId, { used: 8000, size: 10000 });
  const waiting = await rollover.evaluateRollover(ticket.id, threadId);
  assert.equal(waiting.action, "wait-turn-boundary");
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
  await telemetry.recordTurnEvent(threadId, "thread.turn.ended", {});
  const rolled = await rollover.evaluateRollover(ticket.id, threadId);
  assert.equal(rolled.action, "rollover");
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "collecting");
});

test("auto handoff refuses a stale captured mode epoch", async () => {
  const { projectId, ticket, threadId } = await setup();
  await mode.setMode(projectId, { mode: "auto" });
  const captured = await mode.captureEpoch(projectId);
  await mode.setMode(projectId, { mode: "supervised" });
  await assert.rejects(() => handoff.startHandoff(ticket.id, { auto: true, sourceThreadIds: [threadId], persona: null, modeEpoch: captured }), /Mode changed/);
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
});

test("thread.usage and thread.turn.ended events drive telemetry, handoff collection and budget in main", async () => {
  const { handleEvent } = await import("./main.js");
  const { projectId, ticket, threadId } = await setup("backlog", { budgetTokens: 1000 });
  const HANDOFF = "## Handoff\n\n### Goal\nShip it\n\n### Verified\nTests pass\n";
  await handleEvent(eventJob("usage", threadId, { used: 1200, size: 10000 }));
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 1200);
  assert.equal((await store.ticketRow(ticket.id)).budgetLimited, true);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: [threadId], persona: null });
  await handleEvent(eventJob("turn.ended", threadId, { outcome: "completed", lastAssistantMessage: { text: HANDOFF, seq: 5 } }));
  const detail = await store.ticketRow(ticket.id);
  assert.ok(detail);
  assert.equal(threads.state.spawned.length, 1);
  assert.equal((await handoffStore.readHandoff(ticket.id)), null);
  void projectId;
});

test("kg kanban rules configures handoff thresholds, scope, role overrides and gates", async () => {
  const { execute } = await import("./cli.js");
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const rules = await execute({ command: "rules", argv: ["--handoff-warn-ratio", "0.2", "--handoff-turn-end-ratio", "0.4", "--handoff-hard-ratio", "0.8", "--handoff-reserve-tokens", "1200", "--handoff-scope", "after-prefix", "--json"], projectId, threadId: null });
  assert.equal(rules.handoffWarnRatio, 0.2);
  assert.equal(rules.handoffTurnEndRatio, 0.4);
  assert.equal(rules.handoffHardRatio, 0.8);
  assert.equal(rules.handoffReserveTokens, 1200);
  assert.equal(rules.handoffScope, "after-prefix");
  const withRole = await execute({ command: "rules", argv: ["--handoff-role", "reviewer", "--handoff-warn-ratio", "0.1", "--json"], projectId, threadId: null });
  assert.equal(withRole.handoffRoleOverrides.reviewer.handoffWarnRatio, 0.1);
  const both = await execute({ command: "rules", argv: ["--handoff-role", "supervisor", "--handoff-hard-ratio", "0.9", "--json"], projectId, threadId: null });
  assert.equal(both.handoffRoleOverrides.reviewer.handoffWarnRatio, 0.1);
  assert.equal(both.handoffRoleOverrides.supervisor.handoffHardRatio, 0.9);
  const withGates = await execute({ command: "rules", argv: ["--gates", JSON.stringify({ "in-progress->review": ["clean-worktree"] }), "--json"], projectId, threadId: null });
  assert.deepEqual(withGates.gates, { "in-progress->review": ["clean-worktree"] });
  await assert.rejects(() => execute({ command: "rules", argv: ["--handoff-warn-ratio", "0.9"], projectId, threadId: null }), /warn <= turn-end/);
  await assert.rejects(() => execute({ command: "rules", argv: ["--handoff-role", "reviewer"], projectId, threadId: null }), /needs a handoff threshold/);
});

test("kg kanban ticket edit sets budget, fix-round and rollover limits", async () => {
  const { execute } = await import("./cli.js");
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const ticket = await store.createTicket({ projectId, title: "Limits", kind: "task" });
  const edited = await execute({ command: "ticket", argv: ["edit", ticket.id, "--budget-tokens", "2500", "--max-fix-rounds", "4", "--max-handoff-rollovers", "5", "--json"], projectId, threadId: null });
  assert.equal(edited.budgetTokens, 2500);
  assert.equal(edited.maxFixRounds, 4);
  assert.equal(edited.maxHandoffRollovers, 5);
  const cleared = await execute({ command: "ticket", argv: ["edit", ticket.id, "--budget-tokens", "none", "--json"], projectId, threadId: null });
  assert.equal(cleared.budgetTokens, null);
});

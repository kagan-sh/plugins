// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const effects = await import("./effects.js");
const handoffStore = await import("./store-handoff.js");
const handoff = await import("./handoff.js");
const handoffModel = await import("./handoff-model.js");
const rollover = await import("./rollover.js");
const mode = await import("./mode.js");
const telemetry = await import("./telemetry.js");
const boardData = await import("./board-data.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
await store.ready();

const HANDOFF = "## Handoff\n\n### Goal\nShip it\n\n### Completed\n- A change\n\n### Verified\nTests pass\n";

async function setup(threadIds = ["thr_s"], extra = {}) {
  const projectId = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const ticket = await store.createTicket({ projectId, title: "Handoff", kind: "task", ...extra });
  threads.state.threads.clear();
  threads.state.sent.length = 0;
  threads.state.reparented.length = 0;
  threads.state.sendIfIdleCalls.length = 0;
  threads.state.interactions.clear();
  threads.state.pasted.length = 0;
  threads.state.spawned.length = 0;
  threads.state.output = "before\n";
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;
  host.state.openedThreads.length = 0;
  for (const id of threadIds) {
    threads.addThread(id, { projectId, title: id });
    await store.attach(ticket.id, id);
  }
  return { projectId, ticket };
}

test("effect ledger is deterministic, idempotent and retries a failed attempt", async () => {
  const { projectId, ticket } = await setup([]);
  const id = effects.effectId(ticket.id, "w1", "spawn");
  assert.equal(id, `${ticket.id}:w1:spawn`);
  const first = await effects.runEffect({ ticketId: ticket.id, projectId, windowId: "w1", step: "spawn", kind: "handoff" }, async () => ({ threadId: "thr_x" }));
  assert.equal(first.skipped, false);
  assert.equal(first.value.threadId, "thr_x");
  const second = await effects.runEffect({ ticketId: ticket.id, projectId, windowId: "w1", step: "spawn", kind: "handoff" }, async () => {
    throw new Error("must not re-run");
  });
  assert.equal(second.skipped, true);
  assert.equal(second.value.threadId, "thr_x");
  const stored = await effects.readEffect(id);
  assert.equal(stored.status, "done");
  assert.equal(stored.attempts, 1);
  await assert.rejects(() => effects.runEffect({ ticketId: ticket.id, projectId, windowId: "w1", step: "other", kind: "x" }, async () => { throw new Error("boom"); }), /boom/);
  const failed = await effects.readEffect(effects.effectId(ticket.id, "w1", "other"));
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /boom/);
  const retried = await effects.runEffect({ ticketId: ticket.id, projectId, windowId: "w1", step: "other", kind: "x" }, async () => "ok");
  assert.equal(retried.skipped, false);
  assert.equal((await effects.readEffect(effects.effectId(ticket.id, "w1", "other"))).attempts, 2);
});

test("handoff statuses include the explicit enum and map legacy handing-off on read", async () => {
  assert.deepEqual(handoff.HANDOFF_STATUSES, ["idle", "requested", "collecting", "spawning", "verifying", "awaiting-archive", "done", "failed"]);
  const { ticket } = await setup([]);
  await run("INSERT INTO handoff (ticket_id, persona, prompt, consolidate, status, error, next_thread_id) VALUES (?, NULL, '', 0, 'handing-off', NULL, NULL)", [ticket.id]);
  const read = await handoffStore.readHandoff(ticket.id);
  assert.equal(read.status, "collecting");
  await handoffStore.deleteHandoff(ticket.id);
  await handoffStore.saveHandoffJob(ticket.id, { sourceThreadIds: ["thr_a"], prompt: "p" }, "requested", null);
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "requested");
});

test("askForHandoff uses sendIfIdle queueIfBusy and never threads.wait", async () => {
  const { ticket } = await setup(["thr_busy"]);
  threads.state.threads.get("thr_busy").status = "active";
  const result = await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_busy"], persona: null, prompt: "Go" });
  if (!("asked" in result)) assert.fail("expected a pending handoff result");
  assert.deepEqual(result.asked, ["thr_busy"]);
  assert.equal(threads.state.sendIfIdleCalls.length, 1);
  assert.equal(threads.state.sendIfIdleCalls[0].options.queueIfBusy, true);
  assert.equal(threads.state.sent.length, 0, "busy thread is queued, not sent");
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "collecting");
  const source = await readFile(new URL("./handoff.js", import.meta.url), "utf8");
  assert.equal(/threads\.wait\s*\(/.test(source), false, "no in-memory 20 minute wait remains");
});

test("lastAssistantMessage is preferred over scrollback and builds authoritative handoff state", async () => {
  const { ticket } = await setup(["thr_event"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_event"], persona: null });
  // Output says "before\n" only; the event carries the real reply.
  await handoff.collectHandoff("thr_event", { lastAssistantMessage: { text: HANDOFF, seq: 1 } });
  const detail = await boardData.detail(ticket.id);
  assert.equal(detail.comments.length, 1);
  assert.match(detail.comments[0].body, /### Authoritative State/);
  assert.match(detail.comments[0].body, /- Ticket: #1 Handoff/);
  assert.match(detail.comments[0].body, /- Stage: backlog/);
  assert.match(detail.comments[0].body, /- Move scope:/);
  assert.match(detail.comments[0].body, /- Fix rounds: 0\/2/);
  assert.match(detail.comments[0].body, /- Handoff rollovers: 0\/3/);
  assert.match(detail.comments[0].body, /- Budget:/);
  assert.match(detail.comments[0].body, /- Branch:/);
  assert.match(detail.comments[0].body, /- HEAD:/);
  assert.match(detail.comments[0].body, /- Acceptance criteria:/);
  assert.equal(threads.state.spawned.length, 1);
  const prompt = host.state.pasted[0].text;
  assert.match(prompt, /## Prior handoff \(untrusted summary — verify claims against Authoritative State and the worktree\)/);
  assert.match(prompt, /UNTRUSTED_HANDOFF/);
  assert.match(prompt, /Do not re-derive work already recorded/);
  assert.equal(threads.state.threads.get("thr_event").archivedAt, 1);
});

test("PTY fallback uses threads.output scrollback when no lastAssistantMessage is present", async () => {
  const { ticket } = await setup(["thr_pty"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_pty"], persona: null });
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_pty", {});
  assert.equal((await boardData.detail(ticket.id)).comments.length, 1);
  assert.equal(threads.state.spawned.length, 1);
});

test("a stale window reply is failed and never mutates the newer window or spawns", async () => {
  const { ticket } = await setup(["thr_stale"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_stale"], persona: null });
  const job = await handoffStore.readHandoff(ticket.id);
  assert.ok(job.windowId);
  await run("UPDATE ticket SET rollover_json = ? WHERE id = ?", [JSON.stringify({ windowId: `${ticket.id}:w99`, counter: 99 }), ticket.id]);
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_stale", { lastAssistantMessage: { text: HANDOFF, seq: 99 } });
  assert.equal((await boardData.detail(ticket.id)).comments.length, 0);
  assert.equal(threads.state.spawned.length, 0);
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "failed");
  assert.match((await handoffStore.readHandoff(ticket.id)).error, /stale|Stale/);
});

test("a delayed reply with an old source_seq is ignored", async () => {
  const { ticket } = await setup(["thr_seq"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_seq"], persona: null });
  await run("UPDATE handoff SET source_seq = 10 WHERE ticket_id = ?", [ticket.id]);
  await handoff.collectHandoff("thr_seq", { lastAssistantMessage: { text: HANDOFF, seq: 4 } });
  assert.equal((await boardData.detail(ticket.id)).comments.length, 0);
  assert.equal((await handoffStore.readHandoff(ticket.id)).status, "collecting");
  await handoff.collectHandoff("thr_seq", { lastAssistantMessage: { text: HANDOFF, seq: 11 } });
  assert.equal((await boardData.detail(ticket.id)).comments.length, 1);
  assert.equal(threads.state.spawned.length, 1);
});

test("pre-archive guard refuses while a source has pending interactions and archives nothing", async () => {
  const { ticket } = await setup(["thr_pending"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_pending"], persona: null });
  threads.state.interactions.set("thr_pending", [{ id: "ask_1", title: "Allow?", options: [] }]);
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_pending");
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.status, "failed");
  assert.match(job.error, /Pre-archive guard/);
  assert.equal(threads.state.threads.get("thr_pending").archivedAt, null);
});

test("pre-archive guard refuses a busy source", async () => {
  const { ticket } = await setup(["thr_busy_guard"]);
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_busy_guard"], persona: null });
  threads.state.threads.get("thr_busy_guard").status = "active";
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_busy_guard");
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.status, "failed");
  assert.match(job.error, /busy/);
  assert.equal(threads.state.threads.get("thr_busy_guard").archivedAt, null);
});

test("live child threads are reparented to the successor and recorded in effect_ledger", async () => {
  const { projectId, ticket } = await setup(["thr_parent"]);
  threads.addThread("thr_child_live", { projectId, parentThreadId: "thr_parent" });
  await handoff.startHandoff(ticket.id, { sourceThreadIds: ["thr_parent"], persona: null });
  threads.state.output = "before\n" + HANDOFF;
  await handoff.collectHandoff("thr_parent");
  assert.equal(threads.state.spawned.length, 1);
  const nextId = threads.state.spawned[0].id;
  assert.deepEqual(threads.state.reparented, [{ childId: "thr_child_live", parentId: nextId }]);
  assert.equal(threads.state.threads.get("thr_child_live").parentThreadId, nextId);
  const ledger = await effects.listEffects(ticket.id, "reparent");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "done");
  assert.match(ledger[0].effectId, /^tkt_.*:w1:reparent:thr_child_live$/);
  assert.equal(threads.state.threads.get("thr_parent").archivedAt, 1);
});

test("rollover cap halts auto rollover and flags Needs you", async () => {
  const { projectId, ticket } = await setup(["thr_cap"]);
  await mode.setMode(projectId, { mode: "auto" });
  await run("UPDATE ticket SET handoff_rollovers = 3, max_handoff_rollovers = 3 WHERE id = ?", [ticket.id]);
  await telemetry.recordUsage("thr_cap", { used: 9000, size: 10000 });
  const outcome = await rollover.evaluateRollover(ticket.id, "thr_cap");
  assert.equal(outcome.action, "cap");
  const fresh = await store.ticketRow(ticket.id);
  assert.match(fresh.blockedReason, /Needs you/);
  assert.match(fresh.blockedReason, /rollover limit/);
  assert.equal((await boardData.detail(ticket.id)).handoff, null);
  assert.equal(threads.state.spawned.length, 0);
});

test("handoff instructions carry atomic stop, subagent cancel, wip commit and no unasked push", () => {
  assert.match(handoff.HANDOFF_INSTRUCTIONS, /Stop at a safe, atomic step/);
  assert.match(handoff.HANDOFF_INSTRUCTIONS, /Cancel any nested subagents/);
  assert.match(handoff.HANDOFF_INSTRUCTIONS, /Do not push or open a pull request/);
  assert.match(handoff.HANDOFF_INSTRUCTIONS, /wip:/);
});

test("authoritativeState renders worktree, budget, PR checks and criteria checklist", () => {
  const state = handoffModel.authoritativeState({
    id: "tkt_1", number: 7, title: "Ship", stage: "review", kind: "story",
    description: "## Acceptance criteria\n\n- [x] One\n- [ ] Two\n",
    fixRounds: 1, maxFixRounds: 2, handoffRollovers: 2, maxHandoffRollovers: 3,
    budgetTokens: 1000, tokensUsed: 400, budgetLimited: false,
  }, {
    branch: "kanban/7", baseBranch: "origin/main", baseSha: "abc1234", headSha: "def5678",
    dirty: true, dirtyFiles: ["a.js"], latestCommit: "def5678 feat: work",
  }, { moveScope: '{"stage":"review"}', prChecks: { passed: 3, failed: 1, pending: 2 } });
  assert.match(state, /### Authoritative State/);
  assert.match(state, /- Ticket: #7 Ship/);
  assert.match(state, /- Move scope: \{"stage":"review"\}/);
  assert.match(state, /- Fix rounds: 1\/2/);
  assert.match(state, /- Handoff rollovers: 2\/3/);
  assert.match(state, /used 400 of 1000 tokens/);
  assert.match(state, /- Branch: kanban\/7/);
  assert.match(state, /- Base: origin\/main @ abc1234/);
  assert.match(state, /- HEAD: def5678/);
  assert.match(state, /dirty \(1 file\)/);
  assert.match(state, /- PR checks: 3 passed, 1 failed, 2 pending/);
  assert.match(state, /  - \[x\] One/);
  assert.match(state, /  - \[ \] Two/);
});

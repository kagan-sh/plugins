// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { joinParentTicket, handleEvent } = await import("./main.js");
const store = await import("./store.js");
const mode = await import("./mode.js");
const supervisorWake = await import("./supervisor-wake.js");
const autoMode = await import("./auto-mode.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { eventJob } = await import("./test/support/event-job.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("a thread spawned by a ticket's thread joins that ticket", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Parent", kind: "task" });
  threads.addThread("thr_parent", { projectId });
  await store.attach(ticket.id, "thr_parent");
  threads.addThread("thr_child", { projectId, parentThreadId: "thr_parent" });
  await joinParentTicket("thr_child");
  assert.equal((await store.ticketOfThread("thr_child"))?.id, ticket.id);
});

test("a child already on another ticket is left alone", async () => {
  const projectId = await project();
  const first = await store.createTicket({ projectId, title: "First", kind: "task" });
  const second = await store.createTicket({ projectId, title: "Second", kind: "task" });
  threads.addThread("thr_p2", { projectId });
  await store.attach(first.id, "thr_p2");
  threads.addThread("thr_c2", { projectId, parentThreadId: "thr_p2" });
  await store.attach(second.id, "thr_c2");
  await joinParentTicket("thr_c2");
  assert.equal((await store.ticketOfThread("thr_c2"))?.id, second.id);
});

test("a Done or proposed parent does not take a new child", async () => {
  const projectId = await project();
  const done = await store.createTicket({ projectId, title: "Done", kind: "task" });
  threads.addThread("thr_p3", { projectId });
  await store.attach(done.id, "thr_p3");
  await store.moveTicket(done.id, "done", "wont-do");
  threads.addThread("thr_c3", { projectId, parentThreadId: "thr_p3" });
  await joinParentTicket("thr_c3");
  assert.equal(await store.ticketOfThread("thr_c3"), null);
});

test("opening the board opens the shown project's board, not a ticket that needs you", async () => {
  const host = await import("./test/support/kagan-host.js");
  const { handleCommand } = await import("./main.js");
  const own = await project();
  const other = await project();
  const ticket = await store.createTicket({ projectId: own, title: "Needs a look", kind: "task" });
  await store.proposeMove(ticket.id, "in-progress");
  const elsewhere = await store.createTicket({ projectId: other, title: "Elsewhere needs you", kind: "task" });
  await store.proposeMove(elsewhere.id, "in-progress");
  host.reset();
  await handleCommand({ id: "job_cmd", kind: "command", command: "open-board", projectId: other, threadId: null });
  assert.deepEqual(host.state.openedPanels.at(-1), {
    id: "board",
    props: { projectId: other, ticketId: undefined },
  });
});

test("concurrent events for one unseen thread run in arrival order without UNIQUE errors", async () => {
  const { handleJob } = await import("./main.js");
  const telemetry = await import("./telemetry.js");
  const workerId = `thr_burst_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(workerId, { status: "active" });
  host.state.logs.length = 0;
  await Promise.all([
    handleJob({ kind: "event", id: "job_1", type: "usage", threadId: workerId, projectId: "prj_test", data: { used: 5000, size: 10000 } }),
    handleJob({ kind: "event", id: "job_2", type: "turn.started", threadId: workerId, projectId: "prj_test", data: null }),
    handleJob({ kind: "event", id: "job_3", type: "turn.ended", threadId: workerId, projectId: "prj_test", data: { outcome: "completed", error: null, lastAssistantMessage: { text: "done", seq: 3 } } }),
  ]);
  const row = await telemetry.getTelemetry(workerId);
  assert.equal(row.usedTokens, 5000);
  assert.equal(row.contextSize, 10000);
  assert.equal(row.busy, false);
  assert.equal(row.lastEvent, "thread.turn.ended");
  assert.equal(row.lastOutcome, "completed");
  assert.equal(row.lastAssistantText, "done");
  assert.equal(host.state.logs.some(entry => entry.level === "error" && /UNIQUE/i.test(entry.message)), false);
});

test("a repeated busy mark does not wake watchers", async () => {
  const { handleEvent } = await import("./main.js");
  const threadId = `thr_busy_${Math.random().toString(36).slice(2, 8)}`;
  const start = store.currentGeneration();
  await handleEvent(eventJob("turn.started", threadId));
  assert.equal(store.currentGeneration(), start + 1);
  await handleEvent(eventJob("turn.started", threadId));
  assert.equal(store.currentGeneration(), start + 1);
  await handleEvent(eventJob("turn.ended", threadId));
  assert.equal(store.currentGeneration(), start + 2);
});

test("an attached thread finishing wakes the project supervisor", async (t) => {
  const projectId = await project();
  const supervisorId = `thr_sup_${Math.random().toString(36).slice(2, 8)}`;
  const workerId = `thr_worker_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(workerId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Wake integration", kind: "task" });
  await store.attach(ticket.id, workerId);
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId, actorThreadId: null });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  await handleEvent(eventJob("waiting", workerId));
  assert.equal(threads.state.sent.length, 0, "the wake is debounced, not immediate");
  const flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 1);
  assert.equal(threads.state.sent[0].id, supervisorId);
  assert.match(threads.state.sent[0].text, /#1 Wake integration/);
  assert.match(threads.state.sent[0].text, new RegExp(`kg kanban brief --project ${projectId} --json`));
  assert.match(threads.state.sent[0].text, /quiet: true/);
});

test("ticket wakes ignore supervisor self-events and coalesce while the supervisor is busy", async (t) => {
  const projectId = await project();
  const supervisorId = `thr_sup_${Math.random().toString(36).slice(2, 8)}`;
  const workerId = `thr_worker_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(workerId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Original title", kind: "task" });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId, actorThreadId: null });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  await store.editTicket(ticket.id, { title: "Edited by supervisor" }, { actorThreadId: supervisorId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(supervisorWake.pendingWakes(projectId).length, 0);
  assert.equal(threads.state.sent.length, 0);

  await handleEvent(eventJob("turn.started", supervisorId));
  await store.editTicket(ticket.id, { title: "Edited by worker" }, { actorThreadId: workerId });
  await store.createTicket({ projectId, title: "Created by worker", kind: "task", actorThreadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(threads.state.sent.length, 0, "nothing wakes while the supervisor is busy");
  assert.ok(supervisorWake.pendingWakes(projectId).length >= 2);

  await handleEvent(eventJob("turn.ended", supervisorId));
  assert.equal(threads.state.sent.length, 1, "one trailing wake is sent when the supervisor finishes");
  assert.equal(threads.state.sent[0].id, supervisorId);
  assert.match(threads.state.sent[0].text, /Edited by worker/);
  assert.match(threads.state.sent[0].text, /Created by worker/);

  await handleEvent(eventJob("waiting", supervisorId));
  assert.equal(threads.state.sent.length, 1, "later finish events do not double-wake");
});

test("thread.started applies safe mode=auto once to a worker attached in an auto-mode project", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  host.state.logs.length = 0;
  const projectId = await project();
  const supervisorId = `thr_sup_${Math.random().toString(36).slice(2, 8)}`;
  const workerId = `thr_worker_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(supervisorId, { projectId });
  threads.addThread(workerId, { projectId });
  const ticket = await store.createTicket({ projectId, title: "Auto mode worker", kind: "task" });
  await store.attach(ticket.id, workerId);
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId, actorThreadId: null });

  await handleEvent(eventJob("started", workerId));
  await handleEvent(eventJob("started", workerId));
  assert.deepEqual(threads.state.optionCalls, [{ id: workerId, key: "mode", value: "auto" }]);
  assert.equal(threads.state.optionCalls.some(call => call.value === "approve_all"), false);
  assert.ok(host.state.logs.some(entry => entry.level === "debug" && entry.message.includes(`Applied safe mode=auto to thread ${workerId}`)));
});

test("thread.started skips auto mode in manual and supervised projects and for the supervisor", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  for (const boardMode of ["manual", "supervised"]) {
    const projectId = await project();
    const workerId = `thr_${boardMode}_${Math.random().toString(36).slice(2, 8)}`;
    threads.addThread(workerId, { projectId });
    const ticket = await store.createTicket({ projectId, title: `Board ${boardMode}`, kind: "task" });
    await store.attach(ticket.id, workerId);
    await mode.setMode(projectId, { mode: boardMode, actorThreadId: null });
    await handleEvent(eventJob("started", workerId));
  }

  const autoProject = await project();
  const supervisorId = `thr_sup_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(supervisorId, { projectId: autoProject });
  const supervisorTicket = await store.createTicket({ projectId: autoProject, title: "Supervisor thread", kind: "task" });
  await store.attach(supervisorTicket.id, supervisorId);
  await mode.setMode(autoProject, { mode: "auto", supervisorThreadId: supervisorId, actorThreadId: null });
  await handleEvent(eventJob("started", supervisorId));
  assert.equal(threads.state.optionCalls.length, 0);
});

test("thread.started skips loose threads and orchestrator metadata before supervisorThreadId is stored", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  const looseId = `thr_loose_${Math.random().toString(36).slice(2, 8)}`;
  const orchestratorId = `thr_orch_meta_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(looseId, { projectId });
  threads.addThread(orchestratorId, { projectId, metadata: { kanbanRole: "supervisor", kanbanOrchestrator: true } });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: null, actorThreadId: null });
  await handleEvent(eventJob("started", looseId));
  await handleEvent(eventJob("started", orchestratorId));
  assert.deepEqual(threads.state.optionCalls, []);
});

test("stop, exit, archive and delete forget a thread so restarts apply auto mode again", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  /** @type {("stopped" | "exited" | "archived" | "deleted")[]} */
  const lifecycleEvents = ["stopped", "exited", "archived", "deleted"];
  for (const event of lifecycleEvents) {
    autoMode.resetAutoMode();
    threads.state.optionCalls.length = 0;
    const projectId = await project();
    const workerId = `thr_${event}_${Math.random().toString(36).slice(2, 8)}`;
    threads.addThread(workerId, { projectId, status: "idle" });
    const ticket = await store.createTicket({ projectId, title: `Lifecycle thread.${event}`, kind: "task" });
    await store.attach(ticket.id, workerId);
    await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
    await handleEvent(eventJob("started", workerId));
    assert.equal(threads.state.optionCalls.length, 1);
    assert.equal(autoMode.attemptedThreads().includes(workerId), true);
    await handleEvent(eventJob(event, workerId));
    assert.equal(autoMode.attemptedThreads().includes(workerId), false, `thread.${event} forgets the thread`);
    if (event !== "deleted") {
      await handleEvent(eventJob("started", workerId));
      assert.equal(threads.state.optionCalls.length, 2, `thread.${event} lets a restart apply auto mode again`);
    }
  }
});

test("joinParentTicket applies auto mode after the write queue releases", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  const ticket = await store.createTicket({ projectId, title: "Parent auto", kind: "task" });
  threads.addThread("thr_parent_auto", { projectId });
  await store.attach(ticket.id, "thr_parent_auto");
  threads.addThread("thr_child_auto", { projectId, parentThreadId: "thr_parent_auto" });
  await joinParentTicket("thr_child_auto");
  assert.equal((await store.ticketOfThread("thr_child_auto"))?.id, ticket.id);
  assert.deepEqual(threads.state.optionCalls, [{ id: "thr_child_auto", key: "mode", value: "auto" }]);
});

test("thread.started tolerates a provider that rejects mode=auto and never throws", async (t) => {
  t.after(() => {
    threads.state.optionError = null;
    autoMode.resetAutoMode();
  });
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  host.state.logs.length = 0;
  const projectId = await project();
  const workerId = `thr_reject_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(workerId, { projectId });
  const ticket = await store.createTicket({ projectId, title: "Rejecting provider", kind: "task" });
  await store.attach(ticket.id, workerId);
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  threads.state.optionError = new Error("provider does not support mode=auto");

  await handleEvent(eventJob("started", workerId));
  assert.equal(threads.state.optionCalls.length, 0);
  assert.ok(host.state.logs.some(entry => entry.level === "debug" && entry.message.includes("Couldn't apply mode=auto")));
  assert.equal(host.state.logs.some(entry => entry.level === "error"), false);
});

test("a child joining a parent ticket preserves an idle parent writer", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Parent idle", kind: "task" });
  threads.addThread("thr_parent_idle", { projectId, status: "idle" });
  await store.attach(ticket.id, "thr_parent_idle");
  threads.addThread("thr_child_idle", { projectId, parentThreadId: "thr_parent_idle" });
  await joinParentTicket("thr_child_idle");
  assert.equal(threads.state.threads.get("thr_parent_idle").archivedAt, null);
  assert.equal((await store.ticketOfThread("thr_parent_idle"))?.id, ticket.id);
  assert.equal((await store.ticketOfThread("thr_child_idle"))?.id, ticket.id);
});

test("a child joining a parent ticket attaches while the parent writer is active", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Parent active", kind: "task" });
  threads.addThread("thr_parent_active", { projectId, status: "active" });
  await store.attach(ticket.id, "thr_parent_active");
  threads.addThread("thr_child_active", { projectId, parentThreadId: "thr_parent_active" });
  await joinParentTicket("thr_child_active");
  assert.equal(threads.state.threads.get("thr_parent_active").archivedAt, null);
  assert.equal(await store.threadRole("thr_parent_active"), "writer");
  assert.equal(await store.threadRole("thr_child_active"), "writer");
  assert.equal((await store.ticketOfThread("thr_parent_active"))?.id, ticket.id);
  assert.equal((await store.ticketOfThread("thr_child_active"))?.id, ticket.id);
});

test("thread.usage events do not trigger GitHub PR refreshes", async (t) => {
  const github = await import("./github.js");
  const processHost = await import("./test/support/kagan-process.js");
  const projectId = await project();
  await store.linkRepo(projectId, "owner/repo");
  const ticket = await store.createTicket({ projectId, title: "Usage spam", kind: "task" });
  const workerId = `thr_usage_pr_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(workerId, { projectId, status: "active" });
  await store.attach(ticket.id, workerId);

  let ghCalls = 0;
  t.after(() => {
    github.clearProjectPullCache();
    processHost.state.handler = null;
  });
  processHost.state.handler = () => {
    ghCalls += 1;
    return { exitCode: 0, stdout: "[]", stderr: "" };
  };

  // Seed cache and backdate via fake clock so cooldown would have elapsed if called.
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    await github.refreshProjectPulls(projectId, ["owner/repo"], { pendingRefreshMs: 60_000 });
    assert.equal(ghCalls, 1);

    clock += 60_000;
    await handleEvent({ kind: "event", id: "job_u1", type: "usage", threadId: workerId, projectId, data: { used: 1000, size: 10000 } });
    await handleEvent({ kind: "event", id: "job_u2", type: "usage", threadId: workerId, projectId, data: { used: 2000, size: 10000 } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ghCalls, 1, "thread.usage must never trigger PR refreshes");

    // A turn.ended after cooldown triggers a single background refresh.
    await handleEvent(eventJob("turn.ended", workerId));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ghCalls, 2, "thread.turn.ended refreshes after cooldown");
  } finally {
    Date.now = realNow;
  }
});

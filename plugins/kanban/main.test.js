// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { joinParentTicket, handleEvent } = await import("./main.js");
const store = await import("./store.js");
const mode = await import("./mode.js");
const supervisorWake = await import("./supervisor-wake.js");
const threads = await import("./test/support/kagan-threads.js");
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
  await handleCommand({ command: "open-board", projectId: other });
  assert.deepEqual(host.state.openedPanels.at(-1), {
    id: "board",
    props: { projectId: other, ticketId: undefined },
  });
});

test("a repeated busy mark does not wake watchers", async () => {
  const { handleEvent } = await import("./main.js");
  const threadId = `thr_busy_${Math.random().toString(36).slice(2, 8)}`;
  const start = store.currentGeneration();
  await handleEvent({ type: "thread.turn.started", threadId });
  assert.equal(store.currentGeneration(), start + 1);
  await handleEvent({ type: "thread.turn.started", threadId });
  assert.equal(store.currentGeneration(), start + 1);
  await handleEvent({ type: "thread.turn.ended", threadId });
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

  await handleEvent({ type: "thread.waiting", threadId: workerId });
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

  await handleEvent({ type: "thread.turn.started", threadId: supervisorId });
  await store.editTicket(ticket.id, { title: "Edited by worker" }, { actorThreadId: workerId });
  await store.createTicket({ projectId, title: "Created by worker", kind: "task", actorThreadId: workerId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(threads.state.sent.length, 0, "nothing wakes while the supervisor is busy");
  assert.ok(supervisorWake.pendingWakes(projectId).length >= 2);

  await handleEvent({ type: "thread.turn.ended", threadId: supervisorId });
  assert.equal(threads.state.sent.length, 1, "one trailing wake is sent when the supervisor finishes");
  assert.equal(threads.state.sent[0].id, supervisorId);
  assert.match(threads.state.sent[0].text, /Edited by worker/);
  assert.match(threads.state.sent[0].text, /Created by worker/);

  await handleEvent({ type: "thread.waiting", threadId: supervisorId });
  assert.equal(threads.state.sent.length, 1, "later finish events do not double-wake");
});

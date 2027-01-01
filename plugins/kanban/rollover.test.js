// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { query } = await import("kagan/database");
const store = await import("./store.js");
const telemetry = await import("./telemetry.js");
const rollover = await import("./rollover.js");
const mode = await import("./mode.js");
const queueForward = await import("./queue-forward.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

async function setupSupervisor() {
  host.reset();
  threads.state.threads.clear();
  threads.state.sent.length = 0;
  threads.state.sendIfIdleCalls.length = 0;
  threads.state.spawned.length = 0;
  threads.state.pasted.length = 0;
  threads.state.queues.clear();
  threads.state.queueCalls.length = 0;
  threads.state.unqueueCalls.length = 0;
  threads.state.queueError = null;
  threads.state.unqueueError = null;
  threads.state.archiveError = null;
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  const supervisorId = uid("thr_sup");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  return { projectId, supervisorId };
}

const QUEUED = [
  { id: 1, text: "Please also check the flaky test", origin: null },
  {
    id: 2,
    text: "Kanban supervisor wake for project prj_demo:\n- Ticket #1 changed\nRun `kg kanban brief --project prj_demo --json` for the full board.",
    origin: { kind: "plugin", pluginId: "dev.kagan.kanban", userGesture: false },
  },
  { id: 3, text: "Child thr_child finished its turn", source: "child" },
];

function queueRows(projectId) {
  return query("SELECT effect_id, kind, status, result_json FROM effect_ledger WHERE project_id = ? AND kind = 'queue-forward' ORDER BY effect_id", [projectId]);
}

test("supervisor rollover forwards queued user and wake messages to the successor before archiving", async () => {
  const { projectId, supervisorId } = await setupSupervisor();
  threads.state.queues.set(supervisorId, QUEUED.map(message => ({ ...message })));
  await telemetry.recordUsage(supervisorId, { used: 9000, size: 10000 });

  const result = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(result.action, "rollover");
  const nextId = threads.state.spawned.at(-1).id;
  assert.equal(result.threadId, nextId);
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);

  const sent = threads.state.sent.filter(item => item.id === nextId).map(item => item.text);
  assert.equal(sent.length, 1 + QUEUED.length, "startup prompt followed by each queued message");
  assert.deepEqual(sent.slice(1), QUEUED.map(message => message.text));
  assert.deepEqual(
    threads.state.unqueueCalls.filter(call => call.id === supervisorId).map(call => call.message),
    [1, 2, 3],
  );
  assert.equal(threads.state.queues.get(supervisorId).length, 0);

  assert.equal(result.forwardedQueue.forwarded, 3);
  assert.equal(result.forwardedQueue.unqueued, 3);
  assert.deepEqual(result.forwardedQueue.kinds, { user: 1, systemWake: 1, childWake: 1 });
  const rows = await queueRows(projectId);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => String(row.status) === "done"));
  const byId = new Map(rows.map(row => {
    const parsed = JSON.parse(String(row.result_json));
    return [parsed.messageId, parsed];
  }));
  assert.equal(byId.get(1).messageKind, "user");
  assert.equal(byId.get(2).messageKind, "system-wake");
  assert.equal(byId.get(3).messageKind, "child-wake");
});

test("supervisor rollover retries queue forwarding without duplicating or dropping after archive failure", async () => {
  const { projectId, supervisorId } = await setupSupervisor();
  threads.state.queues.set(supervisorId, QUEUED.slice(0, 2).map(message => ({ ...message })));
  threads.state.archiveError = new Error("archive locked");
  threads.state.unqueueError = new Error("queue locked");
  await telemetry.recordUsage(supervisorId, { used: 9000, size: 10000 });

  const first = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(first.action, "rollover");
  assert.equal(first.archived, false);
  assert.match(first.archiveWarning, /archive locked/);
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, null, "source stays live when archive failed");
  const nextId = first.threadId;
  assert.equal(threads.state.sent.filter(item => item.id === nextId).length, 1 + 2);
  assert.equal(threads.state.queues.get(supervisorId).length, 2, "unqueued rows remain when unqueue failed");

  threads.state.archiveError = null;
  threads.state.unqueueError = null;
  const second = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(second.action, "rollover");
  assert.equal(second.threadId, nextId);
  assert.equal(second.archived, true);
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);
  assert.equal(threads.state.queues.get(supervisorId).length, 0, "retry clears the source queue");
  assert.equal(threads.state.sent.filter(item => item.id === nextId).length, 1 + 2, "retry never duplicates forwarded messages");
  assert.equal((await queueRows(projectId)).length, 2);
});

test("queue forwarding safely no-ops when the host does not expose threads.queue", async () => {
  const calls = [];
  const fakeThreads = {
    async send(id, text) { calls.push({ id, text }); },
  };
  const summary = await queueForward.forwardQueuedMessages({
    threads: fakeThreads,
    sourceId: "thr_source",
    successorId: "thr_successor",
    projectId: "prj_unsupported",
    windowId: "w0",
    ticketId: null,
    scope: "supervisor:prj_unsupported",
  });
  assert.equal(summary.supported, false);
  assert.equal(summary.total, 0);
  assert.deepEqual(calls, []);
});

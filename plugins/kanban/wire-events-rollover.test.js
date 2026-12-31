// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { query } = await import("kagan/database");
const { handleEvent } = await import("./main.js");
const store = await import("./store.js");
const mode = await import("./mode.js");
const telemetry = await import("./telemetry.js");
const effects = await import("./effects.js");
const rollover = await import("./rollover.js");
const handoff = await import("./handoff.js");
const handoffStore = await import("./store-handoff.js");
const supervisorWake = await import("./supervisor-wake.js");
const autoMode = await import("./auto-mode.js");
const events = await import("./events.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
const HANDOFF = "## Handoff\n\n### Goal\nShip the widget\n\n### Completed\n- Normalized events\n\n### Verified\nTests pass\n";

async function setupProject() {
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  threads.state.threads.clear();
  threads.state.sent.length = 0;
  threads.state.pasted.length = 0;
  threads.state.reparented.length = 0;
  threads.state.sendIfIdleCalls.length = 0;
  threads.state.sendHook = null;
  threads.state.output = "before\n";
  host.reset();
  autoMode.resetAutoMode();
  supervisorWake.resetSupervisorWake();
  return projectId;
}

test("normalizeEventType handles unprefixed host wire names and thread.* prefixes alike", () => {
  for (const name of ["usage", "turn.started", "turn.ended", "idle", "waiting", "exited", "failed", "stopped", "created", "deleted", "started", "archived"]) {
    assert.equal(events.normalizeEventType(name), `thread.${name}`);
    assert.equal(events.normalizeEventType(`thread.${name}`), `thread.${name}`);
  }
  assert.equal(events.normalizeEventType("panel.closed"), "panel.closed");
  assert.equal(events.normalizeEventType(""), "");
});

test("unprefixed usage and turn events drive telemetry, budgets and auto-mode worker rollover with autoSend", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Wire worker", kind: "task" });
  const workerId = uid("thr_worker");
  threads.addThread(workerId, { projectId, status: "idle" });
  await store.attach(ticket.id, workerId, null, "writer");
  await mode.setMode(projectId, { mode: "auto" });
  threads.state.sent.length = 0;
  threads.state.pasted.length = 0;
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;

  await handleEvent({ type: "turn.started", threadId: workerId });
  let row = await telemetry.getTelemetry(workerId);
  assert.equal(row.busy, true);
  assert.equal(row.lastEvent, "thread.turn.started");

  await handleEvent({ type: "usage", threadId: workerId, data: { used: 9000, size: 10000 } });
  row = await telemetry.getTelemetry(workerId);
  assert.equal(row.usedTokens, 9000);
  assert.equal(row.contextSize, 10000);
  assert.equal(row.contextPct, 90);
  assert.equal((await store.ticketRow(ticket.id)).tokensUsed, 9000);
  assert.equal(await handoffStore.readHandoff(ticket.id), null, "the rollover waits for the turn boundary");

  await handleEvent({ type: "turn.ended", threadId: workerId, data: { outcome: "completed" } });
  const job = await handoffStore.readHandoff(ticket.id);
  assert.equal(job.status, "collecting");
  assert.equal((await store.ticketRow(ticket.id)).handoffRollovers, 1);

  await handleEvent({ type: "turn.ended", threadId: workerId, data: { outcome: "completed", lastAssistantMessage: { text: HANDOFF, seq: 7 } } });
  row = await telemetry.getTelemetry(workerId);
  assert.equal(row.busy, false);
  assert.equal(row.lastOutcome, "completed");
  assert.equal(row.lastAssistantText, HANDOFF);
  assert.equal(row.lastAssistantSeq, 7);
  const spawned = threads.state.spawned.at(-1);
  assert.ok(spawned, "a successor was spawned");
  assert.equal(threads.state.threads.get(workerId).archivedAt, 1);
  assert.equal(await handoffStore.readHandoff(ticket.id), null);
  assert.equal(host.state.pasted.length, 0, "auto-mode rollover sends instead of pasting");
  assert.equal(host.state.toasts.some(message => /Press Enter/.test(message)), false, "autoSend needs no Press Enter toast");
  const sentToSuccessor = threads.state.sent.find(item => item.id === spawned.id);
  assert.ok(sentToSuccessor, "the successor received its startup prompt");
  assert.match(sentToSuccessor.text, /Continue the work on ticket #1 "Wire worker"/);
  assert.match(sentToSuccessor.text, /UNTRUSTED_HANDOFF/);
  assert.match(sentToSuccessor.text, /Ship the widget/);

  const ledgerRows = await query("SELECT effect_id, kind, status FROM effect_ledger WHERE ticket_id = ? AND status = 'done' ORDER BY effect_id", [ticket.id]);
  const kinds = new Set(ledgerRows.map(item => String(item.kind)));
  for (const kind of ["handoff", "settle"]) assert.ok(kinds.has(kind), `${kind} effect is done`);
  assert.ok(ledgerRows.some(item => String(item.effect_id).endsWith(":spawn")), "successor spawn is recorded in the effect ledger");
});

test("unprefixed supervisor events roll over the project supervisor under mode epoch and effect ledger", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_supervisor");
  const childId = uid("thr_child");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(childId, { projectId, status: "idle", parentThreadId: supervisorId });
  await store.setBoardRules(projectId, {
    roleProfiles: { supervisor: { program: "supervisor-cli", link: "acp", options: { role: "supervisor" } } },
  });
  const initialMode = await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId, reason: "test" });
  assert.equal(initialMode.supervisorThreadId, supervisorId);
  assert.equal(initialMode.modeEpoch, 1);
  threads.state.output = `before\n${HANDOFF}`;
  threads.state.sent.length = 0;
  threads.state.pasted.length = 0;
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;

  await handleEvent({ type: "turn.started", threadId: supervisorId });
  await handleEvent({ type: "usage", threadId: supervisorId, data: { used: 9000, size: 10000 } });
  assert.equal((await telemetry.getTelemetry(supervisorId)).busy, true);
  const spawnsBefore = threads.state.spawned.length;

  await handleEvent({ type: "turn.ended", threadId: supervisorId, data: { outcome: "completed" } });
  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const spawn = threads.state.spawned.at(-1);
  assert.equal(spawn.options.program, "supervisor-cli");
  assert.equal(spawn.options.link, "acp");
  assert.deepEqual(spawn.options.options, { role: "supervisor" });
  assert.equal(spawn.options.metadata.role, "supervisor");
  assert.equal(spawn.options.metadata.kanbanRole, "supervisor");
  assert.equal(spawn.options.metadata.kanbanSupervisorProjectId, projectId);
  const nextSupervisorId = spawn.id;

  const updatedMode = await mode.getMode(projectId);
  assert.equal(updatedMode.mode, "auto");
  assert.equal(updatedMode.supervisorThreadId, nextSupervisorId);
  assert.equal(updatedMode.modeEpoch, 2, "switching supervisors advances the mode epoch");
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);
  assert.equal(threads.state.threads.get(childId).parentThreadId, nextSupervisorId);
  assert.deepEqual(threads.state.reparented, [{ childId, parentId: nextSupervisorId }]);
  assert.equal(host.state.pasted.length, 0, "auto-mode supervisor rollover sends instead of pasting");
  assert.equal(host.state.toasts.length, 0);
  const sent = threads.state.sent.find(item => item.id === nextSupervisorId);
  assert.ok(sent, "the supervisor successor received its startup prompt");
  assert.match(sent.text, new RegExp(`kg kanban brief --project ${projectId} --json`));
  assert.match(sent.text, /UNTRUSTED_HANDOFF/);
  assert.match(sent.text, /Ship the widget/);
  const nextTelemetry = await telemetry.getTelemetry(nextSupervisorId);
  assert.equal(nextTelemetry.projectId, projectId);
  assert.equal(nextTelemetry.promptPendingTurn, true);

  const ledgerRows = await query("SELECT effect_id, kind, status FROM effect_ledger WHERE project_id = ? ORDER BY effect_id", [projectId]);
  const doneKinds = new Set(ledgerRows.filter(row => String(row.status) === "done").map(row => String(row.kind)));
  for (const kind of ["supervisor-rollover", "supervisor-settle", "reparent", "supervisor-switch", "supervisor-archive"]) {
    assert.ok(doneKinds.has(kind), `${kind} effect is done`);
  }
  assert.ok(ledgerRows.some(row => String(row.effect_id).includes(`supervisor:${projectId}`) && String(row.effect_id).endsWith(":switch")));

  // Replaying events or re-evaluating the old supervisor never spawns a second successor.
  const spawnsAfterRollover = threads.state.spawned.length;
  await handleEvent({ type: "turn.ended", threadId: supervisorId, data: { outcome: "completed" } });
  assert.equal(await rollover.evaluateSupervisorRollover(projectId, supervisorId), null);
  assert.equal(threads.state.spawned.length, spawnsAfterRollover);
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextSupervisorId);
});

test("supervised supervisor rollover falls back to a structured handoff and pastes when not auto", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_supervised");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId });
  threads.state.output = "plain progress without a handoff block";
  threads.state.pasted.length = 0;
  threads.state.sent.length = 0;
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;

  await handleEvent({ type: "turn.started", threadId: supervisorId });
  await handleEvent({ type: "usage", threadId: supervisorId, data: { used: 8000, size: 10000 } });
  const spawnsBefore = threads.state.spawned.length;
  await handleEvent({ type: "turn.ended", threadId: supervisorId, data: { outcome: "completed" } });
  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const nextSupervisorId = threads.state.spawned.at(-1).id;
  assert.equal(host.state.pasted.length, 1);
  assert.equal(host.state.pasted[0].id, nextSupervisorId);
  assert.match(host.state.pasted[0].text, /## Handoff/);
  assert.match(host.state.pasted[0].text, /### Goal/);
  assert.match(host.state.pasted[0].text, /### Verified/);
  assert.match(host.state.pasted[0].text, new RegExp(projectId));
  assert.equal(host.state.toasts.length, 1);
  assert.match(host.state.toasts[0], /Press Enter/);
  assert.equal(threads.state.sent.length, 0);
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextSupervisorId);
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);
});

test("startThread autoSend sends the startup prompt while the default start stays paste-only", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  const projectId = await setupProject();
  const first = await store.createTicket({ projectId, title: "Send now", kind: "task" });
  threads.state.sent.length = 0;
  threads.state.pasted.length = 0;
  host.state.pasted.length = 0;
  host.state.toasts.length = 0;

  const sentThread = await handoff.startThread(first.id, { autoSend: true });
  assert.equal(threads.state.pasted.length, 0);
  assert.equal(host.state.pasted.length, 0);
  assert.equal(host.state.toasts.length, 0);
  const sent = threads.state.sent.find(item => item.id === sentThread.id);
  assert.ok(sent);
  assert.match(sent.text, /Run kg kanban ticket show/);
  assert.ok(sent.text.includes(first.id));
  assert.equal((await telemetry.getTelemetry(sentThread.id)).promptPendingTurn, true);

  const second = await store.createTicket({ projectId, title: "Paste later", kind: "task" });
  host.state.toasts.length = 0;
  const pastedThread = await handoff.startThread(second.id);
  assert.equal(host.state.pasted.length, 1);
  assert.equal(host.state.pasted[0].id, pastedThread.id);
  assert.equal(host.state.toasts.length, 1);
  assert.match(host.state.toasts[0], /Press Enter/);
});

test("unprefixed created, started, deleted and waiting events drive attach, auto mode, detach and supervisor wake", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  const parentTicket = await store.createTicket({ projectId, title: "Parent", kind: "task" });
  const parentThread = uid("thr_parent");
  threads.addThread(parentThread, { projectId, status: "idle" });
  await store.attach(parentTicket.id, parentThread);
  const childThread = uid("thr_child");
  threads.addThread(childThread, { projectId, status: "idle", parentThreadId: parentThread });

  await handleEvent({ type: "created", threadId: childThread });
  assert.equal((await store.ticketOfThread(childThread))?.id, parentTicket.id);

  await handleEvent({ type: "started", threadId: childThread });
  assert.deepEqual(threads.state.optionCalls.filter(call => call.id === childThread), [{ id: childThread, key: "mode", value: "auto" }]);
  assert.equal(autoMode.attemptedThreads().includes(childThread), true);

  const workerTicket = await store.createTicket({ projectId, title: "Wake", kind: "task" });
  const workerId = uid("thr_worker");
  threads.addThread(workerId, { projectId, status: "idle" });
  await store.attach(workerTicket.id, workerId);
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  await handleEvent({ type: "waiting", threadId: workerId });
  const flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  assert.equal(threads.state.sent.length, 1);
  assert.equal(threads.state.sent[0].id, supervisorId);
  assert.match(threads.state.sent[0].text, /#2 Wake/);

  await handleEvent({ type: "deleted", threadId: childThread });
  assert.equal(await store.ticketOfThread(childThread), null);
  assert.equal(autoMode.attemptedThreads().includes(childThread), false);
});

test("supervisor rollover resumes after an archive failure without spawning a second successor", async (t) => {
  t.after(() => {
    threads.state.archiveError = null;
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup_archive");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  await telemetry.recordUsage(supervisorId, { used: 9000, size: 10000 });
  await telemetry.recordTurnEvent(supervisorId, "turn.ended", {});
  threads.state.output = `before\n${HANDOFF}`;
  const spawnsBefore = threads.state.spawned.length;
  threads.state.archiveError = new Error("archive busy");
  const first = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(first.action, "rollover");
  assert.equal(first.archived, false);
  assert.match(first.archiveWarning, /archive busy/);
  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const nextId = threads.state.spawned.at(-1).id;
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, null);
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextId);

  threads.state.archiveError = null;
  const resumed = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(resumed.action, "rollover");
  assert.equal(resumed.archived, true);
  assert.equal(threads.state.spawned.length, spawnsBefore + 1, "the existing successor is reused");
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextId);
});

test("supervisor rollover keeps effect ledger entries deterministic and skips duplicate spawns", async () => {
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup_idem");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  await telemetry.recordUsage(supervisorId, { used: 9000, size: 10000 });
  await telemetry.recordTurnEvent(supervisorId, "turn.ended", {});
  threads.state.output = `before\n${HANDOFF}`;
  const spawnsBefore = threads.state.spawned.length;
  const first = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(first.action, "rollover");
  const nextId = threads.state.spawned.at(-1).id;
  const spawnKey = effects.effectId(`supervisor:${projectId}`, supervisorId, "spawn");
  const stored = await effects.readEffect(spawnKey);
  assert.equal(stored.status, "done");
  assert.equal(stored.result.threadId, nextId);
  assert.equal(await rollover.evaluateSupervisorRollover(projectId, supervisorId), null);
  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const modeRow = await mode.getMode(projectId);
  assert.equal(modeRow.supervisorThreadId, nextId);
  assert.equal(modeRow.modeEpoch, 2);
});

test("concurrent turn.ended and waiting events spawn only one supervisor successor", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup_concurrent");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  threads.state.output = `before\n${HANDOFF}`;
  await handleEvent({ type: "turn.started", threadId: supervisorId });
  await handleEvent({ type: "usage", threadId: supervisorId, data: { used: 9000, size: 10000 } });
  const spawnsBefore = threads.state.spawned.length;

  await Promise.all([
    handleEvent({ type: "turn.ended", threadId: supervisorId, data: { outcome: "completed", lastAssistantMessage: { text: HANDOFF, seq: 4 } } }),
    handleEvent({ type: "waiting", threadId: supervisorId }),
  ]);

  assert.equal(threads.state.spawned.length, spawnsBefore + 1, "only one successor is spawned");
  const nextId = threads.state.spawned.at(-1).id;
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextId);
  assert.equal(threads.state.threads.get(supervisorId).archivedAt, 1);
  assert.equal(threads.state.sent.filter(item => item.id === nextId).length, 1, "the successor is settled once");
});

test("supervisor rollover reparents children and switches supervisor before sending the startup prompt", async (t) => {
  t.after(() => {
    threads.state.sendHook = null;
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup_order");
  const childId = uid("thr_child_order");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(childId, { projectId, status: "idle", parentThreadId: supervisorId });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  await telemetry.recordUsage(supervisorId, { used: 9000, size: 10000 });
  await telemetry.recordTurnEvent(supervisorId, "turn.ended", { lastAssistantMessage: { text: HANDOFF, seq: 3 } });
  const snapshots = [];
  threads.state.sendHook = async (id) => {
    const current = await mode.getMode(projectId);
    snapshots.push({
      id,
      supervisorThreadId: current.supervisorThreadId,
      childParentId: threads.state.threads.get(childId).parentThreadId,
    });
  };
  const spawnsBefore = threads.state.spawned.length;
  const result = await rollover.evaluateSupervisorRollover(projectId, supervisorId);
  assert.equal(result.action, "rollover");
  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const nextId = threads.state.spawned.at(-1).id;
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].id, nextId);
  assert.equal(snapshots[0].supervisorThreadId, nextId, "project_mode points at the successor before it runs");
  assert.equal(snapshots[0].childParentId, nextId, "children are reparented before the successor runs");
});

test("supervisor rollover happens before queued wakes are flushed into the old supervisor", async (t) => {
  t.after(() => {
    autoMode.resetAutoMode();
    supervisorWake.resetSupervisorWake();
  });
  const projectId = await setupProject();
  const supervisorId = uid("thr_sup_wake_order");
  const workerId = uid("thr_worker_wake_order");
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(workerId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Wake ordering", kind: "task" });
  await store.attach(ticket.id, workerId);
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: supervisorId });
  threads.state.output = `before\n${HANDOFF}`;

  await handleEvent({ type: "turn.started", threadId: supervisorId });
  await handleEvent({ type: "waiting", threadId: workerId });
  assert.equal(supervisorWake.pendingWakes(projectId).includes(`thread:${workerId}`), true, "the wake is queued while the supervisor is busy");
  await handleEvent({ type: "usage", threadId: supervisorId, data: { used: 9000, size: 10000 } });
  const spawnsBefore = threads.state.spawned.length;
  threads.state.sent.length = 0;

  await handleEvent({ type: "turn.ended", threadId: supervisorId, data: { outcome: "completed", lastAssistantMessage: { text: HANDOFF, seq: 5 } } });

  assert.equal(threads.state.spawned.length, spawnsBefore + 1);
  const nextId = threads.state.spawned.at(-1).id;
  assert.equal((await mode.getMode(projectId)).supervisorThreadId, nextId);
  assert.equal(threads.state.sent.some(item => item.id === supervisorId), false, "no wake is flushed into the doomed supervisor");
  assert.equal(threads.state.sent.some(item => item.id === nextId), true, "the successor receives its startup prompt");
  assert.equal(supervisorWake.pendingWakes(projectId).includes(`thread:${workerId}`), true, "the wake stays queued for the successor");
});

test("supervisor handoff prefers the last assistant message over echoed scrollback", async () => {
  const threadId = uid("thr_handoff_echo");
  threads.addThread(threadId, { projectId: "prj_1", status: "idle" });
  const oldHandoff = "## Handoff\n\n### Goal\nOld echoed goal\n\n### Verified\nOld check\n";
  const newHandoff = "## Handoff\n\n### Goal\nFresh goal\n\n### Verified\nFresh check\n";
  threads.state.output = `earlier turn\n${oldHandoff}`;
  const text = await handoff.collectSupervisorHandoff(threadId, {
    projectId: "prj_1",
    lastAssistantText: newHandoff,
  });
  assert.match(text, /Fresh goal/);
  assert.doesNotMatch(text, /Old echoed goal/);
});

test("recordTurnEvent stores normalized event names when called with wire names", async () => {
  const threadId = uid("thr_telemetry_wire");
  threads.addThread(threadId, { projectId: "prj_1", status: "idle" });
  await telemetry.recordTurnEvent(threadId, "waiting", {});
  assert.equal((await telemetry.getTelemetry(threadId)).lastEvent, "thread.waiting");
  await telemetry.recordTurnEvent(threadId, "turn.ended", {});
  assert.equal((await telemetry.getTelemetry(threadId)).lastEvent, "thread.turn.ended");
});

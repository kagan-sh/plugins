// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const autoMode = await import("./auto-mode.js");
const store = await import("./store.js");
const mode = await import("./mode.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { eventJob } = await import("./test/support/event-job.js");
const { execute } = await import("./cli.js");
await import("./commands.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("shouldApplyAutoMode only allows non-supervisor workers in auto mode", () => {
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "auto", supervisorThreadId: null }, "thr_worker"), true);
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "auto", supervisorThreadId: "thr_sup" }, "thr_worker"), true);
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "auto", supervisorThreadId: "thr_sup" }, "thr_sup"), false);
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "manual", supervisorThreadId: null }, "thr_worker"), false);
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "supervised", supervisorThreadId: null }, "thr_worker"), false);
  assert.equal(autoMode.shouldApplyAutoMode({ mode: "auto" }, ""), false);
});

test("spawnOptions never injects mode=auto, keeps explicit safe modes and strips bypass modes", () => {
  assert.equal(autoMode.spawnOptions({ mode: "auto" }, null), null);
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, {}), {});
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { reasoning: "high" }), { reasoning: "high" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "build", reasoning: "high" }), { mode: "build", reasoning: "high" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "auto" }), { mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "manual" }, { reasoning: "high" }), { reasoning: "high" });
  assert.equal(autoMode.spawnOptions({ mode: "supervised" }, null), null);
  assert.equal(autoMode.spawnOptions({ mode: "manual" }, null), null);
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "approve_all" }), {});
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "approve_all", reasoning: "high" }), { reasoning: "high" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "bypassPermissions" }), {});
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "danger-full-access" }), {});
});

test("createAutoMode applies safe mode=auto once per worker and deduplicates repeated events", async () => {
  const calls = [];
  const logs = [];
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: "thr_sup" }),
    projectOfThread: async () => "prj_unit",
    setOption: async (...args) => { calls.push(args); },
    log: (level, message) => logs.push({ level, message }),
  });
  const first = await instance.applyForThread("thr_worker");
  assert.equal(first.applied, true);
  const second = await instance.applyForThread("thr_worker");
  assert.equal(second.applied, false);
  assert.equal(second.deduplicated, true);
  assert.deepEqual(calls, [["thr_worker", "mode", "auto"]]);
  assert.ok(logs.every(entry => entry.level === "debug"));
  assert.ok(calls.every(([, key, value]) => key === "mode" && value === "auto"));
  assert.equal(calls.some(([, , value]) => value === "approve_all"), false);
});

test("createAutoMode suppresses manual and supervised boards", async () => {
  const calls = [];
  for (const boardMode of ["manual", "supervised"]) {
    const instance = autoMode.createAutoMode({
      getMode: async () => ({ mode: boardMode, supervisorThreadId: null }),
      projectOfThread: async () => "prj_unit",
      setOption: async (...args) => { calls.push(args); },
      log: () => {},
    });
    const result = await instance.applyForThread(`thr_${boardMode}`);
    assert.equal(result.applied, false);
    assert.equal(result.reason, "not-auto-mode");
  }
  assert.equal(calls.length, 0);
});

test("createAutoMode excludes the supervisor thread", async () => {
  const calls = [];
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: "thr_sup" }),
    projectOfThread: async () => "prj_unit",
    setOption: async (...args) => { calls.push(args); },
    log: () => {},
  });
  const result = await instance.applyForThread("thr_sup");
  assert.equal(result.applied, false);
  assert.equal(result.reason, "supervisor");
  assert.equal(calls.length, 0);
});

test("createAutoMode no-ops when threads.setOption is unavailable", async () => {
  const logs = [];
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: null }),
    projectOfThread: async () => "prj_unit",
    setOption: null,
    log: (level, message) => logs.push({ level, message }),
  });
  const result = await instance.applyForThread("thr_worker");
  assert.equal(result.applied, false);
  assert.equal(result.reason, "set-option-unavailable");
  assert.ok(logs.every(entry => entry.level === "debug"));
});

test("createAutoMode catches setOption rejection and logs at debug", async () => {
  const logs = [];
  let calls = 0;
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: null }),
    projectOfThread: async () => "prj_unit",
    setOption: async () => { calls += 1; throw new Error("provider does not support mode=auto"); },
    log: (level, message) => logs.push({ level, message }),
  });
  const result = await instance.applyForThread("thr_worker");
  assert.equal(result.applied, false);
  assert.equal(result.reason, "set-option-failed");
  assert.equal(calls, 1);
  await instance.applyForThread("thr_worker");
  assert.equal(calls, 1, "a failed attempt is not retried on every repeat event");
  assert.ok(logs.every(entry => entry.level === "debug"));
  assert.match(logs.at(-1).message, /mode=auto/);
});

test("ticket start in an auto-mode project omits options when the profile has no mode", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Auto start", kind: "task" });
  await mode.setMode(projectId, { mode: "auto" });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", ticket.id, "--json"], projectId, threadId: null });
  const spawn = threads.state.spawned.at(-1);
  assert.equal(Object.hasOwn(spawn.options, "options"), false);
});

test("ticket start suppresses mode=auto in manual or supervised mode and respects an explicit mode", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  for (const boardMode of ["manual", "supervised"]) {
    const projectId = await project();
    const ticket = await store.createTicket({ projectId, title: `Start ${boardMode}`, kind: "task" });
    await mode.setMode(projectId, { mode: boardMode });
    threads.state.spawned.length = 0;
    await execute({ command: "ticket", argv: ["start", ticket.id, "--json"], projectId, threadId: null });
    const spawn = threads.state.spawned.at(-1);
    assert.equal(Object.hasOwn(spawn.options, "options"), false);
  }

  const explicitProject = await project();
  const explicitTicket = await store.createTicket({ projectId: explicitProject, title: "Explicit mode", kind: "task" });
  await mode.setMode(explicitProject, { mode: "auto" });
  await store.setBoardRules(explicitProject, {
    roleProfiles: { implementer: { program: "worker", options: { mode: "build" } } },
  });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", explicitTicket.id, "--json"], projectId: explicitProject, threadId: null });
  assert.deepEqual(threads.state.spawned.at(-1).options.options, { mode: "build" });

  const bypassProject = await project();
  const bypassTicket = await store.createTicket({ projectId: bypassProject, title: "Bypass mode", kind: "task" });
  await mode.setMode(bypassProject, { mode: "auto" });
  await store.setBoardRules(bypassProject, {
    roleProfiles: { implementer: { program: "worker", options: { mode: "approve_all" } } },
  });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", bypassTicket.id, "--json"], projectId: bypassProject, threadId: null });
  assert.deepEqual(threads.state.spawned.at(-1).options.options, {});
  assert.equal(Object.hasOwn(threads.state.spawned.at(-1).options.options, "mode"), false);
});

test("attaching a thread to a ticket in an auto-mode project applies safe mode=auto", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Attach auto", kind: "task" });
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: "thr_sup_attach" });
  const workerId = `thr_attach_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(workerId, { projectId });
  await execute({ command: "ticket", argv: ["attach", ticket.id, workerId, "--json"], projectId, threadId: null });
  assert.deepEqual(threads.state.optionCalls, [{ id: workerId, key: "mode", value: "auto" }]);
  assert.match(host.state.logs.at(-1).message, new RegExp(`Applied safe mode=auto to thread ${workerId}`));
});

test("createAutoMode never falls back to loose thread projectId and leaves loose threads untouched", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  const looseId = `thr_loose_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(looseId, { projectId });
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  const { handleEvent } = await import("./main.js");
  await handleEvent(eventJob("started", looseId));
  assert.deepEqual(threads.state.optionCalls, []);
  const direct = await autoMode.applyForThread(looseId);
  assert.equal(direct.applied, false);
  assert.equal(direct.reason, "no-project");
});

test("createAutoMode skips supervisor metadata and stored supervisor roles before supervisorThreadId is stored", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  await mode.setMode(projectId, { mode: "auto", supervisorThreadId: null, actorThreadId: null });
  const byRole = `thr_meta_role_${Math.random().toString(36).slice(2, 8)}`;
  const byOrch = `thr_meta_orch_${Math.random().toString(36).slice(2, 8)}`;
  const storedRole = `thr_stored_sup_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(byRole, { projectId, metadata: { kanbanRole: "supervisor" } });
  threads.addThread(byOrch, { projectId, metadata: { kanbanOrchestrator: true } });
  threads.addThread(storedRole, { projectId });
  const ticket = await store.createTicket({ projectId, title: "Supervisor race", kind: "task" });
  await store.attach(ticket.id, byRole, null, "writer");
  await store.attach(ticket.id, byOrch, null, "writer");
  await store.attach(ticket.id, storedRole, null, "supervisor");
  const { handleEvent } = await import("./main.js");
  for (const id of [byRole, byOrch, storedRole]) {
    const direct = await autoMode.applyForThread(id, { projectId });
    assert.equal(direct.applied, false);
    assert.equal(direct.reason, "supervisor");
    await handleEvent(eventJob("started", id));
  }
  assert.deepEqual(threads.state.optionCalls, []);
});

test("thread.started applies to a spawned ticket thread racing attach via its ticket metadata", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Race attach", kind: "task" });
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  const threadId = `thr_race_attach_${Math.random().toString(36).slice(2, 8)}`;
  threads.addThread(threadId, { projectId, metadata: { kanbanTicketId: ticket.id } });
  const { handleEvent } = await import("./main.js");
  await handleEvent(eventJob("started", threadId));
  assert.deepEqual(threads.state.optionCalls, [{ id: threadId, key: "mode", value: "auto" }]);
});

test("createAutoMode bounds attempted memory with FIFO eviction", async () => {
  const calls = [];
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: null }),
    projectOfThread: async () => "prj_unit",
    metadataOfThread: async () => null,
    roleOfThread: async () => null,
    setOption: async (...args) => { calls.push(args); },
    log: () => {},
  });
  const count = autoMode.MAX_ATTEMPTED + 10;
  for (let i = 0; i < count; i++) await instance.applyForThread(`thr_bound_${i}`);
  const remembered = instance.attemptedThreads();
  assert.equal(remembered.length, autoMode.MAX_ATTEMPTED);
  assert.equal(remembered.includes("thr_bound_0"), false);
  assert.equal(remembered.includes(`thr_bound_${count - 1}`), true);
  assert.equal(calls.length, count);
});

test("createAutoMode re-checks attempted after awaiting getMode so concurrent calls never double-call setOption", async () => {
  const calls = [];
  let getModeCalls = 0;
  let releaseFirst = () => {};
  const firstGate = new Promise((resolve) => { releaseFirst = () => resolve(); });
  const instance = autoMode.createAutoMode({
    getMode: async () => {
      getModeCalls += 1;
      if (getModeCalls === 1) await firstGate;
      return { mode: "auto", supervisorThreadId: null };
    },
    projectOfThread: async () => "prj_unit",
    metadataOfThread: async () => null,
    roleOfThread: async () => null,
    setOption: async (...args) => { calls.push(args); },
    log: () => {},
  });
  const first = instance.applyForThread("thr_race");
  await new Promise((resolve) => setImmediate(resolve));
  const second = instance.applyForThread("thr_race");
  const secondResult = await second;
  assert.equal(secondResult.applied, true);
  releaseFirst();
  const firstResult = await first;
  assert.equal(firstResult.applied, false);
  assert.equal(firstResult.deduplicated, true);
  assert.deepEqual(calls, [["thr_race", "mode", "auto"]]);
});

test("createAutoMode forgetThread lets a restarted thread be applied again", async () => {
  const calls = [];
  const instance = autoMode.createAutoMode({
    getMode: async () => ({ mode: "auto", supervisorThreadId: null }),
    projectOfThread: async () => "prj_unit",
    metadataOfThread: async () => null,
    roleOfThread: async () => null,
    setOption: async (...args) => { calls.push(args); },
    log: () => {},
  });
  assert.equal((await instance.applyForThread("thr_restart")).applied, true);
  assert.equal(instance.forgetThread("thr_restart"), true);
  assert.equal(instance.forgetThread(""), false);
  assert.equal((await instance.applyForThread("thr_restart")).applied, true);
  assert.equal(calls.length, 2);
});

test("thread.started does not clobber an explicit safe profile mode", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Explicit build start", kind: "task" });
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  await store.setBoardRules(projectId, {
    roleProfiles: { implementer: { program: "worker", options: { mode: "build" } } },
  });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", ticket.id, "--json"], projectId, threadId: null });
  const spawn = threads.state.spawned.at(-1);
  assert.deepEqual(spawn.options.options, { mode: "build" });
  assert.equal(spawn.options.metadata.kanbanExplicitMode, "build");
  const { handleEvent } = await import("./main.js");
  await handleEvent(eventJob("started", spawn.id));
  assert.deepEqual(threads.state.optionCalls, []);
  const direct = await autoMode.applyForThread(spawn.id, { projectId });
  assert.equal(direct.applied, false);
  assert.equal(direct.reason, "explicit-mode");
});

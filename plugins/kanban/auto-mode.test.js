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

test("spawnOptions defaults mode=auto only in auto mode and never keeps a bypass mode", () => {
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, null), { mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, {}), { mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { reasoning: "high" }), { reasoning: "high", mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "build", reasoning: "high" }), { mode: "build", reasoning: "high" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "manual" }, { reasoning: "high" }), { reasoning: "high" });
  assert.equal(autoMode.spawnOptions({ mode: "supervised" }, null), null);
  assert.equal(autoMode.spawnOptions({ mode: "manual" }, null), null);
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "approve_all" }), { mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "bypassPermissions" }), { mode: "auto" });
  assert.deepEqual(autoMode.spawnOptions({ mode: "auto" }, { mode: "danger-full-access" }), { mode: "auto" });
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

test("ticket start in an auto-mode project defaults spawn options to mode=auto", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Auto start", kind: "task" });
  await mode.setMode(projectId, { mode: "auto" });
  threads.state.spawned.length = 0;
  await execute({ command: "ticket", argv: ["start", ticket.id, "--json"], projectId, threadId: null });
  const spawn = threads.state.spawned.at(-1);
  assert.deepEqual(spawn.options.options, { mode: "auto" });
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
  assert.deepEqual(threads.state.spawned.at(-1).options.options, { mode: "auto" });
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

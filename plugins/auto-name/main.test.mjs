import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The plugin talks to kagan through bare module names. A resolver hook points
// them at fakes in a temp dir so the real main.js can be driven end to end.
const STUBS = {
  "loader.mjs": `
const map = {
  "kagan/host": "./kagan-host.mjs",
  "kagan/jobs": "./kagan-jobs.mjs",
  "kagan/threads": "./kagan-threads.mjs",
  "kagan/database": "./kagan-database.mjs",
};
export async function resolve(specifier, context, nextResolve) {
  const target = map[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
`,
  "kagan-host.mjs": `
export const state = { settings: {}, logs: [], toasts: [], toastError: null };
export function log(level, message) { state.logs.push({ level, message }); }
export function settings() { return state.settings; }
export async function toast(message) {
  state.toasts.push(message);
  if (state.toastError) {
    const error = state.toastError;
    state.toastError = null;
    throw error;
  }
}
`,
  "kagan-jobs.mjs": `
export const state = { pending: [], replied: [], failed: [] };
let waiting = null;
export function next() {
  if (state.pending.length) return Promise.resolve(state.pending.shift());
  return new Promise((resolve) => { waiting = resolve; });
}
export function push(job) {
  if (waiting) { const resolve = waiting; waiting = null; resolve(job); }
  else state.pending.push(job);
}
export function reply(id, value) { state.replied.push({ id, value }); }
export function fail(id, message) { state.failed.push({ id, message }); }
`,
  "kagan-threads.mjs": `
export const state = {
  threads: new Map(),
  projectName: "auto-name",
  files: [],
  events: [],
  renamed: [],
  spawned: [],
  workerReply: "{}",
  workerReplies: [],
  eventsError: null,
  renameError: null,
  sidebarError: null,
  getGate: null,
  changeGate: null,
  calls: {},
};
const bump = (name) => { state.calls[name] = (state.calls[name] || 0) + 1; };
export async function get(id) {
  bump("get");
  if (state.getGate) await state.getGate;
  const thread = state.threads.get(id);
  if (!thread) throw new Error("thread not found: " + id);
  return { ...thread };
}
export async function list() { bump("list"); return [...state.threads.values()]; }
export async function spawn(opts) {
  bump("spawn");
  state.spawned.push(opts);
  return { id: "thr_model_worker" };
}
export async function wait() { bump("wait"); return "waiting"; }
export async function stop() { bump("stop"); }
export async function remove() { bump("remove"); }
export async function archive() { bump("archive"); }
export async function rename(id, title) {
  bump("rename");
  if (state.renameError) throw new Error(state.renameError);
  const thread = state.threads.get(id);
  if (!thread) throw new Error("thread not found: " + id);
  thread.title = title;
  state.renamed.push({ id, title });
  return { ...thread };
}
export function sidebar() {
  bump("sidebar");
  if (state.sidebarError) throw new Error(state.sidebarError);
  return { threads: [...state.threads.values()].map((item) => ({ ...item })) };
}
export async function changes() {
  bump("changes");
  if (state.changeGate) await state.changeGate;
  return { files: state.files };
}
export async function events(id, opts) {
  bump("events");
  if (state.eventsError) throw new Error(state.eventsError);
  if (id === "thr_model_worker") {
    return [{ seq: 1, type: "message", data: { role: "assistant", text: state.workerReplies.shift() ?? state.workerReply } }];
  }
  return opts && opts.order === "desc" ? [...state.events].reverse() : [...state.events];
}
export async function environment() { bump("environment"); return { branch: null, path: null }; }
export async function project() { bump("project"); return { name: state.projectName }; }
`,
  "kagan-database.mjs": `
import { DatabaseSync } from "node:sqlite";
export const state = { db: null, applied: 0, queries: 0, runs: 0, queryError: null };
export async function migrate(statements) {
  if (!state.db) state.db = new DatabaseSync(":memory:");
  for (const sql of statements.slice(state.applied)) {
    state.db.exec(sql);
    state.applied += 1;
  }
}
export async function query(sql, params) {
  state.queries += 1;
  if (state.queryError) {
    const message = state.queryError;
    state.queryError = null;
    throw new Error(message);
  }
  return state.db.prepare(sql).all(...params);
}
export async function run(sql, params) {
  state.runs += 1;
  const result = state.db.prepare(sql).run(...params);
  return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
}
`,
};

const said =
  "create a kagan plugin that implements auto thread naming for the sidebar\n" +
  "score candidate word sets from changed paths and recent events";

/** @type {string} */
let sandbox;
/** @type {Record<string, any>} */
let threads;
/** @type {Record<string, any>} */
let db;
/** @type {Record<string, any>} */
let jobs;
/** @type {Record<string, any>} */
let host;
/** Every long wait the plugin asked for, in order. */
const sleeps = [];
/** Long waits the sweep loop is suspended on; firing one advances it. */
const sweepTimers = [];
let stop = () => {};

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-test-"));
  for (const [name, source] of Object.entries(STUBS)) {
    await writeFile(join(sandbox, name), source.trim());
  }
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  const load = (name) => import(pathToFileURL(join(sandbox, name)).href);
  threads = await load("kagan-threads.mjs");
  db = await load("kagan-database.mjs");
  jobs = await load("kagan-jobs.mjs");
  host = await load("kagan-host.mjs");

  // The plugin's interval waits are long; hold them so tests can fire them on demand.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nextTimerId = 1;
  const longTimers = new Map();
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 5000) {
      const id = nextTimerId++;
      const fire = () => {
        longTimers.delete(id);
        fn(...args);
      };
      longTimers.set(id, { fire, ms });
      sleeps.push(ms);
      sweepTimers.push(fire);
      return id;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    const timer = longTimers.get(id);
    if (timer) {
      longTimers.delete(id);
      const index = sweepTimers.indexOf(timer.fire);
      if (index >= 0) sweepTimers.splice(index, 1);
      const sleepIndex = sleeps.lastIndexOf(timer.ms);
      if (sleepIndex >= 0) sleeps.splice(sleepIndex, 1);
      return;
    }
    realClearTimeout(id);
  };
  await import("./main.js");
  stop = () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };
});

after(async () => {
  stop();
  await rm(sandbox, { recursive: true, force: true });
});

/** Wait for an in-flight batch, then clear every piece of state a test shares. */
async function reset() {
  await new Promise((resolve) => setTimeout(resolve, 30));
  threads.state.threads.clear();
  threads.state.files = [];
  threads.state.events = [];
  threads.state.renamed.length = 0;
  threads.state.spawned.length = 0;
  threads.state.workerReply = "{}";
  threads.state.workerReplies = [];
  threads.state.eventsError = null;
  threads.state.renameError = null;
  threads.state.sidebarError = null;
  threads.state.projectName = "auto-name";
  threads.state.getGate = null;
  threads.state.changeGate = null;
  threads.state.calls = {};
  if (db.state.db) db.state.db.exec("DELETE FROM names; DELETE FROM meta;");
  db.state.queries = 0;
  db.state.runs = 0;
  db.state.queryError = null;
  jobs.state.replied.length = 0;
  jobs.state.failed.length = 0;
  host.state.toasts.length = 0;
  host.state.toastError = null;
  sleeps.length = 0;
  host.state.settings = {
    enabled: true,
    mode: "deterministic",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
}

/** The stored naming state for a thread. */
async function named(threadId) {
  return (await db.query("SELECT * FROM names WHERE thread_id = ?", [threadId]))[0];
}

function thread(id, title) {
  return {
    id,
    title,
    projectId: "proj_1",
    environmentId: null,
    visibility: "visible",
    archivedAt: null,
    status: "idle",
  };
}

/** Wait for the plugin to reach a state, rather than for a fixed time. */
async function waitFor(check, what) {
  const deadline = Date.now() + 2000;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const tick = () => waitFor(() => true, "a turn");

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

/** Fire the sweep loop's pending interval wait and return the next wait it requests. */
async function fireSweepTimer() {
  await waitFor(() => sweepTimers.length > 0, "the sweep loop's interval wait");
  const fire = sweepTimers.shift();
  fire();
  await waitFor(() => sweepTimers.length > 0, "the sweep loop's next interval wait");
  return sleeps[sleeps.length - 1];
}

async function event(threadId, id = `job_${Math.random()}`) {
  jobs.push({ id, kind: "event", threadId, type: "thread.idle", projectId: "proj_1" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === id), `job ${id}`);
  // The reply is written before the queued sweep runs.
  await waitFor(() => !jobs.state.pending.length, "the queue to settle");
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function command(threadId, id = `job_${Math.random()}`) {
  jobs.push({ id, kind: "command", command: "name-now", threadId, projectId: "proj_1" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === id), `job ${id}`);
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("names a placeholder thread from its first prompt", async () => {
  await reset();
  threads.state.threads.set("thr_1", thread("thr_1", "agent"));
  threads.state.files = [{ path: "auto-name/main.js" }];
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_1");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_1", title: "auto thread naming" }]);
  assert.equal((await named("thr_1")).settled, 1);
  assert.equal((await named("thr_1")).reason, "better");
});

test("names on work and never on a poll", async () => {
  await reset();
  threads.state.threads.set("thr_poll", thread("thr_poll", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_poll");
  assert.deepEqual(threads.state.renamed, [{ id: "thr_poll", title: "auto thread naming" }]);

  // Idle: the only wait the plugin asks for is the check interval.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(sleeps.filter((ms) => ms < 5000), [], "a timer woke the plugin");
});

test("never names the same thread twice", async () => {
  await reset();
  threads.state.threads.set("thr_2", thread("thr_2", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_2");
  assert.equal(threads.state.renamed.length, 1);

  threads.state.events = [
    { type: "message", data: { role: "user", text: `${said}\nand then some more canvas work` } },
  ];
  await event("thr_2");
  assert.equal(threads.state.renamed.length, 1, "a settled thread is left alone");
});

test("keeps a title the window already holds", async () => {
  await reset();
  threads.state.threads.set("thr_3", thread("thr_3", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.renameError = "the title is kept; rename it in the window";

  await event("thr_3");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_3")).settled, 1);
  assert.equal((await named("thr_3")).reason, "kept");
  assert.equal((await named("thr_3")).auto_title, "agent");
});

test("waits for evidence before naming", async () => {
  await reset();
  threads.state.threads.set("thr_4", thread("thr_4", "claude"));
  threads.state.events = [{ type: "message", data: { role: "user", text: "continue" } }];

  await event("thr_4");
  assert.equal(threads.state.renamed.length, 0, "one word is not evidence");
  assert.equal(await named("thr_4"), undefined, "the thread stays open for a later sweep");

  threads.state.events = [
    { type: "message", data: { role: "user", text: "continue" } },
    { type: "message", data: { role: "user", text: said } },
  ];
  await event("thr_4");
  assert.equal(threads.state.renamed.length, 1);
});

test("names a short prompt when the person asks", async () => {
  await reset();
  threads.state.threads.set("thr_cmd", thread("thr_cmd", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "canvas panel crash resizing" } },
  ];

  await command("thr_cmd");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_cmd", title: "canvas panel crash resizing" },
  ]);
  assert.equal((await named("thr_cmd")).settled, 1);
});

test("names on the command with automatic renaming off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_cmd_off", thread("thr_cmd_off", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "canvas panel crash resizing" } },
  ];

  await command("thr_cmd_off");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_cmd_off", title: "canvas panel crash resizing" },
  ]);
});

test("leaves a titled thread alone on the command", async () => {
  await reset();
  threads.state.threads.set("thr_cmd_named", thread("thr_cmd_named", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await command("thr_cmd_named");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_cmd_named")).reason, "kept");
});

test("leaves a thread with a real name alone", async () => {
  await reset();
  threads.state.threads.set("thr_5", thread("thr_5", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_5");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_5")).settled, 1);
});

test("keeps renaming off when the setting is off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_6", thread("thr_6", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_6");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal(await named("thr_6"), undefined);
});

test("skips a hidden or archived thread", async () => {
  await reset();
  const hidden = thread("thr_7", "agent");
  hidden.visibility = "hidden";
  threads.state.threads.set("thr_7", hidden);
  const archived = thread("thr_8", "agent");
  archived.archivedAt = 1;
  threads.state.threads.set("thr_8", archived);
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_7");
  await event("thr_8");

  assert.equal(threads.state.renamed.length, 0);
});

test("a check names every listed placeholder", async () => {
  await reset();
  threads.state.threads.set("thr_9", thread("thr_9", "agent"));
  threads.state.threads.set("thr_9b", thread("thr_9b", "claude"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_9");

  assert.equal(threads.state.renamed.length, 2);
});

test("falls back to list() when the sidebar is not ready", async () => {
  await reset();
  threads.state.sidebarError = "not in this window";
  threads.state.threads.set("thr_10", thread("thr_10", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_missing");

  assert.equal(threads.state.renamed.length, 1);
});

test("does not spend a full sweep inside the wait interval", async () => {
  await reset();
  threads.state.threads.set("thr_12", thread("thr_12", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  // The first event names its thread and, with no sweep on record, sweeps.
  await event("thr_12");
  await waitFor(() => threads.state.renamed.length === 1, "the first name");

  // A thread that appears inside the interval waits for the next check.
  threads.state.threads.set("thr_13", thread("thr_13", "agent"));
  await event("thr_12");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(threads.state.renamed.length, 1, "no sweep inside the interval");

  await db.run("UPDATE meta SET value = ? WHERE key = ?", ["1", "last_sweep_at"]);
  await event("thr_12");
  await waitFor(() => threads.state.renamed.length === 2, "the next check");
});

test("reports a job that throws instead of dying", async () => {
  await reset();
  jobs.push({ id: "job_bad", kind: "cli", command: "nope" });
  await waitFor(() => jobs.state.failed.length === 1, "the failure reply");
  assert.match(jobs.state.failed[0].message, /Unknown cli job/);
});

test("keeps going when a thread cannot be read", async () => {
  await reset();
  threads.state.threads.set("thr_ok", thread("thr_ok", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  // A job for a thread that is gone must not stop the sweep.
  await event("thr_missing");
  assert.deepEqual(jobs.state.failed, []);
  assert.equal(threads.state.renamed.length, 1);
});

test("replies to a disabled event job without doing anything", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_11", thread("thr_11", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_11", "job_quiet");

  assert.deepEqual(jobs.state.replied, [{ id: "job_quiet", value: null }]);
  assert.equal(threads.state.renamed.length, 0);
});

test("treats non-boolean enabled setting as off rather than failing open", async () => {
  await reset();
  host.state.settings = { enabled: "false", intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_str_false", thread("thr_str_false", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_str_false");

  assert.equal(threads.state.renamed.length, 0);
});

test("fails name-now job when threadId is missing or rename fails", async () => {
  await reset();
  jobs.push({ id: "job_missing_id", kind: "command", command: "name-now", threadId: "" });
  await waitFor(() => jobs.state.failed.some((f) => f.id === "job_missing_id"), "missing id failure");

  threads.state.threads.set("thr_fail_cmd", thread("thr_fail_cmd", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.renameError = "database busy";
  jobs.push({ id: "job_fail_rename", kind: "command", command: "name-now", threadId: "thr_fail_cmd" });
  await waitFor(() => jobs.state.failed.some((f) => f.id === "job_fail_rename"), "rename failure");
});

test("serializes concurrent event and name-now without double-renaming", async () => {
  await reset();
  threads.state.threads.set("thr_race", thread("thr_race", "Antigravity CLI"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "job_ev_race", kind: "event", threadId: "thr_race", type: "thread.idle" });
  jobs.push({ id: "job_cmd_race", kind: "command", command: "name-now", threadId: "thr_race" });
  await waitFor(() => (threads.state.calls.changes ?? 0) >= 1, "the first gather to wait");
  await new Promise((resolve) => setTimeout(resolve, 20));
  gate.resolve();
  await waitFor(
    () =>
      jobs.state.replied.some((r) => r.id === "job_ev_race") &&
      jobs.state.replied.some((r) => r.id === "job_cmd_race"),
    "both jobs to reply",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(threads.state.renamed.length, 1);
  assert.equal((await named("thr_race")).reason, "better");
  assert.equal((await named("thr_race")).settled, 1);
});

test("model mode batches unnamed threads on name-all-now and skips per-event runs", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_m1", thread("thr_m1", "Antigravity CLI"));
  threads.state.threads.set("thr_m2", thread("thr_m2", "OpenCode"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({
    thr_m1: "auto name plugin review",
    thr_m2: "sidebar thread naming",
  });

  // Thread events do not invoke the model per turn.
  await event("thr_m1");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal(threads.state.renamed.length, 0);

  // Manual batch command renames all eligible placeholders in one worker call.
  jobs.push({ id: "job_all_model", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 2, "model batch rename");
  assert.equal(threads.state.spawned.length, 1);
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_m1", title: "auto name plugin review" },
    { id: "thr_m2", title: "sidebar thread naming" },
  ]);
  assert.equal((await named("thr_m1")).reason, "model");
});

test("name-all-now and run-now in model mode share one worker", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_dupe", thread("thr_model_dupe", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({ t1: "auto name worker" });
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "job_dupe_all", kind: "command", command: "name-all-now" });
  jobs.push({ id: "job_dupe_run", kind: "command", command: "run-now" });
  await waitFor(() => (threads.state.calls.changes ?? 0) >= 1, "the first model gather");
  await new Promise((resolve) => setTimeout(resolve, 20));
  gate.resolve();
  await waitFor(() => threads.state.renamed.length === 1, "the model name");
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_dupe_run"), "run-now reply");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(threads.state.spawned.length, 1, "the pair paid for one worker");
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_model_dupe", title: "auto name worker" },
  ]);
});

test("model name-now tells the person when a thread keeps its title", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_kept", thread("thr_model_kept", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  jobs.push({
    id: "job_model_kept",
    kind: "command",
    command: "name-now",
    threadId: "thr_model_kept",
  });
  await waitFor(() => host.state.toasts.length === 1, "the kept toast");

  assert.deepEqual(host.state.toasts, ["This thread keeps its title."]);
  assert.equal(threads.state.spawned.length, 0);
  assert.equal((await named("thr_model_kept")).reason, "kept");
});

test("run-now names the placeholders and reports a toast", async () => {
  await reset();
  threads.state.threads.set("thr_run", thread("thr_run", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  jobs.push({ id: "job_run_now", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_now"), "run-now reply");
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_run", title: "auto thread naming" }]);
  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("run-now replies before the sweep ends and toasts on completion", async () => {
  await reset();
  threads.state.threads.set("thr_run_slow", thread("thr_run_slow", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "job_run_slow", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_slow"), "run-now reply");
  assert.deepEqual(jobs.state.replied, [{ id: "job_run_slow", value: null }]);
  assert.equal(threads.state.renamed.length, 0, "the sweep is still waiting");
  assert.deepEqual(host.state.toasts, [], "no toast before the sweep ends");

  gate.resolve();
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_run_slow", title: "auto thread naming" },
  ]);
  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("a second run-now during a sweep does not start another", async () => {
  await reset();
  threads.state.threads.set("thr_run_once", thread("thr_run_once", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "job_run_one", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_one"), "first reply");
  jobs.push({ id: "job_run_two", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_two"), "second reply");

  gate.resolve();
  await waitFor(() => host.state.toasts.length > 0, "run-now toast");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(threads.state.renamed.length, 1);
  assert.deepEqual(host.state.toasts, ["Auto Name is already running.", "Checked 1 thread, named 1."]);
});

test("a toast failure is not retried as a sweep failure", async () => {
  await reset();
  threads.state.threads.set("thr_run_toast", thread("thr_run_toast", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  host.state.toastError = new Error("no kagan window is open");

  jobs.push({ id: "job_run_toast", kind: "command", command: "run-now" });
  await waitFor(() => host.state.toasts.length > 0, "the failed toast");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
  assert.match(
    host.state.logs.map((entry) => entry.message).join("\n"),
    /toast: .*no kagan window is open/,
  );
});

test("run-now in model mode names the batch and reports the count", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_rm", thread("thr_rm", "Antigravity CLI"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({ thr_rm: "auto name settings action" });

  jobs.push({ id: "job_run_model", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_model"), "run-now reply");
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_rm", title: "auto name settings action" },
  ]);
  assert.deepEqual(host.state.toasts, ["Named 1 of 1 placeholder thread."]);
});

test("the sweep loop checks on the interval and queues a due sweep", async () => {
  await reset();
  threads.state.threads.set("thr_tick", thread("thr_tick", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  const nextWait = await fireSweepTimer();
  await waitFor(() => threads.state.renamed.length === 1, "the scheduled sweep");

  assert.equal(nextWait, 15_000);
  assert.deepEqual(threads.state.renamed, [{ id: "thr_tick", title: "auto thread naming" }]);
});

test("the sweep loop waits at least a minute in model mode", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };

  const nextWait = await fireSweepTimer();
  assert.equal(nextWait, 60_000);
});

test("the sweep loop waits while automatic renaming is off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "30", maxWords: "4" };
  threads.state.threads.set("thr_off_loop", thread("thr_off_loop", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  const nextWait = await fireSweepTimer();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(nextWait, 30_000);
  assert.equal(threads.state.renamed.length, 0);
});

test("a burst of events on one placeholder gathers once", async () => {
  await reset();
  await db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sweep_at', ?)", [
    String(Date.now()),
  ]);
  threads.state.threads.set("thr_block", thread("thr_block", "agent"));
  threads.state.threads.set("thr_burst", thread("thr_burst", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "block_event", kind: "event", threadId: "thr_block", type: "thread.idle" });
  await waitFor(
    () => (threads.state.calls.changes ?? 0) >= 1 && (threads.state.calls.events ?? 0) >= 1,
    "the blocking gather",
  );
  threads.state.events = [{ type: "message", data: { role: "user", text: "continue" } }];
  jobs.push({ id: "burst_1", kind: "event", threadId: "thr_burst", type: "thread.turn.ended" });
  jobs.push({ id: "burst_2", kind: "event", threadId: "thr_burst", type: "thread.waiting" });
  jobs.push({ id: "burst_3", kind: "event", threadId: "thr_burst", type: "thread.idle" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "burst_3"), "burst replies");
  threads.state.calls = {};
  gate.resolve();
  await waitFor(() => (threads.state.calls.events ?? 0) >= 1, "the burst gather");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(threads.state.calls.events, 1);
  assert.equal(threads.state.calls.changes, 2);
  assert.equal(threads.state.renamed.some((r) => r.id === "thr_burst"), false);
});

test("a titled thread is settled without gathering evidence", async () => {
  await reset();
  threads.state.threads.set("thr_titled", thread("thr_titled", "polish auto-name"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_titled");
  const queries = db.state.queries;

  assert.equal((await named("thr_titled")).reason, "kept");
  assert.equal((await named("thr_titled")).settled, 1);
  assert.equal(threads.state.calls.changes ?? 0, 0);
  assert.equal(threads.state.calls.events ?? 0, 0);
  assert.equal(threads.state.calls.get ?? 0, 0);
  assert.ok(queries <= 2, `expected few queries, saw ${queries}`);
});

test("an already named thread costs one state read and no sidebar", async () => {
  await reset();
  threads.state.threads.set("thr_named_once", thread("thr_named_once", "polish auto-name"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_named_once");
  await waitFor(async () => (await named("thr_named_once"))?.settled === 1, "kept state");
  threads.state.calls = {};
  db.state.queries = 0;
  db.state.runs = 0;

  await event("thr_named_once");

  assert.equal(threads.state.calls.sidebar ?? 0, 0);
  assert.equal(threads.state.calls.get ?? 0, 0);
  assert.equal(threads.state.calls.changes ?? 0, 0);
  assert.equal(threads.state.calls.events ?? 0, 0);
  assert.equal(db.state.runs, 0);
  assert.ok(db.state.queries <= 2, `expected one state read and a sweep check, saw ${db.state.queries}`);
});

test("every word of a name is a whole word of a long real message", async () => {
  await reset();
  const doc = await readFile(new URL("./docs/design.md", import.meta.url), "utf8");
  const start = doc.indexOf("`threads.rename` stores");
  const end = doc.indexOf("The rows survive an upgrade");
  const message = doc.slice(start, end).trim();
  assert.ok(message.length > 1000, `expected a long message, got ${message.length}`);
  threads.state.projectName = "Personal";
  threads.state.threads.set("thr_real_long", thread("thr_real_long", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: message } }];

  await event("thr_real_long");
  await waitFor(() => threads.state.renamed.length === 1, "the long message name");

  for (const word of threads.state.renamed[0].title.split(/\s+/).filter(Boolean)) {
    assert.ok(
      new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`, "i").test(message),
      `“${word}” is not a whole word of the message`,
    );
  }
});

test("keeps the task at the end of a long message", async () => {
  await reset();
  const filler = "the and of to in a is for with on that this it by from at as ".repeat(25);
  threads.state.threads.set("thr_long_intro", thread("thr_long_intro", "agent"));
  threads.state.events = [
    {
      type: "message",
      data: {
        role: "user",
        text: `We are in a large monorepo. ${filler}\nPlease add an audit log viewer for workspace activity.`,
      },
    },
  ];

  await event("thr_long_intro");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_long_intro", title: "audit log viewer" },
  ]);
});

test("keeps the question at the end of a pasted log", async () => {
  await reset();
  const filler = "the of and to in a is for with on that this it ".repeat(30);
  threads.state.threads.set("thr_long_log", thread("thr_long_log", "agent"));
  threads.state.events = [
    {
      type: "message",
      data: {
        role: "user",
        text: `2026-01-01 10:00:00 INFO heartbeat queue depth 42\n${filler}\nWhy does the payment webhook retry forever?`,
      },
    },
  ];

  await event("thr_long_log");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_long_log", title: "payment webhook retry forever" },
  ]);
});

test("names the first turn from its own words when the project name is also evidence", async () => {
  await reset();
  threads.state.projectName = "shop web";
  threads.state.threads.set("thr_project", thread("thr_project", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "add dark mode to the settings page" } },
  ];

  await event("thr_project");
  await waitFor(() => threads.state.renamed.length === 1, "the first name");
  assert.equal((await named("thr_project")).settled, 1);

  threads.state.files = [{ path: "settings/page.js" }];
  await event("thr_project");
  assert.equal(threads.state.renamed.length, 1, "the settled thread is not renamed again");
});

test("names a one-turn thread whose only phrase is the project name", async () => {
  await reset();
  threads.state.projectName = "shop web";
  threads.state.threads.set("thr_project_only", thread("thr_project_only", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "shop web shop web shop web" } },
  ];

  await event("thr_project_only");
  await waitFor(() => threads.state.renamed.length === 1, "the project name");
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_project_only", title: "shop web" },
  ]);
  assert.equal((await named("thr_project_only")).settled, 1);
});

test("a hidden thread is skipped before any host read", async () => {
  await reset();
  const hidden = thread("thr_hidden", "agent");
  hidden.visibility = "hidden";
  threads.state.threads.set("thr_hidden", hidden);
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_hidden");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal(threads.state.calls.changes ?? 0, 0);
  assert.equal(threads.state.calls.events ?? 0, 0);
  assert.equal(threads.state.calls.get ?? 0, 0);
  assert.ok(db.state.queries <= 2, `expected state and sweep check, saw ${db.state.queries}`);
});

test("a disabled event does not open the database", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_off", thread("thr_off", "agent"));

  await event("thr_off");

  assert.equal(db.state.queries, 0);
  assert.equal(db.state.runs, 0);
});

test("a sweep shares one state query and one project read across threads", async () => {
  await reset();
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  for (let i = 0; i < 5; i++) {
    threads.state.threads.set(`thr_sw_${i}`, thread(`thr_sw_${i}`, "agent"));
  }

  const fire = sweepTimers.shift();
  fire();
  await waitFor(() => threads.state.renamed.length === 5, "all five named");

  assert.equal(threads.state.calls.get ?? 0, 0);
  assert.equal(threads.state.calls.project, 1);
  assert.ok(db.state.queries <= 4, `expected one state query, saw ${db.state.queries} queries`);
});

test("name-now tells the person when a thread keeps its title", async () => {
  await reset();
  threads.state.threads.set("thr_keep", thread("thr_keep", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await command("thr_keep");
  await waitFor(() => host.state.toasts.length === 1, "the keep toast");

  assert.deepEqual(host.state.toasts, ["This thread keeps its title."]);
  assert.equal(threads.state.renamed.length, 0);
});

test("name-now tells the person when there is not enough evidence", async () => {
  await reset();
  threads.state.threads.set("thr_bare", thread("thr_bare", "agent"));

  await command("thr_bare");
  await waitFor(() => host.state.toasts.length === 1, "the evidence toast");

  assert.deepEqual(host.state.toasts, ["Not enough evidence to name this thread yet."]);
  assert.equal(threads.state.renamed.length, 0);
});

test("model naming archives its hidden worker and toasts a manual name-now", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_now", thread("thr_model_now", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({ t1: "auto name title" });

  jobs.push({ id: "job_model_now", kind: "command", command: "name-now", threadId: "thr_model_now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_model_now"), "name-now reply");
  await waitFor(() => threads.state.renamed.length === 1, "the model name");
  await waitFor(() => host.state.toasts.length === 1, "the model toast");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_model_now", title: "auto name title" }]);
  assert.deepEqual(host.state.toasts, ["Named this thread."]);
  assert.equal(threads.state.calls.archive ?? 0, 1);
  assert.equal(threads.state.calls.remove ?? 0, 0);
});

test("a failed model sweep toasts once and backs off", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_bad", thread("thr_model_bad", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  await fireSweepTimer();
  await waitFor(() => threads.state.spawned.length === 1, "the first worker");
  await waitFor(() => host.state.toasts.length === 1, "the failure toast");
  assert.match(
    host.state.toasts[0],
    /Could not name threads with the model: no titles came back\. Check the provider and model in Settings; kagan tries again later\./,
  );
  assert.equal(threads.state.calls.archive ?? 0, 1);

  await fireSweepTimer();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(threads.state.spawned.length, 1, "the next check waits for the backoff");

  threads.state.workerReply = JSON.stringify({ t1: "auto name recovery" });
  jobs.push({ id: "job_fail_recover", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the recovery pass");
  await waitFor(() => host.state.toasts.length === 2, "the recovery toast");
});

test("a model failure stays silent until a pass succeeds again", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_once", thread("thr_model_once", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  await fireSweepTimer();
  await waitFor(() => host.state.toasts.length === 1, "the first failure toast");

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 10 * 60 * 1000;
    await fireSweepTimer();
    await waitFor(() => threads.state.spawned.length === 2, "a second scheduled failure");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.state.toasts.length, 1, "later scheduled failures are only logged");

    Date.now = () => realNow() + 20 * 60 * 1000;
    threads.state.workerReply = JSON.stringify({ t1: "auto name recovery" });
    await fireSweepTimer();
    await waitFor(() => threads.state.renamed.length === 1, "the scheduled pass that worked");
    await waitFor(async () => (await named("thr_model_once"))?.settled === 1, "the settled row");

    threads.state.threads.set("thr_model_after", thread("thr_model_after", "agent"));
    threads.state.workerReply = "not json";
    Date.now = () => realNow() + 90 * 60 * 1000;
    await fireSweepTimer();
    await waitFor(() => threads.state.spawned.length === 4, "the next scheduled failure");
    await waitFor(() => host.state.toasts.length === 2, "a new failure toast after success");
    assert.match(host.state.toasts[1], /Could not name threads with the model/);
  } finally {
    Date.now = realNow;
  }

  threads.state.threads.set("thr_model_cleanup", thread("thr_model_cleanup", "agent"));
  threads.state.workerReply = JSON.stringify({ t1: "cleanup pass" });
  jobs.push({ id: "job_model_clean", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length >= 2, "the cleanup pass");
  await waitFor(() => host.state.toasts.length === 3, "the cleanup toast");
});

test("run-now reports a model failure instead of a zero count", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_model_run_bad", thread("thr_model_run_bad", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  jobs.push({ id: "job_run_bad", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_bad"), "run-now reply");
  await waitFor(() => host.state.toasts.length === 1, "the failure toast");

  assert.equal(
    host.state.toasts[0],
    "Could not name threads with the model: no titles came back. Check the provider and model in Settings.",
  );

  threads.state.workerReply = JSON.stringify({ t1: "cleanup run" });
  jobs.push({ id: "job_run_cleanup", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the cleanup pass");
  await waitFor(() => host.state.toasts.length === 2, "the cleanup toast");
});

test("keeps a useful file after many icons", async () => {
  await reset();
  threads.state.projectName = "Personal";
  threads.state.threads.set("thr_icons", thread("thr_icons", "agent"));
  threads.state.files = [
    ...Array.from({ length: 22 }, (_, i) => ({ path: `src/icons/icon-${i}.svg` })),
    { path: "src/tax/rounding.ts" },
  ];
  threads.state.events = [
    { type: "message", data: { role: "user", text: "clean up how we round tax and discounts together" } },
  ];

  await event("thr_icons");
  await waitFor(() => threads.state.renamed.length === 1, "the tax name");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_icons", title: "round tax" }]);
});

test("keeps a useful file after many ignored files", async () => {
  await reset();
  threads.state.projectName = "Personal";
  threads.state.threads.set("thr_ignored", thread("thr_ignored", "agent"));
  threads.state.files = [
    ...Array.from({ length: 24 }, (_, i) =>
      i % 2 ? { path: `node_modules/pkg-${i}/index.js` } : { path: "package-lock.json" },
    ),
    { path: "src/exchange/rate-cache.go" },
  ];
  threads.state.events = [{ type: "message", data: { role: "user", text: "hi" } }];

  await event("thr_ignored");
  await waitFor(() => threads.state.renamed.length === 1, "the cache name");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_ignored", title: "rate cache" }]);
});

test("name-now names an archived or hidden thread", async () => {
  await reset();
  const hidden = thread("thr_hidden_cmd", "agent");
  hidden.visibility = "hidden";
  const archived = thread("thr_archived_cmd", "agent");
  archived.archivedAt = 1;
  threads.state.threads.set("thr_hidden_cmd", hidden);
  threads.state.threads.set("thr_archived_cmd", archived);
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await command("thr_hidden_cmd");
  await waitFor(() => threads.state.renamed.length === 1, "the hidden rename");
  await command("thr_archived_cmd");
  await waitFor(() => threads.state.renamed.length === 2, "the archived rename");

  assert.deepEqual(
    threads.state.renamed.map((entry) => entry.id),
    ["thr_hidden_cmd", "thr_archived_cmd"],
  );
  await waitFor(() => host.state.toasts.length === 2, "both name-now toasts");
  assert.deepEqual(host.state.toasts, ["Named this thread.", "Named this thread."]);
});

test("does not rename when automatic renaming is switched off mid-check", async () => {
  await reset();
  threads.state.threads.set("thr_toggle", thread("thr_toggle", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.changeGate = gate.promise;

  jobs.push({ id: "job_toggle", kind: "event", threadId: "thr_toggle", type: "thread.idle" });
  await waitFor(() => (threads.state.calls.changes ?? 0) >= 1, "the gather to start");
  host.state.settings.enabled = false;
  gate.resolve();
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_toggle"), "the event reply");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(threads.state.renamed.length, 0);
  assert.equal(await named("thr_toggle"), undefined);
});

test("a pass that calls no model keeps the model retry wait", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_wait_bad", thread("thr_wait_bad", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  await fireSweepTimer();
  await waitFor(() => threads.state.spawned.length === 1, "the first worker");
  await waitFor(() => host.state.toasts.length === 1, "the first failure toast");

  threads.state.threads.set("thr_wait_named", thread("thr_wait_named", "canvas panel crash"));
  jobs.push({
    id: "job_wait_named",
    kind: "command",
    command: "name-now",
    threadId: "thr_wait_named",
  });
  await waitFor(() => host.state.toasts.length === 2, "the kept toast");
  assert.equal(host.state.toasts[1], "This thread keeps its title.");
  assert.equal(threads.state.spawned.length, 1);

  await fireSweepTimer();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(threads.state.spawned.length, 1, "the retry wait stays");
  assert.equal(host.state.toasts.length, 2, "no second failure toast");

  threads.state.workerReply = JSON.stringify({ t1: "cleanup wait" });
  jobs.push({ id: "job_wait_cleanup", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the cleanup pass");
  await waitFor(() => host.state.toasts.length === 3, "the cleanup toast");
});

test("a model pass with no unnamed threads keeps the retry wait", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_none_bad", thread("thr_none_bad", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  await fireSweepTimer();
  await waitFor(() => threads.state.spawned.length === 1, "the first worker");
  await waitFor(() => host.state.toasts.length === 1, "the first failure toast");

  threads.state.threads.get("thr_none_bad").title = "canvas panel crash";
  jobs.push({ id: "job_none_all", kind: "command", command: "name-all-now" });
  await waitFor(() => host.state.toasts.length === 2, "the no-threads toast");
  assert.equal(host.state.toasts[1], "No unnamed placeholder threads found.");

  threads.state.threads.set("thr_none_new", thread("thr_none_new", "agent"));
  await db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_model_sweep_at', ?)", ["0"]);
  await fireSweepTimer();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(threads.state.spawned.length, 1, "the retry wait stays");

  threads.state.workerReply = JSON.stringify({ t1: "cleanup none" });
  jobs.push({ id: "job_none_cleanup", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the cleanup pass");
  await waitFor(() => host.state.toasts.length === 3, "the cleanup toast");
});

test("name-all-now reports failure every time and success in model mode", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "default",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_all_bad", thread("thr_all_bad", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = "not json";

  jobs.push({ id: "job_all_fail_1", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.spawned.length === 1, "the first worker");
  await waitFor(() => host.state.toasts.length === 1, "the first failure toast");
  assert.match(host.state.toasts[0], /Could not name threads with the model: no titles came back/);

  jobs.push({ id: "job_all_fail_2", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.spawned.length === 2, "the second worker");
  await waitFor(() => host.state.toasts.length === 2, "the second failure toast");
  assert.equal(host.state.toasts[1], host.state.toasts[0]);

  threads.state.workerReply = JSON.stringify({ t1: "auto name batch" });
  jobs.push({ id: "job_all_ok", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the successful batch");
  await waitFor(() => host.state.toasts.length === 3, "the success toast");
  assert.equal(host.state.toasts[2], "Named 1 of 1 placeholder thread.");
});

test("name-all-now reports its outcome in deterministic mode", async () => {
  await reset();
  threads.state.threads.set("thr_all_det", thread("thr_all_det", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  jobs.push({ id: "job_all_det", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 1, "the deterministic batch");
  await waitFor(() => host.state.toasts.length === 1, "the deterministic toast");

  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("a check that fails tells the person who asked for it", async () => {
  await reset();
  threads.state.threads.set("thr_db", thread("thr_db", "agent"));
  db.state.queryError = "database is locked";
  jobs.push({ id: "job_db_all", kind: "command", command: "name-all-now" });
  await waitFor(() => host.state.toasts.length === 1, "the failed check toast");

  host.state.settings.mode = "model";
  db.state.queryError = "database is locked";
  jobs.push({ id: "job_db_model", kind: "command", command: "name-now", threadId: "thr_db" });
  await waitFor(() => host.state.toasts.length === 2, "the failed model toast");

  assert.deepEqual(host.state.toasts, Array(2).fill("Naming failed: database is locked"));
});

test("a failed later batch still counts the threads named before it", async () => {
  const { MAX_BATCH_SIZE } = await import("./model.js");
  await reset();
  host.state.settings.mode = "model";
  for (let i = 0; i < MAX_BATCH_SIZE + 1; i++) {
    threads.state.threads.set(`thr_part_${i}`, thread(`thr_part_${i}`, "agent"));
  }
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReplies = [JSON.stringify({ t1: "auto name one", t2: "auto name two" }), "not json"];

  jobs.push({ id: "job_part", kind: "command", command: "name-all-now" });
  await waitFor(() => host.state.toasts.length === 1, "the partial toast");

  assert.equal(threads.state.renamed.length, 2);
  assert.match(host.state.toasts[0], /^Named 2 threads, then the model failed: no titles came back/);

  threads.state.workerReply = "{}";
  jobs.push({ id: "job_part_cleanup", kind: "command", command: "name-all-now" });
  await waitFor(() => host.state.toasts.length === 2, "the cleanup pass");
});

test("model name-now says when the thread cannot be read", async () => {
  await reset();
  host.state.settings.mode = "model";

  await command("thr_gone");
  await waitFor(() => host.state.toasts.length === 1, "the unread toast");

  threads.state.threads.set("thr_mute", thread("thr_mute", "agent"));
  threads.state.eventsError = "host is down";
  await command("thr_mute");
  await waitFor(() => host.state.toasts.length === 2, "the unread events toast");

  assert.deepEqual(host.state.toasts, Array(2).fill("Could not read this thread. Try again later."));
});

test("a thread whose messages cannot be read is not named after its project", async () => {
  await reset();
  threads.state.projectName = "Acme Web";
  threads.state.threads.set("thr_unread", thread("thr_unread", "agent"));
  threads.state.eventsError = "host is down";

  jobs.push({ id: "job_unread", kind: "command", command: "name-now", threadId: "thr_unread" });
  await waitFor(() => jobs.state.failed.some((f) => f.id === "job_unread"), "the failed command");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal(await named("thr_unread"), undefined, "a later try may still name it");
});

test("a thread whose messages cannot be read is still named from its changed files", async () => {
  await reset();
  threads.state.threads.set("thr_files", thread("thr_files", "agent"));
  threads.state.eventsError = "host is down";
  threads.state.files = [{ path: "src/rate-limiter.ts" }];

  jobs.push({ id: "job_files", kind: "command", command: "name-now", threadId: "thr_files" });
  await waitFor(() => threads.state.renamed.length === 1, "the name from the files");

  assert.match(threads.state.renamed[0].title, /rate limiter/);
});

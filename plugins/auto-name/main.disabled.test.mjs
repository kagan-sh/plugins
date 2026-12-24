import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
export const state = {
  settings: { enabled: false, mode: "deterministic", intervalSec: "15", maxWords: "4" },
};
export function log() {}
export function settings() { return state.settings; }
export async function toast() {}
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
const fail = async () => { throw new Error("unexpected host read"); };
export async function get() { return fail(); }
export async function list() { return fail(); }
export async function rename() { return fail(); }
export function sidebar() { return fail(); }
export async function changes() { return fail(); }
export async function events() { return fail(); }
export async function environment() { return fail(); }
export async function project() { return fail(); }
export async function spawn() { return fail(); }
export async function wait() { return fail(); }
export async function stop() { return fail(); }
export async function archive() { return fail(); }
`,
  "kagan-database.mjs": `
import { DatabaseSync } from "node:sqlite";
export const state = { db: null, applied: 0, migrates: 0, queries: 0, runs: 0 };
export async function migrate(statements) {
  state.migrates += 1;
  if (!state.db) state.db = new DatabaseSync(":memory:");
  for (const sql of statements.slice(state.applied)) {
    state.db.exec(sql);
    state.applied += 1;
  }
}
export async function query(sql, params) {
  state.queries += 1;
  return state.db.prepare(sql).all(...params);
}
export async function run(sql, params) {
  state.runs += 1;
  const result = state.db.prepare(sql).run(...params);
  return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
}
`,
};

/** @type {string} */
let sandbox;
/** @type {Record<string, any>} */
let db;
/** @type {Record<string, any>} */
let jobs;
let restoreTimers = () => {};

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-disabled-"));
  for (const [name, source] of Object.entries(STUBS)) {
    await writeFile(join(sandbox, name), source.trim());
  }
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  const load = (name) => import(pathToFileURL(join(sandbox, name)).href);
  db = await load("kagan-database.mjs");
  jobs = await load("kagan-jobs.mjs");

  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 5000) return null;
    return realSetTimeout(fn, ms, ...args);
  };
  restoreTimers = () => {
    globalThis.setTimeout = realSetTimeout;
  };
  await import("./main.js");
});

after(async () => {
  restoreTimers();
  await rm(sandbox, { recursive: true, force: true });
});

test("a disabled event does not open the database", async () => {
  jobs.push({ id: "job_off", kind: "event", threadId: "thr_off", type: "thread.idle" });
  const deadline = Date.now() + 2000;
  while (!jobs.state.replied.some((r) => r.id === "job_off")) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the disabled event reply");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.deepEqual(jobs.state.replied, [{ id: "job_off", value: null }]);
  assert.equal(db.state.migrates, 0);
  assert.equal(db.state.queries, 0);
  assert.equal(db.state.runs, 0);
});

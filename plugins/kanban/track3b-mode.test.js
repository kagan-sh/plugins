// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("./store.js");
const mode = await import("./mode.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { execute } = await import("./cli.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("mode defaults to manual and every transition increments mode_epoch", async () => {
  const projectId = await project();
  const initial = await mode.getMode(projectId);
  assert.deepEqual({ mode: initial.mode, modeEpoch: initial.modeEpoch, supervisorThreadId: initial.supervisorThreadId }, { mode: "manual", modeEpoch: 0, supervisorThreadId: null });
  const first = await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: "thr_sup", reason: "watch" });
  assert.equal(first.modeEpoch, 1);
  assert.equal(first.mode, "supervised");
  assert.equal(first.supervisorThreadId, "thr_sup");
  const second = await mode.setMode(projectId, { mode: "auto", reason: "hands off" });
  assert.equal(second.modeEpoch, 2);
  assert.equal(second.supervisorThreadId, "thr_sup");
  const cleared = await mode.setMode(projectId, { supervisorThreadId: "none" });
  assert.equal(cleared.modeEpoch, 3);
  assert.equal(cleared.supervisorThreadId, null);
  const history = await mode.modeTransitions(projectId);
  assert.equal(history.length, 3);
  assert.equal(history[0].modeEpoch, 3);
  assert.equal(history[0].reason, null);
  assert.equal(history[2].reason, "watch");
  await assert.rejects(() => mode.setMode(projectId, { mode: "chaos" }), /manual, supervised, or auto/);
});

test("mode_transition keeps only the last 50 transitions per project", async () => {
  const projectId = await project();
  for (let i = 0; i < 58; i++) await mode.setMode(projectId, { mode: i % 2 ? "auto" : "manual", reason: `t${i}` });
  const history = await mode.modeTransitions(projectId, 50);
  assert.equal(history.length, 50);
  assert.equal(history[0].modeEpoch, 58);
  assert.equal(history.at(-1).modeEpoch, 9);
  const current = await mode.getMode(projectId);
  assert.equal(current.modeEpoch, 58);
});

test("ModeGate allows only explicit autonomous actions per mode", () => {
  assert.equal(mode.modeAllows("manual", "rollover"), false);
  assert.equal(mode.modeAllows("manual", "dispatch"), false);
  assert.equal(mode.modeAllows("supervised", "rollover"), true);
  assert.equal(mode.modeAllows("supervised", "dispatch"), false);
  assert.equal(mode.modeAllows("auto", "dispatch"), true);
  const gate = mode.modeGate("manual");
  assert.equal(gate.check("rollover").allowed, false);
  assert.match(gate.check("rollover").reason, /manual mode/);
});

test("queued autonomous actions refuse execution after a mode epoch change", async () => {
  const projectId = await project();
  await mode.setMode(projectId, { mode: "auto" });
  const captured = await mode.captureEpoch(projectId);
  let ran = 0;
  const first = await mode.runQueuedAction(projectId, captured, () => { ran += 1; return "ok"; });
  assert.equal(first.executed, true);
  assert.equal(first.value, "ok");
  await mode.setMode(projectId, { mode: "manual" });
  const stale = await mode.runQueuedAction(projectId, captured, () => { ran += 1; return "bad"; });
  assert.equal(stale.executed, false);
  assert.equal(stale.refused, true);
  assert.match(stale.reason, /Mode changed/);
  assert.equal(ran, 1);
  await assert.rejects(() => mode.assertModeEpoch(projectId, captured), /Mode changed/);
});

test("kg kanban mode reads and writes mode with supervisor and reason", async () => {
  const projectId = await project();
  const read = await execute({ command: "mode", argv: ["--json"], projectId, threadId: null });
  assert.equal(read.mode, "manual");
  const set = await execute({ command: "mode", argv: ["supervised", "--supervisor", "thr_sup", "--reason", "triage"], projectId, threadId: null });
  assert.equal(set.mode, "supervised");
  assert.equal(set.supervisorThreadId, "thr_sup");
  assert.equal(set.modeEpoch, 1);
  const auto = await execute({ command: "mode", argv: ["auto", "--supervisor", "none"], projectId, threadId: null });
  assert.equal(auto.mode, "auto");
  assert.equal(auto.supervisorThreadId, null);
  assert.equal(auto.modeEpoch, 2);
  const { formatResult } = await import("./format.js");
  const prose = formatResult(set, false);
  assert.match(prose, /Mode: supervised/);
  assert.match(prose, /Supervisor: thr_sup/);
  void host;
});

test("failure taxonomy maps three axes to DegradeContinue, TicketHard and SystemHard", async () => {
  const failure = await import("./failure.js");
  const continueCase = failure.classifyFailure({ owner: "agent", scope: "ticket", recoverability: "retryable" });
  assert.equal(continueCase.action, "DegradeContinue");
  assert.equal(continueCase.retryable, true);
  const ticketCase = failure.classifyFailure({ owner: "human", scope: "ticket", recoverability: "needs-human" });
  assert.equal(ticketCase.action, "TicketHard");
  assert.equal(ticketCase.needsHuman, true);
  const agentNeedsHuman = failure.classifyFailure({ owner: "agent", scope: "ticket", recoverability: "needs-human" });
  assert.equal(agentNeedsHuman.action, "TicketHard");
  const systemCase = failure.classifyFailure({ owner: "system", scope: "host", recoverability: "fatal" });
  assert.equal(systemCase.action, "SystemHard");
  assert.equal(systemCase.systemWide, true);
  assert.equal(failure.classifyFailure({ owner: "agent", scope: "project", recoverability: "transient" }).action, "SystemHard");
  assert.equal(failure.classifyError(new Error("database locked")).action, "SystemHard");
  assert.equal(failure.classifyError(new Error("no handoff")).action, "DegradeContinue");
  for (const key of ["owner", "scope", "recoverability"]) assert.ok(failure.FAILURE_AXES[key].length > 0);
});

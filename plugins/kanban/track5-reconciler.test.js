// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { query, run } = await import("kagan/database");
const { onTicketChange } = await import("./ticket-changes.js");
const store = await import("./store.js");
const rules = await import("./rules.js");
const mode = await import("./mode.js");
const effects = await import("./effects.js");
const telemetry = await import("./telemetry.js");
const supervisorWake = await import("./supervisor-wake.js");
const reconciler = await import("./reconciler.js");
const brief = await import("./brief.js");
const { execute } = await import("./cli.js");
const { handleEvent } = await import("./main.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { eventJob } = await import("./test/support/event-job.js");
await store.ready();

const uid = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
const tick = () => new Promise(resolve => setImmediate(resolve));

async function setupProject() {
  threads.reset();
  host.reset();
  supervisorWake.resetSupervisorWake();
  reconciler.resetReconciler();
  const projectId = uid("prj");
  threads.state.projects.push({ id: projectId, kind: "project", name: projectId, path: `/tmp/${projectId}`, sort: 1 });
  return projectId;
}

async function activate(projectId, options = {}) {
  await store.setBoardRules(projectId, {
    reconcile: options.reconcile ?? true,
    ...(options.wipLimit !== undefined ? { wipLimit: options.wipLimit } : {}),
    ...(options.gates !== undefined ? { gates: options.gates } : {}),
  });
  await mode.setMode(projectId, { mode: options.mode ?? "auto", supervisorThreadId: options.supervisorThreadId ?? null });
}

function supervisorSend(projectId, supervisorId) {
  return threads.state.sent.filter(item => item.id === supervisorId);
}

test("rules --reconcile defaults off, toggles on/off, and footprints store normalized repeated scopes", async () => {
  const projectId = await setupProject();
  assert.equal(store.MIGRATIONS.includes("ALTER TABLE board_rules ADD COLUMN reconcile INTEGER NOT NULL DEFAULT 0"), true);
  assert.equal(store.MIGRATIONS.includes("ALTER TABLE ticket ADD COLUMN footprints_json TEXT"), true);
  assert.equal((await store.boardRules(projectId)).reconcile, false);
  const on = await execute({ command: "rules", argv: ["--reconcile", "on", "--json"], projectId, threadId: null });
  assert.equal(on.reconcile, true);
  const off = await execute({ command: "rules", argv: ["--reconcile", "off", "--json"], projectId, threadId: null });
  assert.equal(off.reconcile, false);
  await assert.rejects(() => execute({ command: "rules", argv: ["--reconcile", "maybe"], projectId, threadId: null }), /on or off/);

  const added = await execute({
    command: "ticket",
    argv: ["add", "Scoped ticket", "--kind", "task", "--footprint", "crates/plugins", "--footprint", "ui/", "--json"],
    projectId,
    threadId: null,
  });
  assert.deepEqual(added.footprints, ["crates/plugins", "ui/"]);
  const edited = await execute({
    command: "ticket",
    argv: ["edit", added.id, "--footprint", "api/, web", "--json"],
    projectId,
    threadId: null,
  });
  assert.deepEqual(edited.footprints, ["api/", "web"]);
  const cleared = await execute({
    command: "ticket",
    argv: ["edit", added.id, "--footprint", "none", "--json"],
    projectId,
    threadId: null,
  });
  assert.deepEqual(cleared.footprints, []);
  assert.equal(rules.footprintsConflict(["crates/plugins"], ["crates/plugins/sub"]), true);
  assert.equal(rules.footprintsConflict(["crates/plugins"], ["ui/"]), false);
  assert.equal(rules.footprintsConflict([], ["anything"]), false);
});

test("reconciler stays inactive in manual, supervised, and auto with reconcile off", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Opt-in", kind: "task" });
  const manual = await reconciler.reconcileProject(projectId);
  assert.equal(manual.active, false);
  assert.equal(manual.reason, "mode-manual");

  await store.setBoardRules(projectId, { reconcile: true });
  const stillManual = await reconciler.reconcileProject(projectId);
  assert.equal(stillManual.active, false);
  assert.equal(stillManual.reason, "mode-manual");

  await mode.setMode(projectId, { mode: "supervised" });
  const supervised = await reconciler.reconcileProject(projectId);
  assert.equal(supervised.active, false);
  assert.equal(supervised.reason, "mode-supervised");

  await mode.setMode(projectId, { mode: "auto" });
  await store.setBoardRules(projectId, { reconcile: false });
  const off = await reconciler.reconcileProject(projectId, { modeEpoch: await mode.captureEpoch(projectId) });
  assert.equal(off.active, false);
  assert.equal(off.reason, "reconcile-off");
  assert.equal((await store.ticketRow(ticket.id)).stage, "backlog");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal((await effects.listEffects(ticket.id)).length, 0);
});

test("stale mode_epoch fences queued reconciliation with no state change or side effects", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Epoch fenced", kind: "task" });
  await activate(projectId);
  const captured = await mode.captureEpoch(projectId);
  await mode.setMode(projectId, { mode: "manual" });
  const refused = await reconciler.reconcileProject(projectId, { modeEpoch: captured });
  assert.equal(refused.refused, true);
  assert.equal(refused.staleEpoch, true);
  assert.match(refused.reason, /Mode changed/);
  assert.equal((await store.ticketRow(ticket.id)).stage, "backlog");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal((await effects.listEffects(ticket.id)).length, 0);
});

test("happy-path lifecycle advances with zero supervisor wakes and admits newly unblocked work", async (t) => {
  const projectId = await setupProject();
  const supervisorId = "thr_sup_lifecycle";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const first = await store.createTicket({ projectId, title: "First work", kind: "task" });
  const second = await store.createTicket({ projectId, title: "Blocked follow-up", kind: "task", blockerIds: [first.id] });
  await activate(projectId, { supervisorThreadId: supervisorId });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  threads.state.spawned.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  const admitted = await reconciler.reconcileProject(projectId);
  assert.equal(admitted.active, true);
  assert.equal((await store.ticketRow(first.id)).stage, "in-progress");
  assert.equal((await store.ticketRow(second.id)).stage, "backlog");
  assert.equal(threads.state.spawned.length, 1);
  const writer = threads.state.spawned[0];
  assert.equal(writer.options.metadata.role, "writer");
  assert.equal(await store.threadRole(writer.id), "writer");
  assert.ok(threads.state.sent.some(item => item.id === writer.id && /First work/.test(item.text)));
  assert.equal(supervisorSend(projectId, supervisorId).length, 0);
  const admitEffects = await effects.listEffects(first.id, "reconcile-admit");
  assert.equal(admitEffects.length, 1);
  assert.equal(admitEffects[0].status, "done");
  assert.match(admitEffects[0].effectId, /^tkt_.*:w0:admit:1$/);

  const replay = await reconciler.reconcileProject(projectId);
  assert.equal(replay.changed, false);
  assert.equal(threads.state.spawned.length, 1, "replaying the ledger never double-spawns");
  assert.equal(threads.state.sent.filter(item => item.id === writer.id).length, 1);

  await handleEvent(eventJob("turn.ended", writer.id, { outcome: "completed" }));
  assert.equal((await store.ticketRow(first.id)).stage, "review");
  assert.equal(threads.state.spawned.length, 2);
  const reviewer = threads.state.spawned[1];
  assert.equal(reviewer.options.metadata.role, "reviewer");
  assert.equal(await store.threadRole(reviewer.id), "reviewer");
  assert.ok(threads.state.sent.some(item => item.id === reviewer.id && /Independently review/.test(item.text)));
  assert.equal(supervisorSend(projectId, supervisorId).length, 0);
  assert.equal(supervisorWake.pendingWakes(projectId).length, 0);

  await store.recordVerdict(first.id, { verdict: "APPROVE", threadId: reviewer.id, headSha: null, note: "Checked", commentBody: "APPROVE Checked" });
  await reconciler.reconcileProject(projectId);
  await tick();
  assert.equal((await store.ticketRow(first.id)).stage, "done");
  assert.equal((await store.ticketRow(second.id)).stage, "in-progress", "newly unblocked ticket is admitted immediately");
  assert.equal(threads.state.spawned.length, 3);
  assert.equal(await store.threadRole(threads.state.spawned[2].id), "writer");
  assert.equal(supervisorSend(projectId, supervisorId).length, 0);
  assert.equal(supervisorWake.pendingWakes(projectId).length, 0);
  const closed = await effects.listEffects(first.id, "reconcile-close");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].status, "done");
});

test("WIP limit and overlapping footprints defer Backlog admission without blocking disjoint work", async () => {
  const projectId = await setupProject();
  const a = await store.createTicket({ projectId, title: "A plugins", kind: "task", footprints: ["crates/plugins"] });
  const b = await store.createTicket({ projectId, title: "B nested", kind: "task", footprints: ["crates/plugins/sub"] });
  const c = await store.createTicket({ projectId, title: "C ui", kind: "task", footprints: ["ui/"] });
  const d = await store.createTicket({ projectId, title: "D wide", kind: "task" });
  await activate(projectId, { wipLimit: 1 });

  const first = await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(a.id)).stage, "in-progress");
  assert.equal((await store.ticketRow(b.id)).stage, "backlog");
  assert.equal((await store.ticketRow(c.id)).stage, "backlog");
  assert.equal((await store.ticketRow(d.id)).stage, "backlog");
  assert.equal(first.admitted.length, 1);
  assert.equal(threads.state.spawned.length, 1);

  await store.setBoardRules(projectId, { wipLimit: 2 });
  const second = await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(b.id)).stage, "backlog");
  assert.equal((await store.ticketRow(c.id)).stage, "in-progress");
  assert.equal((await store.ticketRow(d.id)).stage, "backlog");
  const deferral = second.skipped.find(item => item.ticketId === b.id);
  assert.equal(deferral.reason, "footprint-conflict");
  assert.equal(deferral.with[0].number, a.number);

  await store.setBoardRules(projectId, { wipLimit: null });
  const third = await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(d.id)).stage, "in-progress");
  assert.equal((await store.ticketRow(b.id)).stage, "backlog", "overlapping footprint stays deferred");
  assert.equal(third.skipped.some(item => item.ticketId === b.id && item.reason === "footprint-conflict"), true);
});

test("bounded fix rounds seed a fresh writer and halt at the cap with a scoped exception wake", async (t) => {
  const projectId = await setupProject();
  const supervisorId = "thr_sup_fix";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Fix loop", kind: "task", stage: "review", maxFixRounds: 2 });
  const originalWriter = "thr_writer_original";
  const reviewerOne = "thr_reviewer_one";
  threads.addThread(originalWriter, { projectId, status: "idle" });
  threads.addThread(reviewerOne, { projectId, status: "idle" });
  await store.attach(ticket.id, originalWriter, null, "writer");
  await store.attach(ticket.id, reviewerOne, null, "reviewer");
  await activate(projectId, { supervisorThreadId: supervisorId });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  threads.state.spawned.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  await store.recordVerdict(ticket.id, { verdict: "REQUEST_CHANGES", threadId: reviewerOne, note: "tighten tests" });
  await reconciler.reconcileProject(projectId);
  let current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "in-progress");
  assert.equal(current.fixRounds, 1);
  assert.equal(threads.state.spawned.length, 1);
  const writerTwo = threads.state.spawned[0];
  assert.equal(writerTwo.options.metadata.role, "writer");
  assert.match(threads.state.sent.find(item => item.id === writerTwo.id).text, /tighten tests/);
  assert.equal(supervisorSend(projectId, supervisorId).length, 0);
  await reconciler.reconcileProject(projectId);
  assert.equal(threads.state.spawned.length, 1, "replay does not dispatch a second fix writer");

  await telemetry.recordTurnEvent(writerTwo.id, "thread.turn.ended", { outcome: "completed" });
  await reconciler.reconcileProject(projectId);
  current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "review");
  assert.equal(threads.state.spawned.length, 2);
  const reviewerTwo = threads.state.spawned[1];
  assert.equal(await store.threadRole(reviewerTwo.id), "reviewer");

  await store.recordVerdict(ticket.id, { verdict: "REQUEST_CHANGES", threadId: reviewerTwo.id, note: "second pass" });
  await reconciler.reconcileProject(projectId);
  current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "in-progress");
  assert.equal(current.fixRounds, 2);
  assert.equal(threads.state.spawned.length, 3);
  const writerThree = threads.state.spawned[2];
  assert.match(threads.state.sent.find(item => item.id === writerThree.id).text, /second pass/);

  await telemetry.recordTurnEvent(writerThree.id, "thread.turn.ended", { outcome: "completed" });
  await reconciler.reconcileProject(projectId);
  current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "review");
  assert.equal(threads.state.spawned.length, 4);
  const reviewerThree = threads.state.spawned[3];

  await store.recordVerdict(ticket.id, { verdict: "REQUEST_CHANGES", threadId: reviewerThree.id, note: "still broken" });
  await reconciler.reconcileProject(projectId);
  current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "review");
  assert.equal(current.fixRounds, 2);
  assert.match(current.blockedReason, /maximum fix rounds/);
  assert.equal(threads.state.spawned.length, 4, "cap halts instead of looping");

  assert.equal(supervisorWake.pendingWakes(projectId).length > 0, true);
  const flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  const sent = supervisorSend(projectId, supervisorId);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`kg kanban brief --ticket #${ticket.number} --json`));
  assert.match(sent[0].text, /max-fix-rounds/);
  assert.doesNotMatch(sent[0].text, /kg kanban brief --project/);
  await reconciler.reconcileProject(projectId);
  assert.equal((await supervisorWake.flushPending(projectId)).woke, false, "replay does not wake again");
  assert.equal(supervisorSend(projectId, supervisorId).length, 1);
});

test("REJECT halts review and wakes the supervisor with the scoped ticket brief", async (t) => {
  const projectId = await setupProject();
  const supervisorId = "thr_sup_reject";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Rejected work", kind: "task", stage: "review" });
  const reviewerId = "thr_reject_reviewer";
  threads.addThread(reviewerId, { projectId, status: "idle" });
  await store.attach(ticket.id, reviewerId, null, "reviewer");
  await activate(projectId, { supervisorThreadId: supervisorId });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  threads.state.spawned.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  await store.recordVerdict(ticket.id, { verdict: "REJECT", threadId: reviewerId, note: "Wrong approach" });
  await reconciler.reconcileProject(projectId);
  const current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "review");
  assert.match(current.blockedReason, /review rejected/);
  assert.equal(threads.state.spawned.length, 0);
  await supervisorWake.flushPending(projectId);
  const sent = supervisorSend(projectId, supervisorId);
  assert.equal(sent.length >= 1, true);
  const combined = sent.map(item => item.text).join("\n");
  assert.match(combined, new RegExp(`kg kanban brief --ticket #${ticket.number} --json`));
  assert.match(combined, /reject/);
});

test("writer idle with failing gates records a diagnostic and wakes only for that exception", async (t) => {
  const projectId = await setupProject();
  const supervisorId = "thr_sup_gates";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const ticket = await store.createTicket({
    projectId, title: "Gate failure", kind: "task", stage: "in-progress",
    description: "## Acceptance criteria\n\n- [x] Feature works\n",
  });
  const writerId = "thr_gate_writer";
  threads.addThread(writerId, { projectId, status: "idle" });
  await store.attach(ticket.id, writerId, null, "writer");
  await telemetry.recordTurnEvent(writerId, "thread.turn.ended", { outcome: "completed" });
  await activate(projectId, { supervisorThreadId: supervisorId, gates: { "in-progress->review": ["unproven-completion"] } });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  threads.state.spawned.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  const result = await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(ticket.id)).stage, "in-progress");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal(result.exceptions.some(item => item.ticketId === ticket.id && item.reason === "gates"), true);
  assert.equal(supervisorWake.pendingWakes(projectId).length > 0, true);
  const flushed = await supervisorWake.flushPending(projectId);
  assert.equal(flushed.woke, true);
  const sent = supervisorSend(projectId, supervisorId);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`kg kanban brief --ticket #${ticket.number} --json`));
  assert.match(sent[0].text, /gates/);
  assert.doesNotMatch(sent[0].text, /kg kanban brief --project/);

  const scoped = await execute({ command: "brief", argv: ["--ticket", `#${ticket.number}`, "--json"], projectId, threadId: null });
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.ticket.id, ticket.id);
  assert.match(scoped.gateDiagnostics.latest.problem, /concrete evidence/);
  assert.equal(scoped.gateDiagnostics.latest.transition, "in-progress->review");
  assert.ok(scoped.gateDiagnostics.recorded.length >= 1);
  assert.ok(scoped.gateDiagnostics.configured["in-progress->review"].length >= 1);
  assert.equal(Object.hasOwn(scoped, "backlogTop"), false);

  await reconciler.reconcileProject(projectId);
  assert.equal((await supervisorWake.flushPending(projectId)).woke, false);
  assert.equal(supervisorSend(projectId, supervisorId).length, 1);
});

test("Review to Done waits for the agentMoveToDone setting while other reconciler steps still run", async () => {
  const projectId = await setupProject();
  host.state.values.agentMoveToDone = false;
  try {
    const ticket = await store.createTicket({ projectId, title: "Done setting", kind: "task", stage: "review" });
    const reviewerId = "thr_done_setting_reviewer";
    threads.addThread(reviewerId, { projectId, status: "idle" });
    await store.attach(ticket.id, reviewerId, null, "reviewer");
    await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: reviewerId, headSha: null });
    await activate(projectId);
    await reconciler.reconcileProject(projectId);
    assert.equal((await store.ticketRow(ticket.id)).stage, "review");
    assert.equal((await effects.listEffects(ticket.id, "reconcile-close")).length, 0);
    host.state.values.agentMoveToDone = true;
    await reconciler.reconcileProject(projectId);
    assert.equal((await store.ticketRow(ticket.id)).stage, "done");
  } finally {
    host.state.values.agentMoveToDone = true;
  }
});

test("supervisor-wake suppresses routine transitions under reconcile and formats exception prompts", async (t) => {
  const projectId = await setupProject();
  const supervisorId = "thr_sup_wake_rules";
  const workerId = "thr_worker_wake_rules";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  threads.addThread(workerId, { projectId, status: "idle" });
  const ticket = await store.createTicket({ projectId, title: "Wake policy", kind: "task" });
  await store.attach(ticket.id, workerId, null, "writer");
  await activate(projectId, { supervisorThreadId: supervisorId });
  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  t.after(() => supervisorWake.resetSupervisorWake());

  const moved = await supervisorWake.handleTicketChange({
    kind: "moved", projectId, ticketId: ticket.id, number: ticket.number, title: ticket.title, stage: "in-progress", actorThreadId: workerId,
  });
  assert.equal(moved.skipped, true);
  assert.equal(moved.reason, "reconciler-owned");
  const waiting = await supervisorWake.handleThreadEvent({ type: "thread.waiting", threadId: workerId });
  assert.equal(waiting.skipped, true);
  assert.equal(waiting.reason, "reconciler-owned");
  assert.equal(supervisorWake.pendingWakes(projectId).length, 0);

  const rejected = await supervisorWake.handleTicketChange({
    kind: "verdict", projectId, ticketId: ticket.id, number: ticket.number, title: ticket.title, verdict: "REJECT", actorThreadId: workerId,
  });
  assert.equal(rejected.queued, true);
  await supervisorWake.flushPending(projectId);
  const sent = supervisorSend(projectId, supervisorId);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`kg kanban brief --ticket #${ticket.number} --json`));
  assert.doesNotMatch(sent[0].text, /kg kanban brief --project/);
  assert.match(sent[0].text, /REJECT/);

  supervisorWake.resetSupervisorWake();
  threads.state.sent.length = 0;
  await store.recordBlocker(ticket.id, "Repeated blocker");
  await store.recordBlocker(ticket.id, "Repeated blocker");
  await store.recordBlocker(ticket.id, "Repeated blocker");
  const blocked = await supervisorWake.handleTicketChange({
    kind: "edited", projectId, ticketId: ticket.id, number: ticket.number, title: ticket.title, actorThreadId: workerId,
  });
  assert.equal(blocked.queued, true);
  await supervisorWake.flushPending(projectId);
  assert.equal(supervisorSend(projectId, supervisorId).length, 1);
  assert.match(supervisorSend(projectId, supervisorId)[0].text, /blocked/);
});

test("brief --ticket returns a bounded O(1) neighborhood without unrelated tickets", async () => {
  const projectId = await setupProject();
  const unrelated = [];
  for (let index = 0; index < 30; index++) {
    const ticket = await store.createTicket({ projectId, title: `Unrelated-${index}`, kind: "task" });
    await store.addComment(ticket.id, { body: `Unrelated comment ${index}` });
    unrelated.push(ticket);
  }
  const parent = await store.createTicket({ projectId, title: "Parent epic", kind: "task" });
  const blocker = await store.createTicket({ projectId, title: "Blocker ticket", kind: "task" });
  const target = await store.createTicket({
    projectId, title: "Target ticket", kind: "task", stage: "in-progress", parentId: parent.id,
    footprints: ["src/"], description: "## Acceptance criteria\n\n- [x] Done\n",
  });
  await store.blockTicket(target.id, blocker.id);
  const child = await store.createTicket({ projectId, title: "Child ticket", kind: "task", parentId: target.id });
  const collision = await store.createTicket({ projectId, title: "Active writer", kind: "task", stage: "in-progress", footprints: ["src/module"] });
  await store.addComment(target.id, { body: "Recent target comment" });
  await store.recordVerdict(target.id, { verdict: "REQUEST_CHANGES", threadId: null, note: "Please adjust", commentBody: "REQUEST_CHANGES Please adjust" });
  const activeThread = "thr_brief_active";
  threads.addThread(activeThread, { projectId, status: "idle" });
  await store.attach(target.id, activeThread, null, "writer");
  await telemetry.recordUsage(activeThread, { used: 5000, size: 10000 });
  await effects.runEffect({
    ticketId: target.id, projectId, windowId: "w0", step: "gate-fail:brief", kind: "reconcile-gate", modeEpoch: 1,
  }, async () => ({
    transition: "in-progress->review", from: "in-progress", to: "review",
    problem: "Checked acceptance criteria need concrete evidence: \"Done\"", checks: [],
  }));

  const scoped = await execute({ command: "brief", argv: ["--ticket", `#${target.number}`, "--json"], projectId, threadId: null });
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.ticket.id, target.id);
  assert.deepEqual(scoped.ticket.footprints, ["src/"]);
  assert.equal(scoped.parent.id, parent.id);
  assert.deepEqual(scoped.blockedBy.map(item => item.id), [blocker.id]);
  assert.equal(scoped.subTickets.some(item => item.id === child.id), true);
  assert.equal(scoped.verdicts[0].verdict, "REQUEST_CHANGES");
  assert.equal(scoped.verdicts[0].note, "Please adjust");
  assert.equal(scoped.comments.some(comment => comment.body === "Recent target comment"), true);
  assert.match(scoped.gateDiagnostics.latest.problem, /concrete evidence/);
  assert.equal(scoped.footprintCollisions.length, 1);
  assert.equal(scoped.footprintCollisions[0].ticketId, collision.id);
  assert.equal(scoped.footprintCollisions[0].overlap[0].left, "src/");
  assert.equal(scoped.activeThreads.some(thread => thread.id === activeThread && thread.usedTokens === 5000 && thread.contextSize === 10000), true);
  assert.equal(Object.hasOwn(scoped, "backlogTop"), false);
  assert.equal(Object.hasOwn(scoped, "active"), false);
  const serialized = JSON.stringify(scoped);
  assert.equal(serialized.includes("Unrelated-"), false);
  for (const item of unrelated) assert.equal(serialized.includes(item.id), false);
  assert.ok(serialized.length < 20000, `scoped brief stays bounded (${serialized.length} bytes)`);
  const byId = await brief.ticketBrief(projectId, target.id);
  assert.equal(byId.ticket.id, target.id);
});

test("active ACP writer transitions to review at a real turn boundary, not by thread status", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Active ACP writer", kind: "task", stage: "in-progress" });
  const writerId = "thr_acp_active_writer";
  threads.addThread(writerId, { projectId, status: "active" });
  await store.attach(ticket.id, writerId, null, "writer");
  await telemetry.recordTurnEvent(writerId, "thread.turn.started", {});
  await activate(projectId);
  threads.state.spawned.length = 0;
  await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(ticket.id)).stage, "in-progress", "mid-turn active writer is not quiet");

  await telemetry.recordTurnEvent(writerId, "thread.turn.ended", { outcome: "completed" });
  await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(ticket.id)).stage, "review", "active status at a turn boundary is quiet");
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.spawned[0].options.metadata.role, "reviewer");
});

test("active ACP writer with a turn ended before the current stage is not quiet", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Stale active writer", kind: "task" });
  const writerId = "thr_acp_stale_writer";
  threads.addThread(writerId, { projectId, status: "active" });
  await store.attach(ticket.id, writerId, null, "writer");
  await telemetry.recordTurnEvent(writerId, "thread.turn.ended", { outcome: "completed" });
  await new Promise(resolve => setTimeout(resolve, 5));
  await store.moveTicket(ticket.id, "in-progress");
  await activate(projectId);
  threads.state.spawned.length = 0;
  await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(ticket.id)).stage, "in-progress", "turn ended before stageAt does not count");
  assert.equal(threads.state.spawned.length, 0);
});

test("fix round retires an active ACP writer before spawning the fresh fix writer", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Fix active writer", kind: "task", stage: "review", maxFixRounds: 2 });
  const writerId = "thr_acp_prior_writer";
  const reviewerId = "thr_acp_reviewer";
  threads.addThread(writerId, { projectId, status: "active" });
  threads.addThread(reviewerId, { projectId, status: "idle" });
  await store.attach(ticket.id, writerId, null, "writer");
  await store.attach(ticket.id, reviewerId, null, "reviewer");
  await telemetry.recordTurnEvent(writerId, "thread.turn.ended", { outcome: "completed" });
  await telemetry.recordTurnEvent(reviewerId, "thread.turn.ended", { outcome: "completed" });
  await store.recordVerdict(ticket.id, { verdict: "REQUEST_CHANGES", threadId: reviewerId, headSha: null, note: "Fix the active writer path" });
  await activate(projectId);
  threads.state.spawned.length = 0;
  threads.state.sent.length = 0;

  await reconciler.reconcileProject(projectId);
  const current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "in-progress");
  assert.equal(current.fixRounds, 1);
  assert.notEqual(threads.state.threads.get(writerId).archivedAt, null, "prior quiet writer is archived");
  assert.equal(await store.threadRole(writerId), null, "prior writer is detached from the ticket");
  assert.equal(threads.state.spawned.length, 1);
  const fixWriter = threads.state.spawned[0];
  assert.equal(fixWriter.options.metadata.role, "writer");
  assert.match(threads.state.sent.find(item => item.id === fixWriter.id).text, /Fix the active writer path/);

  const replay = await reconciler.reconcileProject(projectId);
  assert.equal(replay.changed, false);
  assert.equal(threads.state.spawned.length, 1, "replay does not double-spawn the fix writer");
});

test("stale mode_epoch is rejected before effect_ledger claims the next step", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Epoch guard", kind: "task" });
  await activate(projectId);
  const captured = await mode.captureEpoch(projectId);
  let bumped = false;
  const unsubscribe = onTicketChange((change) => {
    if (bumped || change?.ticketId !== ticket.id || change?.kind !== "moved") return;
    bumped = true;
    void run("UPDATE project_mode SET mode_epoch = mode_epoch + 1, updated_at = ? WHERE project_id = ?", [Date.now(), projectId]);
  });
  try {
    const result = await reconciler.reconcileProject(projectId, { modeEpoch: captured });
    assert.equal(result.refused, true);
    assert.equal(result.staleEpoch, true);
    assert.equal(bumped, true, "epoch changed while the queued reconcile was mid-flight");
    await reconciler.reconcileProject(projectId);
    const dispatch = await effects.listEffects(ticket.id, "reconcile-dispatch");
    assert.equal(dispatch.filter(effect => effect.modeEpoch === captured).length, 0);
    const all = await effects.listEffects(ticket.id);
    assert.equal(all.some(effect => effect.status === "failed"), false, "stale epoch never pollutes the ledger");
  } finally {
    unsubscribe();
  }
});

test("newer REQUEST_CHANGES overrides an older APPROVE before close runs", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Latest verdict", kind: "task", stage: "review", maxFixRounds: 2 });
  const reviewerId = "thr_latest_verdict_reviewer";
  threads.addThread(reviewerId, { projectId, status: "idle" });
  await store.attach(ticket.id, reviewerId, null, "reviewer");
  await telemetry.recordTurnEvent(reviewerId, "thread.turn.ended", { outcome: "completed" });
  await store.recordVerdict(ticket.id, { verdict: "APPROVE", threadId: reviewerId, headSha: null, note: "looks fine" });
  await store.recordVerdict(ticket.id, { verdict: "REQUEST_CHANGES", threadId: reviewerId, headSha: null, note: "actually broken" });
  await activate(projectId);
  threads.state.spawned.length = 0;

  await reconciler.reconcileProject(projectId);
  const current = await store.ticketRow(ticket.id);
  assert.equal(current.stage, "in-progress");
  assert.equal(current.fixRounds, 1);
  assert.equal((await effects.listEffects(ticket.id, "reconcile-close")).length, 0);
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.spawned[0].options.metadata.role, "writer");
});

test("pending review without an APPROVE records no close-gate diagnostics", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({
    projectId, title: "Pending review gates", kind: "task", stage: "review",
    description: "## Acceptance criteria\n\n- [ ] Not finished yet\n",
  });
  const reviewerId = "thr_pending_gate_reviewer";
  threads.addThread(reviewerId, { projectId, status: "idle" });
  await store.attach(ticket.id, reviewerId, null, "reviewer");
  await activate(projectId);

  const result = await reconciler.reconcileProject(projectId);
  assert.equal((await store.ticketRow(ticket.id)).stage, "review");
  assert.equal((await effects.listEffects(ticket.id, "reconcile-gate")).length, 0);
  assert.equal((await effects.listEffects(ticket.id, "reconcile-close")).length, 0);
  assert.equal(result.exceptions.length, 0);
});

test("review ticket with no active reviewer recovers dispatch idempotently via the effect ledger", async () => {
  const projectId = await setupProject();
  const ticket = await store.createTicket({ projectId, title: "Recover reviewer", kind: "task", stage: "review" });
  await activate(projectId);
  threads.state.spawned.length = 0;
  threads.state.sent.length = 0;

  const first = await reconciler.reconcileProject(projectId);
  assert.equal(first.dispatched.length, 1);
  assert.equal(first.dispatched[0].role, "reviewer");
  assert.equal(threads.state.spawned.length, 1);
  const reviewer = threads.state.spawned[0];
  assert.equal(reviewer.options.metadata.role, "reviewer");
  assert.ok(threads.state.sent.some(item => item.id === reviewer.id && /Independently review/.test(item.text)));
  const dispatch = await effects.listEffects(ticket.id, "reconcile-dispatch");
  assert.equal(dispatch.length, 1);
  assert.match(dispatch[0].effectId, /dispatch-reviewer:1$/);
  assert.equal(dispatch[0].status, "done");

  const replay = await reconciler.reconcileProject(projectId);
  assert.equal(replay.changed, false);
  assert.equal(threads.state.spawned.length, 1, "replayed recovery never double-spawns");
});

test("human stage moves bump mode_epoch while auto+reconcile is active", async () => {
  const projectId = await setupProject();
  const humanTicket = await store.createTicket({ projectId, title: "Human move", kind: "task" });
  await store.createTicket({ projectId, title: "Actor move", kind: "task" });
  await activate(projectId);
  const before = (await mode.getMode(projectId)).modeEpoch;
  await store.moveTicket(humanTicket.id, "in-progress");
  const afterHuman = await mode.getMode(projectId);
  assert.equal(afterHuman.modeEpoch, before + 1);
  const transitions = await mode.modeTransitions(projectId, 5);
  assert.match(transitions[0].reason, /Human stage move/);

  await reconciler.reconcileProject(projectId);
  const epochBeforeActor = (await mode.getMode(projectId)).modeEpoch;
  if ((await store.ticketRow(humanTicket.id)).stage === "in-progress") {
    await store.moveTicket(humanTicket.id, "review", "done", { actorThreadId: "thr_actor_writer" });
    assert.equal((await mode.getMode(projectId)).modeEpoch, epochBeforeActor, "an actor move does not bump the epoch");
  }
});

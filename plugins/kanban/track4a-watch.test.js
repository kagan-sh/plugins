// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const { run } = await import("kagan/database");
const store = await import("./store.js");
const stack = await import("./stack.js");
const effects = await import("./effects.js");
const mode = await import("./mode.js");
const handoff = await import("./handoff.js");
const handoffStore = await import("./store-handoff.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const proc = await import("./test/support/kagan-process.js");
const { execute } = await import("./cli.js");
await store.ready();

let projectSeq = 0;
async function project() {
  const id = `prj_w${++projectSeq}_${Math.random().toString(36).slice(2, 6)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

async function ticket(projectId, title, extra = {}) {
  return store.createTicket({ projectId, title, kind: "task", ...extra });
}

function evaluation(status, ticketId, prNumber, extra = {}) {
  return {
    status,
    reason: `reason-${status}`,
    targetTicketId: ticketId,
    targetPrNumber: prNumber,
    details: { rootTicketId: ticketId, ...extra },
  };
}

test("stack wake only sends for ADVANCE, BLOCKER and COMPLETE, and is idempotent per effect ledger key", async () => {
  const projectId = await project();
  const root = await ticket(projectId, "Wake root");
  const supervisorId = "thr_stack_sup";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const set = await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId });
  const captured = set.modeEpoch;
  threads.state.sendIfIdleCalls.length = 0;

  for (const silent of ["QUEUE", "WAITING", "TIMEOUT"]) {
    const result = await stack.wakeOnStackEvaluation(projectId, evaluation(silent, root.id, 4));
    assert.equal(result.woke, false, `${silent} does not wake`);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, `status-${silent}`);
  }
  assert.equal(threads.state.sendIfIdleCalls.length, 0);
  assert.equal((await effects.listEffects(root.id, "watch-wake")).length, 0);

  const advance = await stack.wakeOnStackEvaluation(projectId, evaluation("ADVANCE", root.id, 4));
  assert.equal(advance.woke, true);
  assert.equal(advance.sent, true);
  assert.equal(advance.threadId, supervisorId);
  assert.equal(threads.state.sendIfIdleCalls.length, 1);
  assert.match(threads.state.sendIfIdleCalls[0].text, /Stack watch ADVANCE/);
  assert.match(threads.state.sendIfIdleCalls[0].text, /PR #4/);
  const ledger = await effects.listEffects(root.id, "watch-wake");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "done");
  assert.equal(ledger[0].modeEpoch, captured);
  assert.equal(ledger[0].kind, "watch-wake");

  const again = await stack.wakeOnStackEvaluation(projectId, evaluation("ADVANCE", root.id, 4));
  assert.equal(again.woke, false);
  assert.equal(again.duplicate, true);
  assert.equal(threads.state.sendIfIdleCalls.length, 1, "repeating the same state does not wake twice");
  assert.equal((await effects.listEffects(root.id, "watch-wake")).length, 1);

  const blocker = await stack.wakeOnStackEvaluation(projectId, evaluation("BLOCKER", root.id, 5));
  assert.equal(blocker.woke, true);
  assert.equal(threads.state.sendIfIdleCalls.length, 2);
  const complete = await stack.wakeOnStackEvaluation(projectId, evaluation("COMPLETE", root.id, 5));
  assert.equal(complete.woke, true);
  assert.equal(threads.state.sendIfIdleCalls.length, 3);
  assert.equal((await effects.listEffects(root.id, "watch-wake")).length, 3);
});

test("stack wake refuses execution when the captured mode epoch changed", async () => {
  const projectId = await project();
  const root = await ticket(projectId, "Epoch root");
  const supervisorId = "thr_epoch_sup";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  const first = await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId });
  const captured = first.modeEpoch;
  await mode.setMode(projectId, { mode: "auto" });
  threads.state.sendIfIdleCalls.length = 0;
  const refused = await stack.wakeOnStackEvaluation(projectId, evaluation("ADVANCE", root.id, 6), { modeEpoch: captured, ticketId: root.id });
  assert.equal(refused.woke, false);
  assert.equal(refused.refused, true);
  assert.match(refused.reason, /Mode changed/);
  assert.equal(threads.state.sendIfIdleCalls.length, 0);
  const ledger = await effects.listEffects(root.id, "watch-wake");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "done");
  assert.equal(ledger[0].modeEpoch, captured);
  assert.equal(ledger[0].result.refused, true);
});

test("stack wake stays silent in manual mode and handles a missing supervisor cleanly", async () => {
  const manualProject = await project();
  const manualTicket = await ticket(manualProject, "Manual");
  threads.addThread("thr_manual_sup", { projectId: manualProject, status: "idle" });
  await mode.setMode(manualProject, { mode: "manual", supervisorThreadId: "thr_manual_sup" });
  threads.state.sendIfIdleCalls.length = 0;
  const manual = await stack.wakeOnStackEvaluation(manualProject, evaluation("BLOCKER", manualTicket.id, 7));
  assert.equal(manual.woke, false);
  assert.equal(manual.reason, "manual-mode");
  assert.equal(threads.state.sendIfIdleCalls.length, 0);
  assert.equal((await effects.listEffects(manualTicket.id, "watch-wake")).length, 0);

  const noSupervisorProject = await project();
  const noSupervisorTicket = await ticket(noSupervisorProject, "No supervisor");
  await mode.setMode(noSupervisorProject, { mode: "supervised", supervisorThreadId: null });
  const none = await stack.wakeOnStackEvaluation(noSupervisorProject, evaluation("ADVANCE", noSupervisorTicket.id, 8));
  assert.equal(none.woke, false);
  assert.equal(none.reason, "no-supervisor");

  const missingProject = await project();
  const missingTicket = await ticket(missingProject, "Missing supervisor");
  await mode.setMode(missingProject, { mode: "supervised", supervisorThreadId: "thr_does_not_exist" });
  const missing = await stack.wakeOnStackEvaluation(missingProject, evaluation("COMPLETE", missingTicket.id, 9));
  assert.equal(missing.woke, false);
  assert.equal(missing.reason, "missing-supervisor");
  assert.equal(threads.state.sendIfIdleCalls.length, 0);
});

function watchGitHandler(mergeByPr) {
  const diff = "diff --git a/f b/f\n+f\n";
  return (program, args) => {
    if (program === "gh" && args[0] === "pr" && args[1] === "view") {
      const number = Number(args[2]);
      const spec = mergeByPr[number] ?? { state: "OPEN", mergedAt: null };
      return { exitCode: 0, stdout: JSON.stringify({ state: spec.state, mergedAt: spec.mergedAt ?? null, baseRefName: "origin/main", mergeQueueEntry: spec.mergeQueueEntry ?? null }), stderr: "" };
    }
    if (program === "git" && args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "sha1\n", stderr: "" };
    if (program === "git" && args[0] === "diff") return { exitCode: 0, stdout: diff, stderr: "" };
    if (program === "git" && args.join(" ") === "patch-id --stable") return { exitCode: 0, stdout: "ab01 commit\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
}

test("kg kanban stack watch gathers state, wakes once on ADVANCE, stays quiet on QUEUE and TIMEOUT", async () => {
  const projectId = await project();
  const a = await ticket(projectId, "Watch bottom");
  const b = await ticket(projectId, "Watch top");
  await stack.linkStack(a.id, { prNumber: 31, baseBranch: "origin/main" });
  await stack.linkStack(b.id, { prNumber: 32, parentTicketId: a.id, baseBranch: "origin/main" });
  for (const t of [a, b]) {
    await stack.recordPrVerdict(t.id, { verdict: "pass", headSha: "sha1", patchId: "ab01", baseBranch: "origin/main" });
  }
  const supervisorId = "thr_watch_sup";
  threads.addThread(supervisorId, { projectId, status: "idle" });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: supervisorId });
  threads.state.sendIfIdleCalls.length = 0;
  proc.reset();
  proc.state.handler = watchGitHandler({ 31: { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }, 32: { state: "OPEN" } });
  try {
    const first = await execute({ command: "stack", argv: ["watch", "--json"], projectId, threadId: null });
    assert.equal(first.status, "ADVANCE");
    assert.equal(first.wake.woke, true);
    assert.equal(threads.state.sendIfIdleCalls.length, 1);
    const second = await execute({ command: "stack", argv: ["watch", "--json"], projectId, threadId: null });
    assert.equal(second.status, "ADVANCE");
    assert.equal(second.wake.duplicate, true);
    assert.equal(threads.state.sendIfIdleCalls.length, 1);
    assert.equal((await effects.listEffects(a.id, "watch-wake")).length, 1);

    const timeout = await execute({ command: "stack", argv: ["watch", "--timeout-minutes", "0", "--json"], projectId, threadId: null });
    assert.equal(timeout.status, "TIMEOUT");
    assert.equal(timeout.wake.skipped, true);
    assert.equal(threads.state.sendIfIdleCalls.length, 1);
  } finally {
    proc.reset();
  }

  const queueProject = await project();
  const q = await ticket(queueProject, "Queue only");
  await stack.linkStack(q.id, { prNumber: 41, baseBranch: "origin/main" });
  await stack.recordPrVerdict(q.id, { verdict: "pass", headSha: "sha1", patchId: "ab01", baseBranch: "origin/main" });
  threads.addThread("thr_queue_sup", { projectId: queueProject, status: "idle" });
  await mode.setMode(queueProject, { mode: "supervised", supervisorThreadId: "thr_queue_sup" });
  threads.state.sendIfIdleCalls.length = 0;
  proc.reset();
  proc.state.handler = watchGitHandler({ 41: { state: "OPEN" } });
  try {
    const queued = await execute({ command: "stack", argv: ["watch", "--json"], projectId: queueProject, threadId: null });
    assert.equal(queued.status, "QUEUE");
    assert.equal(queued.wake.skipped, true);
    assert.equal(threads.state.sendIfIdleCalls.length, 0);
    assert.equal((await effects.listEffects(q.id, "watch-wake")).length, 0);
  } finally {
    proc.reset();
  }
});

test("kg kanban stack link, verdict and status work through the CLI", async () => {
  const projectId = await project();
  const bottom = await ticket(projectId, "CLI bottom", { stage: "review" });
  const top = await ticket(projectId, "CLI top", { stage: "review" });
  const linkedBottom = await execute({ command: "stack", argv: ["link", bottom.id, "--pr", "51", "--base", "origin/main", "--json"], projectId, threadId: null });
  assert.equal(linkedBottom.prNumber, 51);
  assert.equal(linkedBottom.stackBaseBranch, "origin/main");
  const linkedTop = await execute({ command: "stack", argv: ["link", top.id, "--pr", "52", "--parent-ticket", bottom.id, "--json"], projectId, threadId: null });
  assert.equal(linkedTop.stackParentTicketId, bottom.id);
  const rejected = await execute({ command: "stack", argv: ["link", bottom.id, "--pr", "9", "--parent-ticket", top.id, "--json"], projectId, threadId: null }).catch(error => error);
  assert.match(String(rejected), /Stack cycle/);

  proc.reset();
  proc.state.handler = watchGitHandler({ 51: { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }, 52: { state: "OPEN" } });
  try {
    const verdict = await execute({ command: "stack", argv: ["verdict", bottom.id, "pass-notes", "--notes", "ok", "--base", "origin/main", "--head", "HEAD", "--json"], projectId, threadId: null });
    assert.equal(verdict.verdict, "PASS+NOTES");
    assert.equal(verdict.patchId, "ab01");
    const status = await execute({ command: "stack", argv: ["status", "--json"], projectId, threadId: null });
    assert.equal(status.stacks.length, 1);
    assert.deepEqual(status.stacks[0].ticketIds, [bottom.id, top.id]);
    assert.equal(status.stacks[0].ceiling, bottom.id);
    assert.equal(status.stacks[0].prs[0].merged, true);
    assert.equal(status.stacks[0].prs[1].validVerdict, false);
  } finally {
    proc.reset();
  }
});

test("startHandoff fast path keeps sourceThreadIds for reparentLiveChildren and isSourceGuardClear", async () => {
  threads.reset();
  host.reset();
  proc.reset();
  const projectId = await project();
  const t = await ticket(projectId, "Fast path");
  threads.addThread("thr_fast_src", { projectId, status: "idle" });
  threads.addThread("thr_fast_child", { projectId, parentThreadId: "thr_fast_src", status: "idle" });
  await store.attach(t.id, "thr_fast_src");
  const commentId = await store.addComment(t.id, {
    body: "## Handoff\n\n### Goal\nFinish the work\n\n### Verified\nTests pass\n",
    threadId: "thr_fast_src",
  });
  await run("INSERT INTO handoff (ticket_id, persona, prompt, consolidate, status, error, next_thread_id) VALUES (?, NULL, '', 0, 'failed', NULL, NULL)", [t.id]);
  await run(
    "INSERT INTO handoff_source (ticket_id, thread_id, baseline, queued_id, asked_at, comment_id) VALUES (?, ?, 0, NULL, ?, ?)",
    [t.id, "thr_fast_src", Date.now(), commentId],
  );
  threads.state.interactions.set("thr_fast_src", [{ id: "ask_1", title: "Allow?", options: [] }]);
  try {
    const next = await handoff.startHandoff(t.id, { sourceThreadIds: ["thr_fast_src"], persona: null, prompt: "" });
    if (!next || !("id" in next)) assert.fail("expected a successor thread");
    assert.equal(threads.state.reparented.length, 1);
    assert.deepEqual(threads.state.reparented[0], { childId: "thr_fast_child", parentId: next.id });
    const job = await handoffStore.readHandoff(t.id);
    assert.equal(job.status, "failed");
    assert.match(job.error, /Pre-archive guard: Source thr_fast_src has 1 pending interaction/);
    assert.notEqual(threads.state.threads.get("thr_fast_src").archivedAt, 1);
  } finally {
    proc.reset();
  }
});

// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("./store.js");
const gates = await import("./gates.js");
const mode = await import("./mode.js");
const telemetry = await import("./telemetry.js");
const handoff = await import("./handoff.js");
const handoffStore = await import("./store-handoff.js");
const brief = await import("./brief.js");
const format = await import("./format.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const { eventJob } = await import("./test/support/event-job.js");
const proc = await import("./test/support/kagan-process.js");
const { run } = await import("kagan/database");
const panel = await import("./test/support/kagan-panel.js");
const webBoard = await import("./web-board.js");
const { execute } = await import("./cli.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("kg kanban brief returns the full supervisor snapshot and quiet ticks", async () => {
  const projectId = await project();
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: "thr_sup", reason: "triage" });
  await store.setBoardRules(projectId, { wipLimit: 1, handoffWarnRatio: 0.3, handoffTurnEndRatio: 0.55, handoffHardRatio: 0.8 });
  const top = await store.createTicket({ projectId, title: "Top backlog", kind: "task" });
  const active = await store.createTicket({ projectId, title: "Active", kind: "task" });
  await store.moveTicket(active.id, "in-progress");
  await store.moveTicket(active.id, "review");
  await store.moveTicket(active.id, "in-progress", "done", { override: true });
  const second = await store.createTicket({ projectId, title: "Second active", kind: "task" });
  await store.moveTicket(second.id, "in-progress");
  const proposed = await store.createTicket({ projectId, title: "Proposed", kind: "task", proposed: true });
  await store.proposeMove(top.id, "in-progress");
  const threadId = "thr_active_brief";
  threads.addThread(threadId, { projectId, status: "idle", indicator: "needs" });
  await store.attach(active.id, threadId);
  await telemetry.recordUsage(threadId, { used: 5000, size: 10000 });
  await telemetry.recordTurnEvent(threadId, "thread.idle");
  await handoffStore.saveHandoffJob(active.id, { sourceThreadIds: [threadId], prompt: "go" }, "failed", "no reply");
  await store.recordBlocker(second.id, "Same blocker");
  await store.recordBlocker(second.id, "Same blocker");
  await store.recordBlocker(second.id, "Same blocker");

  const snapshot = await execute({ command: "brief", argv: ["--json"], projectId, threadId: null });
  for (const key of ["project", "mode", "modeEpoch", "supervisorThreadId", "rules", "backlogTop", "active", "wip", "pendingConfirmations", "recentStageEvents", "escalations", "warnings", "quiet"]) {
    assert.ok(Object.hasOwn(snapshot, key), `brief has ${key}`);
  }
  assert.equal(snapshot.project, projectId);
  assert.equal(snapshot.mode, "supervised");
  assert.equal(snapshot.modeEpoch, 1);
  assert.equal(snapshot.supervisorThreadId, "thr_sup");
  assert.equal(snapshot.rules.handoffTurnEndRatio, 0.55);
  assert.equal(snapshot.backlogTop[0].id, top.id);
  assert.equal(snapshot.wip.count, 2);
  assert.equal(snapshot.wip.limit, 1);
  assert.equal(snapshot.wip.over, true);
  assert.equal(snapshot.pendingConfirmations.some(item => item.type === "proposal" && item.ticketId === proposed.id), true);
  assert.equal(snapshot.pendingConfirmations.some(item => item.type === "move" && item.ticketId === top.id), true);
  assert.ok(snapshot.recentStageEvents.length > 0);
  assert.equal(snapshot.quiet, false);
  const item = snapshot.active.find(entry => entry.id === active.id);
  assert.ok(item);
  for (const key of ["usedTokens", "contextSize", "contextPct", "idleSeconds", "attention", "fixRounds", "handoffRollovers", "budgetLimited", "blockedReason", "handoffStatus"]) {
    assert.ok(Object.hasOwn(item, key), `active has ${key}`);
  }
  assert.equal(item.usedTokens, 5000);
  assert.equal(item.contextSize, 10000);
  assert.equal(item.contextPct, 50);
  assert.equal(typeof item.idleSeconds, "number");
  assert.equal(item.attention, "Needs you");
  assert.equal(item.handoffStatus, "failed");
  assert.equal(snapshot.warnings.some(text => /over the limit/.test(text)), true);
  for (const escalation of snapshot.escalations) {
    assert.ok(escalation.text.split(/\s+/).length < 100, `escalation under 100 words: ${escalation.text}`);
    assert.match(escalation.text, /Risk:/);
    assert.match(escalation.text, /Evidence:/);
    assert.ok(escalation.pick.length > 0);
  }
  assert.ok(snapshot.escalations.some(item => item.reason === "blocked" && item.number === second.number));
  assert.match(format.formatResult(snapshot, false), /Update · mode supervised/);
  const quiet = await execute({ command: "brief", argv: ["--json"], projectId, threadId: null });
  assert.equal(quiet.quiet, true);
  await store.editTicket(top.id, { title: "Renamed" });
  const changed = await execute({ command: "brief", argv: ["--json"], projectId, threadId: null });
  assert.equal(changed.quiet, false);
  assert.match(format.formatResult(changed, false), /Update · mode supervised/);
});

test("brief warns when a provider compacted context before rollover", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Compacted", kind: "task" });
  await store.moveTicket(ticket.id, "in-progress");
  const threadId = "thr_compacted_brief";
  threads.addThread(threadId, { projectId, status: "active" });
  await store.attach(ticket.id, threadId);
  await telemetry.recordTurnEvent(threadId, "thread.turn.started");
  await telemetry.recordUsage(threadId, { used: 60000, size: 100000 });
  await telemetry.recordUsage(threadId, { used: 4000, size: 100000 });
  const snapshot = await execute({ command: "brief", argv: ["--json"], projectId, threadId: null });
  const item = snapshot.active.find(entry => entry.id === ticket.id);
  assert.equal(item.compactionWarning, "Provider compacted at 60% before rollover");
  assert.equal(snapshot.warnings.some(text => /Provider compacted at 60% before rollover/.test(text)), true);
});

test("brief makes one decision-first escalation under 100 words per problem", () => {
  const text = brief.ketchupEscalation({
    ticket: { id: "tkt_1", number: 4, title: "Long" },
    reason: "budget",
    pick: `Raise or close #4 ${"word ".repeat(80)}`,
    risk: "auto-respawn stays blocked",
    evidence: "used 1000 of 1000 tokens",
  });
  assert.ok(text.text.split(/\s+/).length < 100);
  assert.match(text.text, /^Raise or close #4/);
  assert.match(text.text, /Risk:/);
  assert.match(text.text, /Evidence:/);
});

test("read-only reviewer threads can read, comment and verdict but cannot mutate stages, tickets, rules or mode", async () => {
  const projectId = await project();
  host.state.values.agentMoveToDone = true;
  host.state.values.agentAutoApproveMoves = true;
  const ticket = await store.createTicket({ projectId, title: "Review me", kind: "task", stage: "review" });
  threads.addThread("thr_rev_brief", { projectId, status: "idle" });
  await store.attach(ticket.id, "thr_rev_brief", null, "reviewer");
  threads.addThread("thr_other_brief", { projectId, status: "idle" });
  await store.attach(ticket.id, "thr_other_brief");
  const job = (command, argv) => ({ kind: "cli", command, argv, projectId, threadId: "thr_rev_brief" });
  const show = await execute(job("ticket", ["show", ticket.id, "--json"]));
  assert.equal(show.id, ticket.id);
  const comment = await execute(job("ticket", ["comment", ticket.id, "Looks focused", "--json"]));
  assert.ok(comment);
  const verdict = await execute(job("ticket", ["verdict", ticket.id, "approve", "--note", "ok", "--json"]));
  assert.equal(verdict.verdict, "APPROVE");
  assert.equal(verdict.threadId, "thr_rev_brief");
  await assert.rejects(() => execute(job("move", ["done", ticket.id])), /reviewer thread is read-only/);
  await assert.rejects(() => execute(job("ticket", ["edit", ticket.id, "--title", "No"])), /reviewer thread is read-only/);
  await assert.rejects(() => execute(job("ticket", ["delete", ticket.id])), /reviewer thread is read-only/);
  await assert.rejects(() => execute(job("ticket", ["remove", "thr_other_brief"])), /reviewer thread is read-only/);
  await assert.rejects(() => execute(job("rules", ["--warn-days", "3"])), /reviewer thread is read-only/);
  await assert.rejects(() => execute(job("mode", ["auto"])), /reviewer thread is read-only/);
  const inProgress = await store.createTicket({ projectId, title: "In progress", kind: "task" });
  await store.moveTicket(inProgress.id, "in-progress");
  threads.addThread("thr_rev_inprog", { projectId });
  await store.attach(inProgress.id, "thr_rev_inprog", null, "reviewer");
  await assert.rejects(() => execute({ kind: "cli", command: "move", argv: ["backlog", inProgress.id], projectId, threadId: "thr_rev_inprog" }), /reviewer thread is read-only/);
  const readable = await execute(job("rules", []));
  assert.equal(readable.ageWarnDays, 14);
});

test("a thread started with --role reviewer or personaReview gets the reviewer role", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Start review", kind: "task", stage: "review" });
  const started = await execute({ kind: "cli", command: "ticket", argv: ["start", ticket.id, "--role", "reviewer", "--json"], projectId, threadId: null });
  const created = threads.state.spawned.at(-1).id;
  assert.equal(await store.threadRole(created), "reviewer");
  assert.ok(started.id);
  const dir = await mkdtemp(join(tmpdir(), "kanban-persona-"));
  try {
    await writeFile(join(dir, "reviewer.md"), "# Reviewer\nReview.");
    host.state.values.personasDir = dir;
    host.state.values.personaReview = "reviewer";
    const ticket2 = await store.createTicket({ projectId, title: "Persona review", kind: "task", stage: "review" });
    await execute({ kind: "cli", command: "ticket", argv: ["start", ticket2.id, "--persona", "reviewer", "--json"], projectId, threadId: null });
    const created2 = threads.state.spawned.at(-1).id;
    assert.equal(await store.threadRole(created2), "reviewer");
  } finally {
    host.state.values.personasDir = undefined;
    host.state.values.personaReview = undefined;
    await rm(dir, { recursive: true, force: true });
  }
});

test("ticket brief includes local worktree facts and degrades to null without a worktree", async () => {
  const projectId = await project();
  const ticket = await store.createTicket({ projectId, title: "Worktree brief", kind: "task" });
  const plain = await brief.ticketBrief(projectId, ticket.id);
  assert.equal(plain.worktree, null, "a ticket without a worktree reports null");

  threads.state.environments.set("env_brief_wt", { id: "env_brief_wt", projectId, path: "/tmp/brief-wt", status: "ready", provider: "worktree" });
  await run("UPDATE ticket SET environment_id = 'env_brief_wt' WHERE id = ?", [ticket.id]);
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program !== "git") return { exitCode: 1, stdout: "", stderr: "" };
    const command = args.join(" ");
    if (command === "rev-parse --is-inside-work-tree") return { exitCode: 0, stdout: "true\n", stderr: "" };
    if (command === "branch --show-current") return { exitCode: 0, stdout: "kanban/12-brief\n", stderr: "" };
    if (command === "rev-parse HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
    if (command === "status --porcelain") return { exitCode: 0, stdout: " M brief.js\n", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    const snapshot = await brief.ticketBrief(projectId, ticket.id);
    assert.deepEqual(snapshot.worktree, { path: "/tmp/brief-wt", branch: "kanban/12-brief", headSha: "abc123", dirty: true });
    assert.ok(proc.state.calls.length > 0);
    assert.equal(proc.state.calls.every(call => call.program === "git"), true, "brief worktree lookup only runs local git through kagan/process");
    assert.equal(proc.state.calls.some(call => JSON.stringify(call.args ?? []).includes("gh")), false, "no gh calls are made");

    proc.state.handler = (program, args) => {
      if (program === "git" && args.join(" ") === "status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
      if (program === "git" && args.join(" ") === "rev-parse --is-inside-work-tree") return { exitCode: 0, stdout: "true\n", stderr: "" };
      if (program === "git" && args.join(" ") === "branch --show-current") return { exitCode: 0, stdout: "kanban/12-brief\n", stderr: "" };
      if (program === "git" && args.join(" ") === "rev-parse HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    const clean = await brief.ticketBrief(projectId, ticket.id);
    assert.deepEqual(clean.worktree, { path: "/tmp/brief-wt", branch: "kanban/12-brief", headSha: "abc123", dirty: false });

    proc.state.handler = () => { throw new Error("git missing"); };
    const failed = await brief.ticketBrief(projectId, ticket.id);
    assert.equal(failed.worktree, null, "a failed worktree lookup degrades to null");
  } finally {
    proc.reset();
  }
});

test("panel.closed stops board refreshes until the page asks for state again", async () => {
  const projectId = await project();
  threads.addThread("thr_panel_closed", { projectId, title: "Closed" });
  await store.createTicket({ projectId, title: "Panel", kind: "task" });
  panel.reset();
  await webBoard.handleBoardPage({ type: "boot" });
  await new Promise(resolve => setTimeout(resolve, 0));
  const { handleEvent } = await import("./main.js");
  await handleEvent(eventJob("panel.closed", undefined, { panelId: "board" }));
  threads.state.calls.list = 0;
  webBoard.onStoreChange();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(threads.state.calls.list, 0, "no board refresh after panel.closed");
});

// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const manifest = JSON.parse(await readFile(new URL("./kagan.json", import.meta.url), "utf8"));
const commandProgram = String(manifest.powers.run[0].program);
const store = await import("./store.js");
const handoffStore = await import("./store-handoff.js");
const mode = await import("./mode.js");
const autoMode = await import("./auto-mode.js");
const boardData = await import("./board-data.js");
const threads = await import("./test/support/kagan-threads.js");
const host = await import("./test/support/kagan-host.js");
const panel = await import("./test/support/kagan-panel.js");
const proc = await import("./test/support/kagan-process.js");
const web = await import("./web-board.js");
await store.ready();

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i++) await flush();
}

function seedProject(id = "prj_1") {
  if (!threads.state.projects.some((project) => project.id === id)) {
    threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  }
  return id;
}

test("board boot loads once, sends a compact board and omits hidden projects", async () => {
  const projectId = seedProject();
  const otherId = seedProject("prj_other");
  threads.addThread("thr_boot", { projectId });
  const ticket = await store.createTicket({
    projectId, title: "Boot", kind: "story", threadId: "thr_boot",
    description: "Body\n\n## Acceptance criteria\n\n- [ ] One\n",
  });
  const other = await store.createTicket({ projectId: otherId, title: "Hidden", kind: "task" });
  panel.reset();
  host.reset();
  threads.state.calls.get = 0;
  threads.state.calls.list = 0;
  const response = await web.handleBoardPage({ type: "boot" });
  assert.equal(response.state.data.tickets.some((item) => item.id === other.id), false);
  const found = response.state.data.tickets.find((item) => item.id === ticket.id);
  assert.equal(found.description, undefined);
  assert.deepEqual(found.acceptanceCriteria, { done: 0, total: 1 });
  assert.equal(threads.state.calls.get, 0);
  assert.equal(threads.state.calls.list, 1);
  await settle();
  assert.equal(panel.state.posts.length, 0, "boot answers once without a second state push");
});

test("opening a ticket loads the briefing, and reviews only when asked", async () => {
  const projectId = seedProject();
  threads.addThread("thr_review", { projectId });
  await store.linkRepo(projectId, "owner/name");
  const ticket = await store.createTicket({ projectId, title: "Reviews", kind: "task", threadId: "thr_review" });
  await store.kvSet(`seen:${ticket.id}`, String(Date.now() - 60_000));
  proc.reset();
  proc.state.result = { exitCode: 0, stdout: "[]", stderr: "" };
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  await settle();
  threads.state.calls.changes = 0;
  proc.state.calls.length = 0;
  const opened = await web.handleBoardPage({ type: "action", name: "openTicket", payload: { ticketId: ticket.id } });
  assert.equal(opened.ok, true);
  await settle();
  assert.equal(threads.state.calls.changes, 0, "no change read on open");
  assert.equal(proc.state.calls.length, 0, "no gh read on open");
  await web.handleBoardPage({ type: "action", name: "loadReviews", payload: { ticketId: ticket.id } });
  await settle(8);
  assert.equal(threads.state.calls.changes, 1);
  assert.ok(proc.state.calls.some((call) => call.program === "gh" && call.args[0] === "pr"));
  await web.handleBoardPage({ type: "action", name: "closeTicket", payload: {} });
  await settle();
});

test("a closed panel stops refreshing until the page asks for state again", async () => {
  seedProject();
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  panel.state.fail = true;
  web.onStoreChange();
  await settle(6);
  threads.state.calls.list = 0;
  web.onStoreChange();
  await settle(6);
  assert.equal(threads.state.calls.list, 0, "no board query while the page is gone");
  panel.state.fail = false;
  const response = await web.handleBoardPage({ type: "state" });
  assert.ok(response.state.data);
  await settle();
});

test("a board action answers once without a duplicate push", async () => {
  const projectId = seedProject();
  const otherId = seedProject("prj_toggle");
  await store.createTicket({ projectId: otherId, title: "Toggle", kind: "task" });
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  await settle();
  panel.state.posts.length = 0;
  const response = await web.handleBoardPage({ type: "action", name: "toggleShown", payload: { projectId: otherId } });
  assert.equal(response.ok, true);
  await settle();
  assert.equal(panel.state.posts.length, 0);
  await web.handleBoardPage({ type: "action", name: "toggleShown", payload: { projectId: otherId } });
  await settle();
  void projectId;
});

test("an action error survives a state refresh and clears only on dismiss or the next action", async () => {
  const projectId = seedProject();
  threads.addThread("thr_keep_error", { projectId, title: "Linked" });
  const ticket = await store.createTicket({ projectId, title: "Keep error", kind: "task", threadId: "thr_keep_error" });
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  await settle();
  threads.state.readError = new Error("database locked");
  let failed;
  try {
    failed = await web.handleBoardPage({ type: "action", name: "finishMove", payload: { id: ticket.id, stage: "done", resolution: "wont-do" } });
  } finally {
    threads.state.readError = null;
  }
  assert.equal(failed.ok, false);
  assert.match(failed.error, /database locked/);
  const refreshed = await web.handleBoardPage({ type: "state" });
  assert.match(refreshed.state.error, /database locked/, "a clean refresh does not hide the action error");
  const dismissed = await web.handleBoardPage({ type: "action", name: "dismissError", payload: {} });
  assert.equal(dismissed.state.error, "");
  const clean = await web.handleBoardPage({ type: "state" });
  assert.equal(clean.state.error, "");
});

test("a failed thread list shows its error and keeps the board", async () => {
  const projectId = seedProject();
  threads.addThread("thr_list_fail", { projectId, title: "Linked" });
  const ticket = await store.createTicket({ projectId, title: "Keep board", kind: "task", threadId: "thr_list_fail" });
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  threads.state.listError = new Error("host is down");
  let failed;
  try {
    failed = await web.handleBoardPage({ type: "state" });
  } finally {
    threads.state.listError = null;
  }
  assert.match(failed.state.error, /host is down/);
  assert.equal(failed.state.data.tickets.find((item) => item.id === ticket.id).threads.length, 1, "the ticket keeps its thread");
  assert.equal((await web.handleBoardPage({ type: "state" })).state.error, "");
});

test("a board opened again does not show an old action error", async () => {
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "openTicket", payload: {} });
  assert.match((await web.handleBoardPage({ type: "state" })).state.error, /Name a ticket/);
  await web.handleBoardPage({ type: "action", name: "openThread", payload: { threadId: "thr_any" } });
  assert.equal((await web.handleBoardPage({ type: "state" })).state.error, "", "the next action clears it");
  await web.handleBoardPage({ type: "action", name: "openTicket", payload: {} });
  await web.handleBoardPage({ type: "boot" });
  assert.equal((await web.handleBoardPage({ type: "state" })).state.error, "");
});

test("a waiting title is added to its own project and leaves the last error on screen", async () => {
  const projectId = seedProject();
  const otherId = seedProject("prj_other");
  await web.handleBoardPage({ type: "boot" });
  const act = (name, payload) => web.handleBoardPage({ type: "action", name, payload });
  await act("selectProject", { projectId: otherId });
  const failed = await act("acceptTicket", { ticketId: "tkt_missing", id: "tkt_missing" });
  assert.equal(failed.ok, false);
  const waited = await act("createTicket", { title: "Waited", projectId, waited: true });
  assert.equal(waited.ok, true);
  assert.equal(waited.state.error, failed.error);
  assert.equal((await boardData.board([projectId], { compact: true })).tickets.some((ticket) => ticket.title === "Waited"), true);
  const direct = await act("createTicket", { title: "Direct", projectId: otherId, waited: false });
  assert.equal(direct.state.error, "");
});

test("orchestrator state exposes mode, supervisor and recent messages, and sends chat messages", async () => {
  const projectId = seedProject("prj_orch");
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  threads.addThread("thr_orch", { projectId, title: "Orchestrator", status: "idle" });
  threads.addEvent("thr_orch", { type: "message", data: { role: "user", text: "Check the board", messageId: "u1" }, at: 1000 });
  threads.addEvent("thr_orch", { type: "message", data: { role: "agent", text: "All ", messageId: "a1" }, at: 2000 });
  threads.addEvent("thr_orch", { type: "message", data: { role: "agent", text: "good", messageId: "a1" }, at: 3000 });
  const set = await web.handleBoardPage({ type: "action", name: "setMode", payload: { projectId, mode: "supervised" } });
  assert.equal(set.ok, true);
  assert.equal(set.state.orchestrator.mode, "supervised");
  const attached = await web.handleBoardPage({ type: "action", name: "attachSupervisor", payload: { projectId, threadId: "thr_orch" } });
  assert.equal(attached.ok, true);
  assert.equal(attached.state.orchestrator.supervisorThreadId, "thr_orch");
  assert.equal(attached.state.orchestrator.supervisor.title, "Orchestrator");
  assert.equal(attached.state.orchestrator.supervisorState, "idle");
  assert.deepEqual(attached.state.orchestrator.messages.map((message) => [message.role, message.text]), [
    ["user", "Check the board"],
    ["assistant", "All good"],
  ]);
  const sent = await web.handleBoardPage({ type: "action", name: "sendOrchestrator", payload: { projectId, message: "Next thing" } });
  assert.equal(sent.ok, true);
  assert.deepEqual(threads.state.sent.at(-1), { id: "thr_orch", text: "Next thing" });
  const detached = await web.handleBoardPage({ type: "action", name: "attachSupervisor", payload: { projectId, threadId: null } });
  assert.equal(detached.ok, true);
  assert.equal(detached.state.orchestrator.supervisorThreadId, null);
  assert.equal(detached.state.orchestrator.supervisorState, "stopped");
});

test("starting an orchestrator spawns a project thread and attaches it", async () => {
  const projectId = seedProject("prj_orch_start");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const before = threads.state.spawned.length;
  const started = await web.handleBoardPage({ type: "action", name: "startOrchestrator", payload: { projectId } });
  assert.equal(started.ok, true);
  assert.equal(threads.state.spawned.length, before + 1);
  const spawned = threads.state.spawned.at(-1);
  assert.equal(spawned.options.projectId, projectId);
  assert.equal(spawned.options.program, host.state.values.defaultProgram);
  assert.equal(spawned.options.environment.kind, "project-default");
  assert.equal(started.state.orchestrator.supervisorThreadId, spawned.id);
  assert.equal(started.state.orchestrator.supervisor.title, "Project orchestrator");
});

test("a send with no orchestrator thread fails inline without taking over the board error banner", async () => {
  const projectId = seedProject("prj_orch_error");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const failed = await web.handleBoardPage({ type: "action", name: "sendOrchestrator", payload: { projectId, message: "Hello" } });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Attach or start an orchestrator thread first/);
  assert.equal(failed.state.error, "");
});

test("finishMove returns structured gate results and keeps a gate refusal inline", async () => {
  const projectId = seedProject("prj_gate_block");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const ticket = await store.createTicket({ projectId, title: "Needs criteria", kind: "story", description: "" });
  const result = await web.handleBoardPage({ type: "action", name: "finishMove", payload: { id: ticket.id, stage: "in-progress" } });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(result.state.error, "");
  assert.deepEqual(result.gates.map((check) => [check.gate, check.status]), [["ticket-shape", "fail"]]);
  assert.match(result.gates[0].detail, /Acceptance criteria/);
  assert.equal(result.state.data.tickets.find((item) => item.id === ticket.id).stage, "backlog");
});

test("board attach and createThreadTicket apply safe mode=auto in an auto-mode project", async (t) => {
  t.after(() => autoMode.resetAutoMode());
  autoMode.resetAutoMode();
  threads.state.optionCalls.length = 0;
  const projectId = seedProject("prj_board_auto");
  await mode.setMode(projectId, { mode: "auto", actorThreadId: null });
  threads.addThread("thr_board_attach", { projectId, title: "Attach via board" });
  threads.addThread("thr_board_ticket", { projectId, title: "Thread ticket" });
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  await settle();
  const ticket = await store.createTicket({ projectId, title: "Board attach auto", kind: "task" });
  const attached = await web.handleBoardPage({ type: "action", name: "attach", payload: { ticketId: ticket.id, threadId: "thr_board_attach" } });
  assert.equal(attached.ok, true);
  assert.deepEqual(threads.state.optionCalls, [{ id: "thr_board_attach", key: "mode", value: "auto" }]);
  await settle();
  const created = await web.handleBoardPage({ type: "action", name: "createThreadTicket", payload: { threadId: "thr_board_ticket" } });
  assert.equal(created.ok, true);
  assert.deepEqual(threads.state.optionCalls, [
    { id: "thr_board_attach", key: "mode", value: "auto" },
    { id: "thr_board_ticket", key: "mode", value: "auto" },
  ]);
});

test("finishMove runs a command gate once and returns each pass from the move endpoint", async () => {
  const projectId = seedProject("prj_gate_pass");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const ticket = await store.createTicket({ projectId, title: "Command gate", kind: "task" });
  await store.setBoardRules(projectId, { gates: { "backlog->in-progress": [{ type: "command", program: commandProgram, args: ["--ok"] }] } });
  proc.reset();
  proc.state.handler = (program, args) => {
    if (program === commandProgram && args.join(" ") === "--ok") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  try {
    const result = await web.handleBoardPage({ type: "action", name: "finishMove", payload: { id: ticket.id, stage: "in-progress" } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.gates.map((check) => [check.gate, check.status]), [["command", "pass"]]);
    assert.match(result.gates[0].detail, /exited 0/);
    assert.equal(typeof result.gates[0].durationMs, "number");
    assert.equal(proc.state.calls.filter((call) => call.program === commandProgram && call.args.join(" ") === "--ok").length, 1);
    assert.equal(result.state.data.tickets.find((item) => item.id === ticket.id).stage, "in-progress");
  } finally {
    proc.reset();
  }
});

test("a pending handoff move leaves the retired stage's threads live for the handoff", async () => {
  const projectId = seedProject("prj_handoff_move");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const cases = [
    { from: "in-progress", to: "review", role: "writer" },
    { from: "review", to: "in-progress", role: "reviewer" },
  ];
  for (const [index, entry] of cases.entries()) {
    const ticket = await store.createTicket({ projectId, title: `Handoff move ${index}`, kind: "task", stage: entry.from });
    const threadId = `thr_handoff_move_${index}`;
    threads.addThread(threadId, { projectId, title: threadId });
    await store.attach(ticket.id, threadId, null, entry.role);
    const result = await web.handleBoardPage({
      type: "action",
      name: "startHandoff",
      payload: {
        ticketId: ticket.id,
        pendingMove: { id: ticket.id, stage: entry.to },
        sourceThreadIds: [threadId],
        persona: null,
        prompt: "Go",
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal((await store.ticketRow(ticket.id)).stage, entry.to);
    assert.equal(threads.state.threads.get(threadId).archivedAt, null, `${entry.from}->${entry.to} keeps the ${entry.role} live`);
    assert.equal((await handoffStore.readHandoff(ticket.id))?.status, "collecting");
  }
});

test("a live CLI move streams running and passed transitions, refreshes the board and clears after two seconds", async () => {
  const projectId = seedProject("prj_live_stream");
  panel.reset();
  host.reset();
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: "thr_sup_live" });
  const ticket = await store.createTicket({ projectId, title: "Live stream", kind: "task", stage: "in-progress" });
  await store.setBoardRules(projectId, { gates: { "in-progress->review": [] } });
  panel.reset();
  const changes = await import("./ticket-changes.js");
  const events = [];
  const off = changes.onTransition((event) => { if (event.ticketId === ticket.id) events.push(event); });
  let moved;
  try {
    const moving = store.moveTicket(ticket.id, "review", "done", { actorThreadId: "thr_sup_live" });
    await settle(2);
    moved = await moving;
    await settle(8);
  } finally {
    off();
  }
  assert.equal(moved.stage, "review");
  assert.ok(events.some((event) => event.stage === "running"));
  const passed = events.filter((event) => event.stage === "passed").at(-1);
  assert.ok(passed);
  assert.equal(passed.actor, "supervisor");
  assert.equal(passed.from, "in-progress");
  assert.equal(passed.to, "review");
  assert.equal(passed.error, "");
  assert.ok(passed.updatedAt >= passed.startedAt);
  const states = panel.state.posts.map((post) => post.message?.state).filter(Boolean);
  assert.ok(states.some((state) => state.transitions?.[ticket.id]?.stage === "running"), "a running transition is pushed immediately");
  assert.ok(states.some((state) => state.transitions?.[ticket.id]?.stage === "passed"), "a passed transition is pushed immediately");
  assert.ok(states.some((state) => state.data?.tickets?.some((item) => item.id === ticket.id && item.stage === "review")), "the moved board state is pushed");
  const passedState = states.find((state) => state.transitions?.[ticket.id]?.stage === "passed" && state.data?.tickets?.some((item) => item.id === ticket.id && item.stage === "review"));
  assert.ok(passedState, "the card moves with the passed transition in the same state push");
  const stalePassed = states.filter((state) => state.transitions?.[ticket.id]?.stage === "passed" && !state.data?.tickets?.some((item) => item.id === ticket.id && item.stage === "review"));
  assert.deepEqual(stalePassed, [], "a passed transition is never pushed against the old board data");

  await new Promise((resolve) => setTimeout(resolve, 2150));
  await settle(4);
  const latest = panel.state.posts.at(-1)?.message?.state ?? (await web.handleBoardPage({ type: "state" })).state;
  assert.equal(latest.transitions?.[ticket.id], undefined, "a passed transition clears itself after about two seconds");
});

test("a blocked CLI move keeps its failing check pinned until dismissed and a new move supersedes it", async () => {
  const projectId = seedProject("prj_live_blocked");
  panel.reset();
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const ticket = await store.createTicket({ projectId, title: "Blocked stream", kind: "story", description: "" });
  panel.reset();
  await assert.rejects(() => store.moveTicket(ticket.id, "in-progress"), /Acceptance criteria/);
  await settle(8);
  const blockedState = panel.state.posts.map((post) => post.message?.state).find((state) => state?.transitions?.[ticket.id]?.stage === "blocked");
  assert.ok(blockedState, "the blocked transition is pushed");
  const blocked = blockedState.transitions[ticket.id];
  assert.equal(blocked.actor, "you");
  assert.equal(blocked.checks[0].status, "fail");
  assert.match(blocked.checks[0].detail, /Acceptance criteria/);
  assert.match(blocked.error, /Acceptance criteria/);
  assert.equal(typeof blocked.checks[0].durationMs, "number");

  await new Promise((resolve) => setTimeout(resolve, 60));
  const kept = await web.handleBoardPage({ type: "state" });
  assert.equal(kept.state.transitions?.[ticket.id]?.stage, "blocked", "a blocked transition stays pinned without a timer");

  const dismissed = await web.handleBoardPage({ type: "action", name: "dismissTransition", payload: { ticketId: ticket.id } });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.state.transitions?.[ticket.id], undefined);

  await assert.rejects(() => store.moveTicket(ticket.id, "in-progress"), /Acceptance criteria/);
  await settle(6);
  await store.editTicket(ticket.id, { description: "## Acceptance criteria\n\n- [ ] One\n" });
  const superseded = await web.handleBoardPage({ type: "action", name: "finishMove", payload: { id: ticket.id, stage: "in-progress" } });
  assert.equal(superseded.ok, true);
  assert.equal(superseded.state.data.tickets.find((item) => item.id === ticket.id).stage, "in-progress");
  const live = await web.handleBoardPage({ type: "state" });
  assert.notEqual(live.state.transitions?.[ticket.id]?.stage, "blocked", "a new move supersedes the pinned block");
});

test("finishMove exposes the blocked transition state and failing witness on the board snapshot", async () => {
  const projectId = seedProject("prj_finish_blocked");
  await web.handleBoardPage({ type: "boot" });
  await web.handleBoardPage({ type: "action", name: "selectProject", payload: { projectId } });
  const ticket = await store.createTicket({ projectId, title: "Finish blocked", kind: "story", description: "" });
  const result = await web.handleBoardPage({ type: "action", name: "finishMove", payload: { id: ticket.id, stage: "in-progress" } });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(result.state.transitions?.[ticket.id]?.stage, "blocked");
  assert.equal(result.state.transitions[ticket.id].checks[0].status, "fail");
  assert.match(result.state.transitions[ticket.id].checks[0].detail, /Acceptance criteria/);
});

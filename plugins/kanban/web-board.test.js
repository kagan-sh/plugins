// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("./store.js");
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

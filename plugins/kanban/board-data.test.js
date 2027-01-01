// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("./store.js");
const boardData = await import("./board-data.js");
const threads = await import("./test/support/kagan-threads.js");
await store.ready();

async function project() {
  const id = `prj_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id, kind: "project", name: id, path: `/tmp/${id}`, sort: 1 });
  return id;
}

test("the board carries both sides of a block, the parent link and loose threads", async () => {
  const projectId = await project();
  const parent = await store.createTicket({ projectId, title: "Parent", kind: "task" });
  const child = await store.createTicket({ projectId, title: "Child", kind: "task", parentId: parent.id });
  const blocker = await store.createTicket({ projectId, title: "Blocker", kind: "task" });
  await store.blockTicket(child.id, blocker.id);
  threads.addThread("thr_loose", { projectId, title: "Loose" });
  const board = await boardData.board([projectId]);
  const byId = new Map(board.tickets.map(ticket => [ticket.id, ticket]));
  assert.equal(byId.get(child.id).parentId, parent.id);
  assert.deepEqual(byId.get(child.id).blockedBy.map(ref => ref.number), [blocker.number]);
  assert.deepEqual(byId.get(blocker.id).blocks.map(ref => ref.number), [child.number]);
  assert.deepEqual(board.loose.map(thread => thread.id), ["thr_loose"]);
});

test("detail adds comments, criteria, rank, stage history and handoff sources", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Detail", kind: "story", description: "## Acceptance criteria\n\n- [x] One\n- [ ] Two\n" });
  threads.addThread("thr_d", { projectId });
  await store.attach(t.id, "thr_d");
  await store.addComment(t.id, { body: "Note" });
  const detail = await boardData.detail(t.id);
  assert.deepEqual(detail.acceptanceCriteria, { done: 1, total: 2 });
  assert.deepEqual(detail.backlogRank, { position: 1, of: 1 });
  assert.equal(detail.comments[0].body, "Note");
  assert.equal(detail.handoffSources[0].id, "thr_d");
  assert.equal(detail.stageHistory[0].stage, "backlog");
  assert.equal(detail.startProblem, null);
});

test("a ticket with no kind or task is never held in Backlog", async () => {
  const projectId = await project();
  const task = await store.createTicket({ projectId, title: "Task", kind: "task" });
  const none = await store.createTicket({ projectId, title: "Imported", kind: null });
  assert.equal((await boardData.detail(task.id)).startProblem, null);
  assert.equal((await boardData.detail(none.id)).startProblem, null);
  assert.equal((await boardData.detail(none.id)).titleWarning, null);
});

test("the orchestrator view folds thought and tool events into typed chat items", async () => {
  const projectId = await project();
  const mode = await import("./mode.js");
  threads.addThread("thr_orch_items", { projectId, title: "Orchestrator" });
  await mode.setMode(projectId, { mode: "supervised", supervisorThreadId: "thr_orch_items" });
  threads.addEvent("thr_orch_items", { type: "message", data: { role: "user", text: "Check", messageId: "u1" }, at: 10 });
  threads.addEvent("thr_orch_items", { type: "thought", data: { text: "Think ", messageId: "th1" }, at: 20 });
  threads.addEvent("thr_orch_items", { type: "thought", data: { text: "more", messageId: "th1" }, at: 30 });
  threads.addEvent("thr_orch_items", { type: "tool", data: { id: "tool_1", title: "read board", status: "running" }, at: 40 });
  const view = await boardData.orchestrator(projectId, {});
  assert.deepEqual(view.items.map((item) => item.kind), ["message", "thought", "tool"]);
  assert.equal(view.items[1].text, "Think more");
  assert.equal(view.items[2].title, "read board");
  assert.equal(view.items[2].status, "running");
  assert.deepEqual(view.messages.map((message) => [message.role, message.text]), [["user", "Check"]]);
});

test("the board and one ticket's detail do not read each linked thread one by one", async () => {
  const projectId = await project();
  for (let i = 1; i <= 4; i++) {
    threads.addThread(`thr_fast_${i}`, { projectId });
    await store.createTicket({ projectId, title: `Fast ${i}`, kind: "task", threadId: `thr_fast_${i}` });
  }
  threads.state.calls.get = 0;
  threads.state.calls.list = 0;
  const board = await boardData.board([projectId]);
  assert.equal(board.tickets.length, 4);
  assert.equal(threads.state.calls.get, 0);
  assert.equal(threads.state.calls.list, 1);
  threads.state.calls.get = 0;
  threads.state.calls.list = 0;
  const detail = await boardData.detail(board.tickets[0].id);
  assert.equal(detail.threads.length, 1);
  assert.equal(threads.state.calls.get, 0);
  assert.equal(threads.state.calls.list, 1);
});

test("a compact board omits descriptions and carries the card's criteria and preview", async () => {
  const projectId = await project();
  const story = await store.createTicket({ projectId, title: "Story", kind: "story", description: "Intro\n\n## Acceptance criteria\n\n- [x] One\n- [ ] Two\n" });
  const proposed = await store.createTicket({ projectId, title: "Proposal", kind: "task", description: "A short preview", proposed: true });
  const board = await boardData.board([projectId], { compact: true });
  /** @type {Map<string, any>} */
  const byId = new Map(board.tickets.map(ticket => [ticket.id, ticket]));
  assert.equal(byId.get(story.id).description, undefined);
  assert.deepEqual(byId.get(story.id).acceptanceCriteria, { done: 1, total: 2 });
  assert.equal(byId.get(proposed.id).preview, "A short preview");
  const full = await boardData.board([projectId]);
  assert.match(/** @type {any} */ (full.tickets.find(ticket => ticket.id === story.id)).description, /Acceptance criteria/);
});

test("compact board pushes start facts and archived Done marks without loading archived threads", async () => {
  const projectId = await project();
  const story = await store.createTicket({ projectId, title: "Story", kind: "story", description: "## Acceptance criteria\n\n- [x] One\n- [ ] Two\n" });
  const gated = await store.createTicket({ projectId, title: "Gated", kind: "story", description: "" });
  const bug = await store.createTicket({ projectId, title: "Bug", kind: "bug", description: "## Steps to reproduce\nDo it\n\n## Expected\nWorks\n\n## Actual\nFails\n" });
  const done = await store.createTicket({ projectId, title: "Done", kind: "task" });
  threads.addThread("thr_done_archived", { projectId, title: "Archived work" });
  await store.attach(done.id, "thr_done_archived");
  await store.moveTicket(done.id, "done", "wont-do");
  threads.state.calls.get = 0;
  threads.state.calls.list = 0;
  threads.state.listOptions.length = 0;
  const board = await boardData.board([projectId], { compact: true });
  /** @type {Map<string, any>} */
  const byId = new Map(board.tickets.map(ticket => [ticket.id, ticket]));
  assert.equal(byId.get(story.id).description, undefined);
  assert.equal(byId.get(story.id).startProblem, null);
  assert.match(byId.get(gated.id).startProblem, /Acceptance criteria/);
  assert.equal(byId.get(bug.id).startProblem, null);
  assert.deepEqual(byId.get(done.id).archivedByDone.map(thread => thread.id), ["thr_done_archived"]);
  assert.equal(threads.state.calls.get, 0, "a compact board does not read archived threads");
  assert.ok(threads.state.listOptions.every(options => options.archived === false));
  assert.equal(threads.state.calls.list, 1);

  const detail = await boardData.detail(done.id);
  assert.equal(detail.archivedByDone[0].title, "Archived work");
  assert.ok(threads.state.listOptions.every(options => options.archived === false));
});

test("a linked thread moved to another project is read by id and shown", async () => {
  const { planMove } = await import("./model.js");
  const one = await project();
  const two = await project();
  const t = await store.createTicket({ projectId: one, title: "Moved", kind: "task" });
  await store.moveTicket(t.id, "in-progress");
  await store.moveTicket(t.id, "review");
  threads.addThread("thr_moved_project", { projectId: one, title: "Moved thread", status: "active" });
  await store.attach(t.id, "thr_moved_project");
  threads.state.threads.get("thr_moved_project").projectId = two;
  const board = await boardData.board([one], { compact: true });
  const found = board.tickets.find((ticket) => ticket.id === t.id);
  assert.deepEqual(found.threads.map((thread) => thread.id), ["thr_moved_project"]);
  assert.equal(found.threadsUnknown, false);
  assert.equal(board.loose.some((thread) => thread.id === "thr_moved_project"), false);
  assert.equal(planMove(found, "done").action, "confirm-done");
  const detail = await boardData.detail(t.id);
  assert.deepEqual(detail.threads.map((thread) => thread.id), ["thr_moved_project"]);
});

test("a failed thread lookup is unknown, not gone, and Done asks", async () => {
  const { planMove } = await import("./model.js");
  const one = await project();
  const two = await project();
  const t = await store.createTicket({ projectId: one, title: "Unknown", kind: "task" });
  await store.moveTicket(t.id, "in-progress");
  await store.moveTicket(t.id, "review");
  threads.addThread("thr_unknown_project", { projectId: one, title: "Unknown thread", status: "active" });
  await store.attach(t.id, "thr_unknown_project");
  threads.state.threads.get("thr_unknown_project").projectId = two;
  threads.state.readError = new Error("database locked");
  try {
    const board = await boardData.board([one], { compact: true });
    const found = board.tickets.find((ticket) => ticket.id === t.id);
    assert.deepEqual(found.threads, []);
    assert.equal(found.threadsUnknown, true);
    assert.equal(planMove(found, "done").action, "confirm-done");
    const detail = await boardData.detail(t.id);
    assert.equal(detail.threadsUnknown, true);
  } finally {
    threads.state.readError = null;
  }
});

test("a thread kagan says is gone counts as gone", async () => {
  const { planMove } = await import("./model.js");
  const one = await project();
  const t = await store.createTicket({ projectId: one, title: "Gone", kind: "task" });
  await store.moveTicket(t.id, "in-progress");
  await store.moveTicket(t.id, "review");
  threads.addThread("thr_gone", { projectId: one });
  await store.attach(t.id, "thr_gone");
  await threads.remove("thr_gone");
  const board = await boardData.board([one], { compact: true });
  const found = board.tickets.find((ticket) => ticket.id === t.id);
  assert.deepEqual(found.threads, []);
  assert.equal(found.threadsUnknown, false);
  assert.equal(planMove(found, "done").action, "move");
});

test("description facts are parsed once, re-read only when the text or revision changed, and dropped when gone", async () => {
  const { factCache } = await import("./ticket-facts.js");
  const { run } = await import("kagan/database");
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Facts", kind: "story", description: "## Acceptance criteria\n\n- [ ] One\n" });
  await boardData.board([projectId], { compact: true });
  const first = factCache.get(t.id);
  assert.ok(first);
  await boardData.board([projectId], { compact: true });
  assert.equal(factCache.get(t.id), first, "an unchanged ticket keeps its parsed facts");
  await run("UPDATE ticket SET description = ? WHERE id = ?", ["## Acceptance criteria\n\n- [x] One\n- [ ] Two\n", t.id]);
  const changed = await boardData.board([projectId], { compact: true });
  assert.notEqual(factCache.get(t.id), first, "a text change with the same revision parses again");
  assert.deepEqual(/** @type {any} */ (changed.tickets.find((ticket) => ticket.id === t.id)).acceptanceCriteria, { done: 1, total: 2 });
  await run("DELETE FROM ticket WHERE id = ?", [t.id]);
  await boardData.board([projectId], { compact: true });
  assert.equal(factCache.has(t.id), false, "facts of a ticket that is gone are dropped");
});

test("a non-backlog bug does not parse its Backlog start facts", async () => {
  const { factCache } = await import("./ticket-facts.js");
  const projectId = await project();
  const bug = await store.createTicket({ projectId, title: "Review bug", kind: "bug", stage: "review", description: "## Steps to reproduce\nDo it\n\n## Expected\nWorks\n\n## Actual\nFails\n" });
  await boardData.board([projectId], { compact: true });
  const entry = factCache.get(bug.id);
  assert.equal(entry.bugParsed, false);
  await store.moveTicket(bug.id, "in-progress");
  await store.moveTicket(bug.id, "backlog");
  await boardData.board([projectId], { compact: true });
  assert.equal(factCache.get(bug.id).bugParsed, true);
});

test("a board yields with a timer before a slice grows past its budget", async () => {
  const projectId = await project();
  await store.createTicket({ projectId, title: "First", kind: "task" });
  await store.createTicket({ projectId, title: "Second", kind: "task" });
  await store.createTicket({ projectId, title: "Third", kind: "task" });
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  let clock = 0;
  let yields = 0;
  Date.now = () => { clock += 20; return clock; };
  /** @type {any} */ (globalThis).setTimeout = (fn) => { yields += 1; fn(); return 0; };
  try {
    const board = await boardData.board([projectId], { compact: true });
    assert.equal(board.tickets.length, 3);
    assert.equal(yields, 3, "a yield before each later ticket, and one before the links");
  } finally {
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a compact board does not read transition-archived threads on refresh, even after Done", async () => {
  const projectId = await project();
  const t = await store.createTicket({ projectId, title: "Transition archive", kind: "task", stage: "in-progress" });
  threads.addThread("thr_transition_archived", { projectId, title: "Retired writer" });
  await store.attach(t.id, "thr_transition_archived", null, "writer");
  await store.moveTicket(t.id, "review");
  assert.equal(threads.state.threads.get("thr_transition_archived").archivedAt, 1);
  threads.state.calls.get = 0;
  threads.state.calls.list = 0;
  const first = await boardData.board([projectId], { compact: true });
  assert.equal(first.tickets.find((ticket) => ticket.id === t.id).archivedByDone.length, 0);
  assert.equal(threads.state.calls.get, 0, "transition archives are not read on a compact refresh");
  await boardData.board([projectId], { compact: true });
  assert.equal(threads.state.calls.get, 0, "later refreshes do not read them either");
  await store.moveTicket(t.id, "done", "wont-do");
  threads.state.calls.get = 0;
  await boardData.board([projectId], { compact: true });
  assert.equal(threads.state.calls.get, 0, "an archived thread is not read again after Done");
});

test("board and detail seed and expose true turn busy state for active ACP threads", async () => {
  const busy = await import("./busy.js");
  const projectId = await project();
  const idleTicket = await store.createTicket({ projectId, title: "Alive idle ACP", kind: "task" });
  const workingTicket = await store.createTicket({ projectId, title: "Mid-turn ACP", kind: "task" });
  threads.addThread("thr_acp_idle", { projectId, title: "Idle ACP", status: "active" });
  threads.addEvent("thr_acp_idle", { type: "turn.started" });
  threads.addEvent("thr_acp_idle", { type: "turn.ended" });
  threads.addThread("thr_acp_busy", { projectId, title: "Busy ACP", status: "active" });
  threads.addEvent("thr_acp_busy", { type: "turn.started" });
  await store.attach(idleTicket.id, "thr_acp_idle");
  await store.attach(workingTicket.id, "thr_acp_busy");

  const compact = await boardData.board([projectId], { compact: true });
  const compactIdle = compact.tickets.find((item) => item.id === idleTicket.id)?.threads[0];
  const compactBusy = compact.tickets.find((item) => item.id === workingTicket.id)?.threads[0];
  assert.equal(compactIdle?.status, "active");
  assert.equal(compactIdle?.busy, false, "an active thread whose turn ended is not busy");
  assert.equal(compactBusy?.status, "active");
  assert.equal(compactBusy?.busy, true, "an active thread mid-turn is busy");

  const detailIdle = await boardData.detail(idleTicket.id);
  assert.equal(detailIdle.threads[0]?.busy, false);

  // Live turn events update busy immediately on subsequent board reads.
  busy.record("thread.turn.ended", "thr_acp_busy");
  const afterEnd = await boardData.board([projectId], { compact: true });
  assert.equal(afterEnd.tickets.find((item) => item.id === workingTicket.id)?.threads[0]?.busy, false);
});

test("board exposes compact PR status and detail exposes full CI check items without blocking", async (t) => {
  const github = await import("./github.js");
  const processHost = await import("./test/support/kagan-process.js");
  const { run } = await import("kagan/database");
  const projectId = await project();
  await store.linkRepo(projectId, "kagan-sh/plugins");
  const ticketWithPr = await store.createTicket({ projectId, title: "CI bar", kind: "task", stage: "in-progress" });
  const ticketByBranch = await store.createTicket({ projectId, title: "Branch match", kind: "task", stage: "review" });
  await run("UPDATE ticket SET pr_number = ? WHERE id = ?", [465, ticketWithPr.id]);

  t.after(() => {
    github.clearProjectPullCache(projectId);
    processHost.state.handler = null;
  });

  processHost.state.handler = () => ({
    exitCode: 0,
    stdout: JSON.stringify([
      {
        number: 465,
        title: "Show PR CI progress",
        url: "https://github.com/kagan-sh/plugins/pull/465",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/ci-progress",
        body: "",
        updatedAt: "2027-01-01T12:00:00Z",
        mergedAt: null,
        reviewDecision: "",
        statusCheckRollup: [
          { name: "typecheck", conclusion: "SUCCESS" },
          { name: "lint", conclusion: "FAILURE" },
          { name: "e2e", status: "IN_PROGRESS", conclusion: "" },
        ],
      },
      {
        number: 466,
        title: "Clean branch PR",
        url: "https://github.com/kagan-sh/plugins/pull/466",
        state: "OPEN",
        isDraft: true,
        headRefName: `kanban/${ticketByBranch.number}`,
        body: "",
        updatedAt: "2027-01-01T12:05:00Z",
        mergedAt: null,
        reviewDecision: "",
        statusCheckRollup: [
          { name: "unit", conclusion: "SUCCESS" },
          { name: "build", conclusion: "SUCCESS" },
        ],
      },
    ]),
    stderr: "",
  });

  // Prime cache via background refresh, then verify compact board() vs full detail().
  await github.refreshProjectPulls(projectId, ["kagan-sh/plugins"], { pendingRefreshMs: 60_000 });
  const compact = await boardData.board([projectId], { compact: true });
  /** @type {any} */
  const card1 = compact.tickets.find((item) => item.id === ticketWithPr.id);
  /** @type {any} */
  const card2 = compact.tickets.find((item) => item.id === ticketByBranch.id);
  assert.equal(card1.pr?.number, 465);
  assert.equal(card1.pr?.url, "https://github.com/kagan-sh/plugins/pull/465");
  assert.equal(card1.pr?.checks.total, 3);
  assert.equal(card1.pr?.checks.passed, 1);
  assert.equal(card1.pr?.checks.failed, 1);
  assert.equal(card1.pr?.checks.pending, 1);
  assert.deepEqual(card1.pr?.checks.failedNames, ["lint"]);
  assert.deepEqual(card1.pr?.checks.pendingNames, ["e2e"]);
  assert.equal(card1.pr?.checks.items, undefined, "compact board omits full check items list");

  assert.equal(card2.pr?.number, 466);
  assert.equal(card2.pr?.isDraft, true);
  assert.equal(card2.pr?.checks.passed, 2);

  const det = await boardData.detail(ticketWithPr.id);
  assert.equal(det.pr?.number, 465);
  assert.deepEqual(det.pr?.checks.items, [
    { name: "typecheck", state: "passed" },
    { name: "lint", state: "failed" },
    { name: "e2e", state: "pending" },
  ]);

  // Unlinking the last repo clears the project's PR cache and cancels its polling timer.
  assert.equal(github.projectPullState(projectId).cached, true);
  assert.equal(github.projectPullState(projectId).hasTimer, true);
  await store.unlinkRepo(projectId, "kagan-sh/plugins");
  const afterUnlink = await boardData.board([projectId], { compact: true });
  assert.equal(github.projectPullState(projectId).cached, false, "last repo unlink evicts PR cache");
  assert.equal(github.projectPullState(projectId).hasTimer, false, "last repo unlink cancels PR polling timer");
  assert.equal(/** @type {any} */ (afterUnlink.tickets.find((item) => item.id === ticketWithPr.id)).pr, null);
  const detAfterUnlink = await boardData.detail(ticketWithPr.id);
  assert.equal(detAfterUnlink.pr, null);
});

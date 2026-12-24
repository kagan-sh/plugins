// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import {
  HANDING_OFF, STATUS_WORD, boardView, cardPreview, commentAuthor, looseThreads, onBoard, rowActions,
  stamp, statusWord, ticketCount, ticketsIn, waitingTickets, withOtherThreads,
} from "./view-model.js";

const ticket = (extra = {}) => ({
  id: "tkt_1", projectId: "prj_1", number: 1, title: "Ship", stage: "backlog",
  description: "", kind: "task", resolution: "done", proposed: false, parentId: null,
  threads: [], blockedBy: [], blocks: [], links: [], ...extra,
});
const thread = (extra = {}) => ({
  id: "thr_a", projectId: "prj_1", title: "Work", status: "idle", visibility: "visible",
  pinned: false, lastReadAt: 0, latestAttentionAt: 0, archivedAt: null, createdAt: 1, updatedAt: 1, ...extra,
});

test("tickets on the board are filtered by project, shown set, stage and search", () => {
  const one = ticket({ id: "tkt_1", number: 1, title: "First", rank: 1 });
  const two = ticket({ id: "tkt_2", projectId: "prj_2", number: 2, title: "Other", rank: 1 });
  const three = ticket({ id: "tkt_3", number: 3, title: "Hidden", rank: 2 });
  const data = { tickets: [one, two, three], loose: [thread({ id: "thr_x", projectId: "prj_2", title: "Loose other" })] };
  assert.deepEqual(ticketsIn(data, "prj_1", new Set(), "backlog", "").map((t) => t.id), ["tkt_1", "tkt_3"]);
  assert.deepEqual(ticketsIn(data, "prj_1", new Set(["prj_2"]), "backlog", "").map((t) => t.id), ["tkt_1", "tkt_2", "tkt_3"]);
  assert.deepEqual(ticketsIn(data, "prj_1", new Set(), "backlog", "ship").map((t) => t.id), []);
  assert.equal(ticketCount(data, "prj_1", new Set(), "First"), 1);
  assert.deepEqual(looseThreads(data, "prj_1", new Set(["prj_2"]), "loose").map((t) => t.id), ["thr_x"]);
  assert.equal(onBoard(two, "prj_1", new Set(["prj_2"])), true);
});

test("waiting tickets collect proposed-free needs-you tickets in stage order", () => {
  const a = ticket({ id: "tkt_1", number: 1, rank: 1, threads: [thread({ id: "t1", lastReadAt: 0, latestAttentionAt: 5 })] });
  const b = ticket({ id: "tkt_2", number: 2, stage: "review", threads: [], pendingStage: "done" });
  const proposed = ticket({ id: "tkt_3", number: 3, proposed: true });
  const waiting = waitingTickets({ tickets: [a, b, proposed], loose: [] }, "prj_1", new Set());
  assert.deepEqual(waiting.map((t) => t.id), ["tkt_1", "tkt_2"]);
});

test("boardView matches the separate column and waiting scans", () => {
  const one = ticket({ id: "tkt_1", number: 1, title: "First", rank: 1 });
  const two = ticket({ id: "tkt_2", projectId: "prj_2", number: 2, title: "Other", rank: 1, stage: "review" });
  const three = ticket({ id: "tkt_3", number: 3, title: "Needs", rank: 2, stage: "review", pendingStage: "done" });
  const loose = thread({ id: "thr_x", projectId: "prj_2", title: "Loose other" });
  const data = { tickets: [one, two, three], loose: [loose] };
  const shown = new Set(["prj_2"]);
  const view = boardView(data, "prj_1", shown, "");
  for (const stage of ["backlog", "in-progress", "review", "done"]) {
    assert.deepEqual(view.columns[stage].map(item => item.id), ticketsIn(data, "prj_1", shown, stage, "").map(item => item.id));
  }
  assert.deepEqual(view.waiting.map(item => item.id), waitingTickets(data, "prj_1", shown).map(item => item.id));
  assert.deepEqual(view.loose.map(item => item.id), looseThreads(data, "prj_1", shown, "").map(item => item.id));
  assert.equal(view.count, ticketCount(data, "prj_1", shown, ""));
  const searched = boardView(data, "prj_1", shown, "needs");
  assert.deepEqual(searched.columns.review.map(item => item.id), ["tkt_3"]);
  assert.equal(searched.count, 1);
});

test("a card preview keeps at most three lines", () => {
  assert.equal(cardPreview("A\n\n\nB\nC\nD"), "A\nB\nC\n…");
  assert.equal(cardPreview("  "), null);
  assert.equal(cardPreview("x".repeat(200)).length, 161);
});

test("other threads sit under one folded heading after the tickets", () => {
  const rows = [
    { project: { id: "p" }, id: "p" },
    { kind: "thread", id: "t1", depth: 0 },
    { kind: "ticket", id: "k1", depth: 0 },
    { kind: "thread", id: "t2", depth: 0 },
  ];
  assert.deepEqual(withOtherThreads(rows, new Set()).map((r) => `${r.id}:${r.depth}`), ["p:undefined", "k1:0", "other:p:0", "t1:0", "t2:0"]);
  assert.equal(withOtherThreads(rows, new Set()).find((r) => r.kind === "other").count, 2);
  assert.deepEqual(withOtherThreads(rows, new Set(["other:p"])).map((r) => r.id), ["p", "k1", "other:p"]);
});

test("row actions offer Pin and Archive and Open ticket on board", () => {
  const loose = rowActions({ kind: "thread", id: "thr_a", thread: thread({ pinned: false }), ticket: null });
  assert.deepEqual(loose.map((a) => a.label), ["Pin", "Archive"]);
  const t = ticket({ id: "tkt_1", stage: "in-progress" });
  const two = [thread({ id: "thr_a", pinned: false }), thread({ id: "thr_b", pinned: true })];
  const many = rowActions({ kind: "ticket", id: "tkt_1", ticket: t, threads: two, thread: two[0] });
  assert.deepEqual(many.map((a) => a.label), ["Unpin", "Open ticket on board"]);
  const bare = rowActions({ kind: "ticket", id: "tkt_2", ticket: t, threads: [], thread: null });
  assert.deepEqual(bare.map((a) => a.label), ["Open ticket on board"]);
  const child = rowActions({ kind: "ticket-thread", id: "child:thr_a", ticket: t, thread: thread({ pinned: false }) });
  assert.deepEqual(child.map((a) => a.label), ["Pin", "Archive", "Open ticket on board"]);
});

test("a stage history time reads as a short date and a 24-hour time", () => {
  const at = new Date(2026, 10, 13, 9, 5).getTime();
  assert.match(stamp(at), /, 09:05$/);
  assert.equal(stamp(Number.NaN), "");
});

test("status words, authors and handoff states", () => {
  assert.equal(HANDING_OFF.has("handing-off"), true);
  assert.equal(STATUS_WORD.unread, "New reply");
  assert.equal(statusWord("active"), "Working");
  assert.equal(statusWord("error"), "Failed");
  assert.equal(statusWord("idle"), "Idle");
  assert.equal(statusWord("what"), "what");
  assert.equal(commentAuthor({ githubLogin: "octo" }), "@octo on GitHub");
  assert.equal(commentAuthor({ persona: "implementer" }), "implementer");
  assert.equal(commentAuthor({ threadId: "thr_1" }), "thr_1");
  assert.equal(commentAuthor({}), "You");
});

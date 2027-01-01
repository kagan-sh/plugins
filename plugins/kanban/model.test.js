// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import {
  attention,
  canNest, commentWhen, descriptionPreview, dropOnCard, dropOnColumn, dropOnLoose, failInterruptedHandoff,
  moveWarning, needsYou, pendingMoveControls, planHandoff, planMove,
  resolveHandoffOptions, threadStartupInput,
  moveScope, pendingScopeProblem, backlogRank, linkProblem, canBlock, sidebarRows,
  linkChoices, boardIndex, dropOnCard as dropCardIndexed, sortColumn,
  threadDisplayStatus, threadIsWorking, threadStatusLine,
} from "./model.js";

const story = "A change.\n\n## Acceptance criteria\n\n- [ ] It lands\n";

function ticket(id, number, stage = "backlog", extra = {}) {
  return {
    id, number, stage, title: `Ticket ${number}`, projectId: "prj_1", proposed: false,
    kind: "task", description: "", parentId: null, threads: [], ...extra,
  };
}

const epic = ticket("tkt_1", 1);
const part = ticket("tkt_2", 2);
const elsewhere = ticket("tkt_3", 3, "in-progress");
const gated = ticket("tkt_4", 4, "backlog", { kind: "story", description: "" });
const ready = ticket("tkt_5", 5, "backlog", { kind: "story", description: story });

test("ranks a backlog card above or below another from the same project", () => {
  const tickets = [epic, part];
  assert.deepEqual(dropOnCard("ticket:tkt_2", "top", epic, tickets), {
    action: "rank", id: "tkt_2", place: { before: "tkt_1" }, label: "Drop to rank it above #1",
  });
  assert.deepEqual(dropOnCard("ticket:tkt_2", "bottom", epic, tickets), {
    action: "rank", id: "tkt_2", place: { after: "tkt_1" }, label: "Drop to rank it below #1",
  });
});

test("nests a card dropped on the middle, and refuses a card dropped on its own child", () => {
  const child = { ...part, parentId: "tkt_1" };
  assert.equal(canNest([epic, part], "tkt_2", "tkt_1"), true);
  assert.equal(dropOnCard("ticket:tkt_2", "middle", epic, [epic, part]).action, "nest");
  assert.equal(canNest([epic, child], "tkt_1", "tkt_2"), false);
  assert.equal(dropOnCard("ticket:tkt_1", "middle", child, [epic, child]).action, "ignore");
});

test("a drop on a card in another column moves, and a gated start says why", () => {
  assert.deepEqual(dropOnCard("ticket:tkt_3", "top", epic, [epic, elsewhere]), {
    action: "move", id: "tkt_3", stage: "backlog", label: "Drop to move to Backlog",
  });
  const refused = dropOnCard("ticket:tkt_4", "top", elsewhere, [gated, elsewhere]);
  assert.equal(refused.action, "refuse");
  assert.match(refused.reason, /Can't start #4/);
  assert.equal(dropOnColumn("ticket:tkt_5", "in-progress", [ready]).action, "move");
});

test("linkChoices matches canNest and canBlock for every candidate", () => {
  const tickets = [
    ticket("tkt_1", 1, "backlog", { parentId: null }),
    ticket("tkt_2", 2, "backlog", { parentId: "tkt_1" }),
    ticket("tkt_3", 3, "backlog", { parentId: "tkt_2" }),
    ticket("tkt_4", 4, "backlog", { blockedBy: [{ id: "tkt_1", stage: "in-progress" }] }),
    ticket("tkt_5", 5, "backlog", { blockedBy: [{ id: "tkt_4", stage: "in-progress" }] }),
    ticket("tkt_6", 6, "backlog", { proposed: true }),
    ticket("tkt_7", 7, "backlog", { projectId: "prj_2" }),
  ];
  const byId = new Map(tickets.map(item => [item.id, item]));
  for (const target of tickets) {
    const choices = linkChoices(tickets, target, byId);
    const expectedParents = target.parentId ? [] : tickets.filter(p => p.id !== target.id && canNest(tickets, target.id, p.id, byId)).map(p => p.id);
    const expectedChildren = tickets.filter(p => !p.parentId && canNest(tickets, p.id, target.id, byId)).map(p => p.id);
    const expectedBlockers = tickets.filter(p => canBlock(tickets, target.id, p.id, byId)).map(p => p.id);
    assert.deepEqual(choices.parentChoices.map(p => p.id), expectedParents, `parents of ${target.id}`);
    assert.deepEqual(choices.childChoices.map(p => p.id), expectedChildren, `children of ${target.id}`);
    assert.deepEqual(choices.blockerChoices.map(p => p.id), expectedBlockers, `blockers of ${target.id}`);
  }
});

test("a board index gives the same drag decisions as the linear search", () => {
  const host = { ...epic, threads: [{ id: "thr_a", title: "Work", projectId: "prj_1" }] };
  const loose = [{ id: "thr_b", title: "Loose", projectId: "prj_1" }];
  const tickets = [epic, part, elsewhere, host];
  const index = boardIndex(tickets, loose);
  assert.deepEqual(dropCardIndexed("ticket:tkt_2", "top", epic, tickets, loose, index), dropOnCard("ticket:tkt_2", "top", epic, tickets, loose));
  assert.deepEqual(dropCardIndexed("thread:thr_b", "middle", host, tickets, loose, index), dropOnCard("thread:thr_b", "middle", host, tickets, loose));
  assert.equal(dropCardIndexed("ticket:tkt_2", "middle", epic, tickets, loose, index).action, "nest");
  assert.equal(dropOnColumn("thread:thr_b", "review", tickets, index).action, "create");
  assert.equal(dropOnColumn("ticket:tkt_2", "in-progress", tickets, index).action, "move");
  assert.equal(dropOnColumn("ticket:tkt_2", "done", tickets, index).action, "refuse");
  assert.equal(dropOnLoose("thread:thr_a", tickets, index).action, "detach");
});

test("a proposed card cannot be dragged onto the board", () => {
  const proposed = ticket("tkt_9", 9, "backlog", { proposed: true });
  assert.equal(dropOnColumn("ticket:tkt_9", "in-progress", [proposed]).action, "refuse");
  assert.equal(dropOnCard("ticket:tkt_9", "middle", epic, [epic, proposed]).action, "refuse");
});

test("dropping a card on itself or on its own column does nothing", () => {
  assert.equal(dropOnCard("ticket:tkt_1", "middle", epic, [epic]).action, "ignore");
  assert.equal(dropOnColumn("ticket:tkt_1", "backlog", [epic]).action, "ignore");
  assert.equal(dropOnCard("ticket:tkt_1", null, epic, [epic]).action, "ignore");
});

test("a thread joins a card, makes a ticket on a column, and leaves on the loose list", () => {
  const host = { ...epic, threads: [{ id: "thr_a", title: "Work", projectId: "prj_1" }] };
  const loose = [{ id: "thr_b", title: "Loose", projectId: "prj_1" }];
  const other = [{ id: "thr_c", title: "Other", projectId: "prj_2" }];
  assert.equal(dropOnCard("thread:thr_b", "middle", host, [host], loose).action, "attach");
  assert.equal(dropOnCard("thread:thr_a", "bottom", host, [host], loose).action, "ignore");
  assert.equal(dropOnCard("thread:thr_b", "top", { ...host, stage: "done" }, [host], loose).action, "refuse");
  assert.equal(dropOnCard("thread:thr_c", "middle", host, [host], other).action, "refuse");
  assert.equal(dropOnColumn("thread:thr_b", "review", [host]).action, "create");
  assert.equal(dropOnColumn("thread:thr_a", "backlog", [host]).action, "ignore");
  assert.equal(dropOnColumn("thread:thr_b", "done", [host]).action, "refuse");
  assert.equal(dropOnLoose("thread:thr_a", [host]).action, "detach");
  assert.equal(dropOnLoose("thread:thr_b", [host]).action, "ignore");
  assert.equal(dropOnLoose("ticket:tkt_1", [host]).action, "ignore");
});

test("a failed handoff needs attention even when the error text is empty", () => {
  const quiet = ticket("tkt_9", 9, "in-progress");
  assert.equal(needsYou(quiet), false);
  assert.equal(needsYou({ ...quiet, handoff: { status: "failed", error: null } }), true);
  assert.equal(needsYou({ ...quiet, handoff: { status: "running", error: "The reply has no handoff" } }), true);
});

test("a move with live threads confirms Done and offers a handoff before it archives", () => {
  const working = { ...elsewhere, threads: [{ id: "thr_a" }] };
  const reviewing = { ...elsewhere, stage: "review", threads: [{ id: "thr_a" }] };
  assert.equal(planMove(working, "done").action, "refuse");
  assert.equal(planMove(working, "review").action, "handoff");
  assert.equal(planMove(working, "backlog").action, "move");
  assert.equal(planMove(reviewing, "done").action, "confirm-done");
  assert.equal(planMove({ ...elsewhere, stage: "review", threads: [] }, "done").action, "move");
  assert.equal(planMove(gated, "in-progress").action, "refuse");
  assert.equal(planMove(working, "in-progress").action, "ignore");
});

test("Done is locked and cannot be dragged back to an earlier stage", () => {
  const done = { ...elsewhere, stage: "done", threads: [], archivedByDone: [{ id: "thr_a" }] };
  assert.equal(planMove(done, "in-progress").action, "refuse");
  assert.equal(planMove(done, "review").action, "refuse");
  assert.equal(planMove(done, "backlog").action, "refuse");
  assert.match(planMove(done, "in-progress").reason, /Done is locked/);
});

test("a handoff retry finishes cleanup and does not spawn again", () => {
  const live = { thr_a: { onTicket: true, archived: false }, thr_b: { onTicket: true, archived: false } };
  const spawned = planHandoff({ sources: ["thr_a", "thr_b"], threads: live });
  assert.deepEqual(spawned.archive, ["thr_a", "thr_b"]);
  assert.equal(planHandoff({ sources: ["thr_a"], threads: { thr_a: { onTicket: true, archived: true } } }).action, "refuse");
  const resume = planHandoff({
    sources: ["thr_a", "thr_b"],
    nextThreadId: "thr_next",
    threads: { thr_a: { onTicket: true, archived: true }, thr_b: { onTicket: true, archived: false } },
  });
  assert.equal(resume.action, "resume");
  assert.equal(resume.nextThreadId, "thr_next");
  assert.deepEqual(resume.archive, ["thr_b"]);
});

test("resubmitting a failed handoff resumes the saved successor instead of spawning again", () => {
  const saved = {
    status: "failed",
    sources: ["thr_a"],
    persona: "implementer",
    prompt: "Continue",
    consolidate: false,
    nextThreadId: "thr_next",
  };
  const merged = resolveHandoffOptions({ sourceThreadIds: ["thr_a"], persona: "implementer", prompt: "Continue" }, saved);
  assert.equal(merged.action, "resume");
  assert.equal(merged.nextThreadId, "thr_next");
  assert.equal(planHandoff({
    sources: merged.sourceThreadIds,
    nextThreadId: merged.nextThreadId,
    threads: { thr_a: { onTicket: true, archived: false } },
  }).action, "resume");
});

test("a new handoff while archival awaits keeps the saved sources and refuses a successor as a source", () => {
  const awaiting = {
    status: "awaiting-archive",
    sources: ["thr_a"],
    persona: "implementer",
    prompt: "Continue",
    consolidate: false,
    nextThreadId: "thr_b",
  };
  assert.equal(resolveHandoffOptions({ sourceThreadIds: ["thr_b"], prompt: "Next" }, awaiting).action, "refuse");
  const resume = resolveHandoffOptions({ sourceThreadIds: ["thr_b"] }, { ...awaiting, status: "failed", nextThreadId: "thr_b" });
  assert.equal(resume.action, "resume");
  assert.deepEqual(resume.sourceThreadIds, ["thr_a"]);
  assert.equal(resume.prompt, "Continue");
  assert.equal(planHandoff({
    sources: ["thr_b"],
    nextThreadId: "thr_b",
    threads: { thr_b: { onTicket: true, archived: false } },
  }).action, "refuse");
});

test("a handoff asks its sources, then archives them once the successor starts", () => {
  assert.equal(needsYou({ ...elsewhere, handoff: { status: "awaiting-archive", error: null } }), true);
  assert.equal(planHandoff({ sources: ["thr_a"], threads: { thr_a: { onTicket: true } } }).action, "spawn");
});

test("the prompt and persona are pasted as thread input, not only the title", () => {
  const text = threadStartupInput({
    personaText: "# Implementer\nShip it.",
    prompt: "Fix the flaky test",
    ticketId: "tkt_3",
  });
  assert.match(text, /# Implementer/);
  assert.match(text, /Fix the flaky test/);
  assert.match(text, /kg kanban ticket show tkt_3/);
  assert.equal(
    threadStartupInput({ ticketId: "tkt_3" }),
    "Run kg kanban ticket show tkt_3 first; read its description and comments.",
  );
});

test("a proposed move still has Accept, Dismiss and Won't do after the board sets pendingMove", async () => {
  const proposed = { ...elsewhere, pendingStage: "review" };
  const done = { ...elsewhere, pendingStage: "done" };
  assert.deepEqual(pendingMoveControls(proposed, "card:tkt_3"), {
    prompt: "Move to Review?",
    actions: [
      { id: "card:tkt_3:accept-move", kind: "accept", label: "Accept" },
      { id: "card:tkt_3:dismiss-move", kind: "dismiss", label: "Dismiss" },
    ],
  });
  assert.deepEqual(pendingMoveControls(done, "detail").actions.map(a => a.label), ["Accept", "Dismiss", "Won't do"]);
  assert.equal(pendingMoveControls(elsewhere, "card:tkt_3"), null);
});

test("an interrupted running handoff becomes a failed job Retry can finish", () => {
  const running = { ticket_id: "tkt_1", status: "running", error: null, next_thread_id: "thr_next" };
  const failed = failInterruptedHandoff(running);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "Interrupted before the handoff finished");
  assert.equal(failed.next_thread_id, "thr_next");
  assert.equal(failInterruptedHandoff({ ...running, status: "handing-off" }).status, "failed");
  assert.equal(failInterruptedHandoff({ ...running, error: "toast failed" }).error, "toast failed");
  assert.equal(failInterruptedHandoff({ ...running, status: "failed" }).status, "failed");
});

test("a handoff move keeps the same WIP and blocker warning as a plain move", () => {
  assert.equal(moveWarning({ warning: "Still blocked by #2" }), "Still blocked by #2");
  assert.equal(moveWarning({ id: "tkt_1" }), "");
  assert.equal(moveWarning(null), "");
});

test("a proposed card shows a short description, and comments show when they were written", () => {
  assert.equal(descriptionPreview("Ship it."), "Ship it.");
  assert.equal(descriptionPreview("x".repeat(300)).endsWith("…"), true);
  assert.equal(descriptionPreview("   "), null);
  assert.equal(commentWhen(Date.UTC(2026, 10, 3)), new Date(Date.UTC(2026, 10, 3)).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  assert.equal(commentWhen(null), "");
});

test("a proposed move is refused once the ticket has changed since it was proposed", () => {
  const t = { ...elsewhere, pendingStage: "review", links: [{ threadId: "thr_a" }], blockedBy: [] };
  const scope = moveScope(t);
  assert.equal(pendingScopeProblem({ ...t, pendingScope: scope }), null);
  assert.match(pendingScopeProblem({ ...t, pendingScope: null }), /before the ticket could be checked/);
  assert.match(pendingScopeProblem({ ...t, pendingScope: scope, title: "Renamed" }), /changed after the move was proposed/);
  assert.match(pendingScopeProblem({ ...t, pendingScope: scope, links: [{ threadId: "thr_a" }, { threadId: "thr_b" }] }), /changed/);
  assert.match(pendingScopeProblem({ ...t, pendingScope: scope, blockedBy: [{ id: "tkt_2", stage: "backlog" }] }), /changed/);
  assert.notEqual(moveScope({ ...t, links: [{ threadId: "thr_b" }, { threadId: "thr_a" }] }), null);
  assert.equal(moveScope({ ...t, links: [{ threadId: "thr_b" }, { threadId: "thr_a" }] }), moveScope({ ...t, links: [{ threadId: "thr_a" }, { threadId: "thr_b" }] }));
});

test("a ticket knows its place in Backlog and loses it in another column", () => {
  const other = ticket("tkt_6", 6, "backlog", { rank: 1 });
  const third = ticket("tkt_7", 7, "backlog", { rank: 3 });
  const ranked = { ...part, rank: 2 };
  assert.deepEqual(backlogRank([other, ranked, third], ranked.id), { position: 2, of: 3 });
  assert.equal(backlogRank([elsewhere], elsewhere.id), null);
  assert.equal(backlogRank([other, third], "tkt_7").position, 2);
});

test("a link says why it is refused, and a cycle is not a link", () => {
  const proposed = ticket("tkt_8", 8, "backlog", { proposed: true });
  assert.equal(linkProblem(epic, part), null);
  assert.equal(linkProblem(epic, epic), "A ticket can't be its own sub-ticket.");
  assert.equal(linkProblem(epic, epic, "block"), "A ticket can't block itself.");
  assert.match(linkProblem(epic, ticket("tkt_9", 9, "backlog", { projectId: "prj_2" })), /another project/);
  assert.match(linkProblem(epic, proposed), /Accept #8 before linking to it/);
  assert.match(linkProblem(proposed, epic), /Accept #8 before linking it/);
  const cyclic = { ...epic, blockedBy: [{ id: "tkt_2", stage: "backlog" }] };
  assert.equal(canBlock([cyclic, part], "tkt_2", "tkt_1"), false);
  assert.equal(canBlock([epic, part], "tkt_2", "tkt_1"), true);
  assert.equal(canNest([epic, part], "tkt_2", "tkt_1"), true);
});

test("host-resolved thread indicators decide attention", () => {
  assert.equal(attention({ status: "idle", indicator: "needs" }), "Needs you");
  assert.equal(attention({ status: "idle", indicator: "failed" }), "Failed");
  assert.equal(attention({ status: "idle", indicator: "unread" }), "New reply");
  assert.equal(attention({ status: "idle", indicator: "working" }), null);
  assert.equal(attention({ status: "idle", indicator: "ended" }), null);
  assert.equal(attention({ status: "error", indicator: "failed" }), "Failed");
  assert.equal(attention({ status: "error" }), "Failed");
  assert.equal(attention({ status: "idle", lastReadAt: 0, latestAttentionAt: 2 }), "New reply");
});

test("the sidebar lists a Backlog ticket only once a live thread works on it", () => {
  const projects = [{ id: "prj_1", name: "P" }];
  const backlogWithThread = { ...epic, links: [{ threadId: "thr_a" }], threads: [] };
  const quietBacklog = { ...part, links: [], threads: [] };
  const ticking = { ...elsewhere, links: [{ threadId: "thr_a" }] };
  const live = [{ id: "thr_a", projectId: "prj_1", title: "Work", status: "idle", updatedAt: 1, latestAttentionAt: 0, archivedAt: null }];
  const rows = sidebarRows(projects, [backlogWithThread, quietBacklog, ticking], live, "prj_1", new Set(), new Set(), []);
  const ids = rows.filter((r) => "ticket" in r && r.ticket).map((r) => r.id);
  assert.deepEqual(ids.sort(), ["tkt_1", "tkt_3"]);
});


test("non-Backlog columns keep a stable order while live thread timestamps tick", () => {
  for (const stage of ["in-progress", "review", "done"]) {
    const tickets = [
      ticket("tkt_1", 1, stage, { stageAt: 10, updatedAt: 100, threads: [{ id: "thr_a", updatedAt: 100 }] }),
      ticket("tkt_2", 2, stage, { stageAt: 20, updatedAt: 200, threads: [{ id: "thr_b", updatedAt: 200 }] }),
      ticket("tkt_3", 3, stage, { stageAt: 30, updatedAt: 300, threads: [{ id: "thr_c", updatedAt: 300 }] }),
    ];
    const order = sortColumn(tickets, stage, "prj_1", []).map(item => item.id);
    assert.deepEqual(order, ["tkt_1", "tkt_2", "tkt_3"]);
    const streaming = tickets.map((item, index) => ({
      ...item,
      updatedAt: index === 0 ? 900 : 50,
      threads: item.threads.map(thread => ({ ...thread, updatedAt: index === 0 ? 900 : 50 })),
      needsYou: false,
    }));
    assert.deepEqual(sortColumn(streaming, stage, "prj_1", []).map(item => item.id), order);
  }
});

test("a move uses the pushed start fact instead of a missing description", () => {
  const compactStory = { ...ready, description: undefined, startProblem: null };
  const compactBlocked = { ...gated, description: undefined, startProblem: "no \"## Acceptance criteria\" list" };
  assert.equal(planMove(compactStory, "in-progress").action, "move");
  assert.equal(planMove(compactBlocked, "in-progress").action, "refuse");
  const compactTickets = [compactStory, { ...part, description: undefined, startProblem: null }];
  assert.equal(dropOnColumn("ticket:tkt_5", "in-progress", compactTickets).action, "move");
});

test("alive active ACP threads with busy=false are treated as idle rather than working", () => {
  const aliveIdle = { id: "thr_1", status: "active", busy: false };
  const midTurn = { id: "thr_2", status: "active", busy: true };
  const starting = { id: "thr_3", status: "starting", busy: false };
  const running = { id: "thr_4", status: "running", busy: false };

  assert.equal(threadIsWorking(aliveIdle), false);
  assert.equal(threadDisplayStatus(aliveIdle), "idle");
  assert.equal(threadStatusLine([aliveIdle]), null);

  assert.equal(threadIsWorking(midTurn), true);
  assert.equal(threadDisplayStatus(midTurn), "active");
  assert.equal(threadStatusLine([midTurn]), "Thread status · 1 working");

  assert.equal(threadIsWorking(starting), true);
  assert.equal(threadDisplayStatus(starting), "starting");
  assert.equal(threadIsWorking(running), true);
  assert.equal(threadStatusLine([aliveIdle, midTurn, starting]), "Thread status · 2 working");
});

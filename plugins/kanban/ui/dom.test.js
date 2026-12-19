// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

let sequence = 0;
const moduleUrl = (name) => `${new URL(name, import.meta.url).href}?test=${++sequence}`;

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: "https://example.test/" });
  const { window } = dom;
  const globals = [
    "window", "document", "HTMLElement", "Element", "HTMLInputElement", "HTMLTextAreaElement",
    "HTMLButtonElement", "HTMLSelectElement", "KeyboardEvent", "Event", "CustomEvent", "Node",
    "DocumentFragment", "MouseEvent",
  ];
  for (const key of globals) globalThis[/** @type {keyof typeof globalThis} */ (key)] = key === "window" ? window : window[key];
  return { dom, window, document: window.document };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function thread(id, projectId, extra = {}) {
  return {
    id, projectId, title: `Thread ${id}`, status: "idle", visibility: "visible", pinned: false,
    lastReadAt: 0, latestAttentionAt: 0, archivedAt: null, createdAt: 1, updatedAt: 1, agent: null,
    ...extra,
  };
}

function ticket(id, number, extra = {}) {
  return {
    id, projectId: "prj_1", number, title: `Ticket ${number}`, stage: "backlog", description: "",
    kind: "task", resolution: "done", proposed: false, pendingStage: null, parentId: null,
    issue: null, handoff: null, threads: [], links: [], archivedByDone: [], blockedBy: [], blocks: [],
    rank: number, createdAt: 1, updatedAt: 1, stageAt: 1, ...extra,
  };
}

function boardState(overrides = {}) {
  const t1 = ticket("tkt_1", 1, { title: "One", rank: 1 });
  const t2 = ticket("tkt_2", 2, { title: "Two", rank: 2 });
  return {
    rev: 1, busy: false, error: "", note: "", projects: [{ id: "prj_1", name: "One" }],
    projectId: "prj_1", shown: [], looseOpen: false, data: { tickets: [t1, t2], loose: [thread("thr_1", "prj_1", { title: "Loose" })] },
    rules: { prj_1: { ageWarnDays: 14, wipLimit: null } }, repos: [], ticketId: null, ticket: null,
    briefing: null, seenAt: 0, pulls: [], pullsError: null, ticketRepos: [], changes: [],
    prepared: null, requestedMove: null, requestedStart: null, ...overrides,
  };
}

async function mountBoard(t, initial, respond) {
  const env = setupDom();
  const actions = [];
  env.window.kagan = {
    request(message) {
      if (message.type === "boot" || message.type === "state") return Promise.resolve({ state: initial });
      actions.push(message);
      return Promise.resolve(respond ? respond(message) : { ok: true });
    },
    post() {},
  };
  await import(moduleUrl("./board.js"));
  await flush();
  t.after(() => env.dom.window.close());
  return { ...env, root: env.document.getElementById("app"), actions, last: () => actions.at(-1) };
}

function dragStart(el) {
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  const dataTransfer = { data: {}, setData(key, value) { this.data[key] = value; }, effectAllowed: "", dropEffect: "" };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  el.dispatchEvent(event);
  return dataTransfer;
}

function dragOver(el, y) {
  const event = new Event("dragover", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientY", { value: y });
  Object.defineProperty(event, "dataTransfer", { value: { dropEffect: "" } });
  el.dispatchEvent(event);
  return event;
}

function drop(el, y) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientY", { value: y });
  el.dispatchEvent(event);
}

function rect(el, height = 100) {
  el.getBoundingClientRect = () => ({ top: 0, left: 0, right: 100, bottom: height, width: 100, height, x: 0, y: 0 });
}

test("drag and drop a card onto a column moves it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const card = root.querySelector('[data-ticket-id="tkt_2"]');
  assert.ok(card);
  dragStart(card);
  assert.equal(root.classList.contains("dragging-ticket"), true);
  const column = root.querySelector('[data-column="in-progress"]');
  const over = dragOver(column, 50);
  assert.equal(over.defaultPrevented, true);
  assert.equal(column.classList.contains("drop-active"), true);
  drop(column, 50);
  await flush();
  assert.equal(actions.at(-1).name, "finishMove");
  assert.equal(actions.at(-1).payload.id, "tkt_2");
  assert.equal(actions.at(-1).payload.stage, "in-progress");
});

test("drag and drop on a card edge ranks it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const target = root.querySelector('[data-ticket-id="tkt_1"]');
  rect(target);
  dragStart(root.querySelector('[data-ticket-id="tkt_2"]'));
  dragOver(target, 5);
  assert.equal(target.classList.contains("drop-top"), true);
  drop(target, 5);
  await flush();
  assert.equal(actions.at(-1).name, "rank");
  assert.deepEqual(actions.at(-1).payload, { id: "tkt_2", place: { before: "tkt_1" } });
});

test("drag and drop on a card middle nests it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const target = root.querySelector('[data-ticket-id="tkt_1"]');
  rect(target);
  dragStart(root.querySelector('[data-ticket-id="tkt_2"]'));
  dragOver(target, 50);
  assert.equal(target.classList.contains("drop-active"), true);
  drop(target, 50);
  await flush();
  assert.equal(actions.at(-1).name, "setParent");
  assert.deepEqual(actions.at(-1).payload, { id: "tkt_2", parentId: "tkt_1" });
});

test("drag and drop a loose thread on a card attaches it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const target = root.querySelector('[data-ticket-id="tkt_1"]');
  rect(target);
  const row = root.querySelector('.loose-row[data-drag="thread:thr_1"]');
  assert.ok(row);
  dragStart(row);
  assert.equal(root.classList.contains("dragging-thread"), true);
  dragOver(target, 50);
  drop(target, 50);
  await flush();
  assert.equal(actions.at(-1).name, "attach");
  assert.deepEqual(actions.at(-1).payload, { ticketId: "tkt_1", threadId: "thr_1" });
});

test("drag and drop a loose thread on a column creates a ticket", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  dragStart(root.querySelector('.loose-row[data-drag="thread:thr_1"]'));
  const column = root.querySelector('[data-column="review"]');
  dragOver(column, 50);
  assert.match(column.querySelector(".drop-label").textContent ?? "", /make a ticket in Review/i);
  drop(column, 50);
  await flush();
  assert.equal(actions.at(-1).name, "createThreadTicket");
  assert.deepEqual(actions.at(-1).payload, { threadId: "thr_1", stage: "review" });
});

test("ticket menu keyboard navigation moves a ticket", async (t) => {
  const { root, document, window, actions } = await mountBoard(t, boardState());
  const trigger = document.getElementById("card-menu:tkt_1");
  assert.ok(trigger);
  trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.textContent, "Open");
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.textContent, "Move to In progress");
  /** @type {HTMLElement} */ (document.activeElement).click();
  await flush();
  assert.equal(actions.at(-1).name, "finishMove");
  assert.equal(actions.at(-1).payload.id, "tkt_1");
  assert.equal(actions.at(-1).payload.stage, "in-progress");
  assert.equal(root.querySelector('[data-menu-key="ticket-menu:tkt_1"]'), null);
});

function listState({ collapsed = [], onlyNeeds = false, extraThreads = [], replyPinned = false } = {}) {
  const live = thread("thr_1", "prj_1", { title: "Reply", lastReadAt: 0, latestAttentionAt: 5, agent: "claude", pinned: replyPinned });
  const tickets = [
    ticket("tkt_1", 1, { title: "Quiet", stage: "in-progress", links: [] }),
    ticket("tkt_2", 2, { title: "Needs", stage: "in-progress", links: [{ threadId: "thr_1", persona: null }] }),
  ];
  return {
    rev: 1, busy: false, error: "", tickets,
    sidebar: {
      projects: [{ id: "prj_1", kind: "project", name: "One", path: "/tmp/one", sort: 1 }],
      threads: [live, ...extraThreads],
    },
    context: { threadId: null, projectId: "prj_1" },
    onScreen: [], busyIds: [],
    prefs: { collapsed, onlyNeeds },
  };
}

async function mountList(t, initial) {
  const env = setupDom();
  const actions = [];
  env.window.kagan = {
    request(message) {
      if (message.type === "state") return Promise.resolve({ state: initial });
      actions.push(message);
      return Promise.resolve({ ok: true });
    },
    post() {},
  };
  await import(moduleUrl("./list.js"));
  await flush();
  t.after(() => env.dom.window.close());
  return { ...env, root: env.document.getElementById("app"), actions };
}

test("list fold and Focus actions persist through state pushes", async (t) => {
  const first = await mountList(t, listState());
  const project = first.document.getElementById("project:prj_1");
  assert.equal(project?.getAttribute("role"), "listitem");
  const fold = first.document.getElementById("fold:prj_1");
  assert.equal(fold?.getAttribute("aria-expanded"), "true");
  assert.equal(fold?.getAttribute("aria-label"), "Hide One rows");
  fold?.click();
  await flush();
  assert.equal(first.actions.at(-1).name, "setCollapsed");
  assert.deepEqual(first.actions.at(-1).payload.collapsed, ["prj_1"]);
  assert.equal(first.document.getElementById("row:tkt_1"), null);
  assert.equal(first.document.getElementById("fold:prj_1")?.getAttribute("aria-expanded"), "false");

  const focus = first.document.getElementById("focus:prj_1");
  assert.equal(focus?.getAttribute("aria-pressed"), "false");
  focus?.click();
  await flush();
  assert.equal(first.actions.at(-1).name, "setOnlyNeeds");
  assert.equal(first.actions.at(-1).payload.onlyNeeds, true);
  assert.equal(first.document.getElementById("focus:prj_1")?.getAttribute("aria-pressed"), "true");

  const reloaded = await mountList(t, listState({ collapsed: ["prj_1"] }));
  assert.equal(reloaded.document.getElementById("row:tkt_1"), null);
  assert.equal(reloaded.document.getElementById("row:tkt_2"), null);
  assert.equal(reloaded.document.getElementById("fold:prj_1")?.getAttribute("aria-expanded"), "false");

  const focused = await mountList(t, listState({ onlyNeeds: true }));
  assert.equal(focused.document.getElementById("row:tkt_1"), null);
  assert.ok(focused.document.getElementById("row:tkt_2"));
  assert.equal(focused.document.getElementById("focus:prj_1")?.getAttribute("aria-pressed"), "true");
});

function currentListRow(document) {
  const current = document.querySelector(".sidebar-row.current");
  return current?.closest(".sidebar-row-item")?.id ?? null;
}

test("list arrows and n work with focus on a row button", async (t) => {
  const { document, window, actions } = await mountList(t, listState());
  const key = (name) => document.activeElement?.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
  );
  const row = document.getElementById("row-open:tkt_2");
  row?.focus();
  row?.click();
  await flush();
  assert.equal(document.activeElement?.id, "row-open:tkt_2");
  assert.equal(currentListRow(document), "row:tkt_2");
  key("ArrowDown");
  assert.equal(currentListRow(document), "row:tkt_1");
  key("ArrowUp");
  assert.equal(currentListRow(document), "row:tkt_2");
  key("ArrowRight");
  assert.ok(document.getElementById("row:child:thr_1"));
  key("ArrowLeft");
  assert.equal(document.getElementById("row:child:thr_1"), null);
  key("ArrowDown");
  assert.equal(currentListRow(document), "row:tkt_1");
  const before = actions.length;
  key("n");
  await flush();
  assert.equal(actions.length, before + 1);
  assert.equal(actions.at(-1)?.name, "openRow");
  assert.deepEqual(actions.at(-1)?.payload, { threadId: "thr_1" });
  assert.equal(currentListRow(document), "row:tkt_2");
});

test("list row menu opens with ArrowDown and closes with Escape", async (t) => {
  const { document, window } = await mountList(t, listState());
  const trigger = document.getElementById("row-menu:tkt_2");
  trigger?.focus();
  trigger?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.textContent, "Pin");
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.querySelector(".kagan-menu-item"), null);
  assert.equal(document.activeElement?.id, "row-menu:tkt_2");
});

test("list row menu runs Pin, Archive and Open ticket on board", async (t) => {
  const { document, actions } = await mountList(t, listState());
  const choose = async (label) => {
    const trigger = document.getElementById("row-menu:tkt_2");
    assert.equal(trigger?.getAttribute("aria-expanded"), "false");
    trigger?.click();
    assert.equal(document.getElementById("row-menu:tkt_2")?.getAttribute("aria-expanded"), "true");
    const item = [...document.querySelectorAll(".kagan-menu-item")].find((node) => node.textContent === label);
    assert.ok(item, `row menu has ${label}`);
    item?.click();
    await flush();
    assert.equal(actions.at(-1)?.name, "rowAction");
    assert.equal(document.getElementById("row-menu:tkt_2")?.getAttribute("aria-expanded"), "false");
  };
  await choose("Pin");
  assert.equal(actions.at(-1)?.payload.action, "pin");
  assert.deepEqual(actions.at(-1)?.payload.threadIds, ["thr_1"]);
  assert.equal(actions.at(-1)?.payload.pinned, true);
  await choose("Archive");
  assert.equal(actions.at(-1)?.payload.action, "archive");
  assert.deepEqual(actions.at(-1)?.payload.threadIds, ["thr_1"]);
  await choose("Open ticket on board");
  assert.equal(actions.at(-1)?.payload.action, "board");
  assert.equal(actions.at(-1)?.payload.projectId, "prj_1");
  assert.equal(actions.at(-1)?.payload.ticketId, "tkt_2");
});

test("list row menu offers Unpin for a pinned row", async (t) => {
  const { document, actions } = await mountList(t, listState({ replyPinned: true }));
  document.getElementById("row-menu:tkt_2")?.click();
  const item = [...document.querySelectorAll(".kagan-menu-item")].find((node) => node.textContent === "Unpin");
  assert.ok(item);
  item?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "rowAction");
  assert.equal(actions.at(-1)?.payload.action, "pin");
  assert.deepEqual(actions.at(-1)?.payload.threadIds, ["thr_1"]);
  assert.equal(actions.at(-1)?.payload.pinned, false);
});

test("list marks come from host indicators and New opens a thread for the project", async (t) => {
  const extra = [
    thread("thr_needs", "prj_1", { title: "Needs", indicator: "needs", indicatorLabel: "needs you", updatedAt: 3 }),
    thread("thr_failed", "prj_1", { title: "Failed", indicator: "failed", indicatorLabel: "failed", updatedAt: 4 }),
    thread("thr_idle", "prj_1", { title: "Idle", indicator: "idle", indicatorLabel: "idle", updatedAt: 5 }),
  ];
  const { document, actions } = await mountList(t, listState({ extraThreads: extra }));
  const needs = document.getElementById("row:thr_needs")?.querySelector('[role="img"]');
  assert.equal(needs?.getAttribute("aria-label"), "needs you");
  assert.ok(needs?.querySelector(".needs-dot"));
  const failed = document.getElementById("row:thr_failed")?.querySelector('[role="img"]');
  assert.equal(failed?.getAttribute("aria-label"), "failed");
  assert.ok(failed?.querySelector(".failed-bang"));
  assert.equal(document.getElementById("row:thr_idle")?.querySelector('[role="img"]'), null);

  const button = document.getElementById("new:prj_1");
  assert.equal(button?.getAttribute("aria-label"), "New thread in One");
  button?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "newThread");
  assert.deepEqual(actions.at(-1)?.payload, { projectId: "prj_1" });
});

test("list rows expose accessible names, listitems and distinct agent marks", async (t) => {
  const agents = ["claude", "codex", "gemini", "copilot", "opencode", "cursor-agent", "kimi"];
  const extra = agents.map((agent, index) => thread(`thr_a${index}`, "prj_1", { title: `Agent ${agent}`, agent, updatedAt: 2 }));
  const { root, document } = await mountList(t, listState({ extraThreads: extra }));
  const list = document.getElementById("kanban-sidebar");
  assert.equal(list?.getAttribute("role"), "list");
  assert.deepEqual([...list.children].map((node) => node.getAttribute("role")), [...list.children].map(() => "listitem"));
  assert.equal(root.querySelectorAll('[role="button"]').length, 0);
  const project = document.getElementById("project:prj_1");
  assert.equal(project.querySelector('[aria-label="Focus One rows"]')?.textContent, "Focus");
  assert.equal(project.querySelector('[aria-label="Open One board"]')?.textContent, "Board");
  assert.equal(document.getElementById("row:tkt_1")?.getAttribute("role"), "listitem");
  assert.equal(document.getElementById("row-open:tkt_1")?.getAttribute("aria-label"), "#1 Quiet");
  const status = document.getElementById("row:tkt_2")?.querySelector('[role="img"]');
  assert.equal(status?.getAttribute("aria-label"), "New reply");
  const marks = [...root.querySelectorAll(".agent-mark svg")].map((svg) => svg.innerHTML);
  assert.equal(new Set(marks).size, agents.length);
  const badge = document.getElementById("project:prj_1")?.querySelector(".badge");
  assert.equal(badge?.getAttribute("role"), "img");
  assert.equal(badge?.getAttribute("aria-label"), "1 ticket needs you");
  const count = document.querySelector(".other-row .trailing");
  assert.equal(count?.getAttribute("role"), "img");
  assert.equal(count?.getAttribute("aria-label"), "7 threads");
  assert.equal(root.tabIndex, -1);
});

test("ticket forms and comments explain disabled controls", async (t) => {
  const detail = {
    ...ticket("tkt_1", 1, { title: "One", stage: "in-progress", description: "Body", threads: [] }),
    comments: [], stageHistory: [], handoffSources: [{ id: "thr_1", title: "Work" }],
  };
  const initial = boardState({ ticketId: "tkt_1", ticket: detail });
  const { root, document, window, actions } = await mountBoard(t, initial, (message) => {
    if (message.name === "prepare") {
      return { ok: true, state: { ...initial, rev: initial.rev + 1, prepared: { nonce: 1, form: message.payload.form, personas: [], persona: "" } } };
    }
    return { ok: true };
  });
  document.getElementById("tab-activity")?.click();
  const comment = document.getElementById("save-comment");
  assert.equal(comment instanceof window.HTMLButtonElement, true);
  assert.equal(/** @type {HTMLButtonElement} */ (comment).disabled, true);
  assert.equal(document.getElementById("comment-reason")?.textContent, "Write a comment to post.");
  assert.equal(comment?.getAttribute("aria-describedby"), "comment-reason");

  const area = document.getElementById("comment-input");
  assert.ok(area instanceof window.HTMLTextAreaElement);
  area.value = "A comment";
  area.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(/** @type {HTMLButtonElement} */ (comment).disabled, false);
  assert.equal(document.getElementById("comment-reason")?.hidden, true);

  document.getElementById("tab-overview")?.click();
  document.getElementById("edit-title")?.click();
  const title = document.getElementById("ticket-title-input");
  assert.ok(title instanceof window.HTMLInputElement);
  title.value = "";
  title.dispatchEvent(new window.Event("input", { bubbles: true }));
  const save = document.getElementById("save-ticket");
  assert.equal(/** @type {HTMLButtonElement} */ (save).disabled, true);
  assert.equal(document.getElementById("save-ticket-reason")?.textContent, "Enter a ticket title to save.");
  assert.equal(save?.getAttribute("aria-describedby"), "save-ticket-reason");
  document.getElementById("cancel-form")?.click();

  document.getElementById("consolidate-threads")?.click();
  await flush();
  assert.equal(actions.at(-1).name, "prepare");
  const submit = document.getElementById("submit-thread");
  assert.equal(/** @type {HTMLButtonElement} */ (submit).disabled, false);
  document.getElementById("source:thr_1")?.click();
  assert.equal(/** @type {HTMLButtonElement} */ (document.getElementById("submit-thread")).disabled, true);
  assert.equal(document.getElementById("submit-thread-reason")?.textContent, "Select at least one thread to consolidate.");
  assert.equal(document.getElementById("submit-thread")?.getAttribute("aria-describedby"), "submit-thread-reason");
  document.getElementById("source:thr_1")?.click();
  assert.equal(/** @type {HTMLButtonElement} */ (document.getElementById("submit-thread")).disabled, false);
  assert.equal(document.getElementById("submit-thread-reason")?.hidden, true);
});

test("opening the already-current ticket from its menu resets the form and section", async (t) => {
  const detail = {
    ...ticket("tkt_1", 1, { title: "One", stage: "in-progress", description: "Body", threads: [] }),
    comments: [], stageHistory: [], handoffSources: [],
  };
  const initial = boardState({ ticketId: "tkt_1", ticket: detail });
  const { document } = await mountBoard(t, initial);
  document.getElementById("tab-activity")?.click();
  assert.ok(document.getElementById("comment-input"));
  document.getElementById("ticket-menu:tkt_1")?.click();
  const open = [...document.querySelectorAll(".kagan-menu-item")].find((node) => node.textContent === "Open");
  open?.click();
  assert.equal(document.getElementById("tab-overview")?.getAttribute("aria-pressed"), "true");
  assert.equal(document.getElementById("comment-input"), null);
  document.getElementById("edit-title")?.click();
  assert.ok(document.getElementById("ticket-title-input"));
  document.getElementById("ticket-menu:tkt_1")?.click();
  const openAgain = [...document.querySelectorAll(".kagan-menu-item")].find((node) => node.textContent === "Open");
  openAgain?.click();
  assert.equal(document.getElementById("ticket-title-input"), null);
});

test("markdown view renders headings, checklists, bold, code and links", async () => {
  const { document } = setupDom();
  const { markdownView } = await import(moduleUrl("./markdown.js"));
  const opened = [];
  const view = markdownView("# Title\n\nA **bold** and `code` with [a link](https://example.test/x).\n\n- [x] done\n- [ ] todo\n", (url) => opened.push(url));
  assert.equal(view.querySelector("h1")?.textContent, "Title");
  assert.equal(view.querySelector("strong")?.textContent, "bold");
  assert.equal(view.querySelector("code")?.textContent, "code");
  const link = view.querySelector("a.md-link");
  assert.equal(link?.textContent, "a link");
  link?.dispatchEvent(new document.defaultView.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.deepEqual(opened, ["https://example.test/x"]);
  const boxes = view.querySelectorAll('input[type="checkbox"]');
  assert.equal(boxes.length, 2);
  assert.equal(/** @type {HTMLInputElement} */ (boxes[0]).checked, true);
  assert.equal(/** @type {HTMLInputElement} */ (boxes[1]).checked, false);
});

// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import { readFile } from "node:fs/promises";

register(new URL("../test/support/kagan-loader.mjs", import.meta.url).href);
const store = await import("../store.js");
const boardData = await import("../board-data.js");
const threads = await import("../test/support/kagan-threads.js");
await store.ready();

let sequence = 0;
const moduleUrl = (name) => `${new URL(name, import.meta.url).href}?test=${++sequence}`;

/** @param {ParentNode} base @param {string} selector @returns {HTMLElement | null} */
const query = (base, selector) => /** @type {HTMLElement | null} */ (base.querySelector(selector));
/** @param {ParentNode} base @param {string} selector @returns {HTMLElement[]} */
const queryAll = (base, selector) => [...base.querySelectorAll(selector)].map((node) => /** @type {HTMLElement} */ (node));

function setupDom(width = 1024) {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: "https://example.test/" });
  const { window } = dom;
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  const globals = [
    "window", "document", "HTMLElement", "Element", "HTMLInputElement", "HTMLTextAreaElement",
    "HTMLButtonElement", "HTMLSelectElement", "KeyboardEvent", "Event", "CustomEvent", "Node",
    "DocumentFragment", "MouseEvent",
  ];
  for (const key of globals) /** @type {Record<string, any>} */ (globalThis)[key] = key === "window" ? window : /** @type {any} */ (window)[key];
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
    issue: null, pr: null, handoff: null, threads: [], links: [], archivedByDone: [], blockedBy: [], blocks: [],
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

async function mountBoard(t, initial, respond, width = 1024) {
  const env = setupDom(width);
  const actions = [];
  env.window.kagan = {
    request(/** @type {any} */ message) {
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
  const card = query(root, '[data-ticket-id="tkt_2"]');
  assert.ok(card);
  dragStart(card);
  assert.equal(root.classList.contains("dragging-ticket"), true);
  const column = query(root, '[data-column="in-progress"]');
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
  const target = query(root, '[data-ticket-id="tkt_1"]');
  rect(target);
  dragStart(query(root, '[data-ticket-id="tkt_2"]'));
  dragOver(target, 5);
  assert.equal(target.classList.contains("drop-top"), true);
  drop(target, 5);
  await flush();
  assert.equal(actions.at(-1).name, "rank");
  assert.deepEqual(actions.at(-1).payload, { id: "tkt_2", place: { before: "tkt_1" } });
});

test("drag and drop on a card middle nests it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const target = query(root, '[data-ticket-id="tkt_1"]');
  rect(target);
  dragStart(query(root, '[data-ticket-id="tkt_2"]'));
  dragOver(target, 50);
  assert.equal(target.classList.contains("drop-active"), true);
  drop(target, 50);
  await flush();
  assert.equal(actions.at(-1).name, "setParent");
  assert.deepEqual(actions.at(-1).payload, { id: "tkt_2", parentId: "tkt_1" });
});

test("drag and drop a loose thread on a card attaches it", async (t) => {
  const { root, actions } = await mountBoard(t, boardState());
  const target = query(root, '[data-ticket-id="tkt_1"]');
  rect(target);
  const row = query(root, '.loose-row[data-drag="thread:thr_1"]');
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
  dragStart(query(root, '.loose-row[data-drag="thread:thr_1"]'));
  const column = query(root, '[data-column="review"]');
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
  const press = (key) => document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.textContent, "In progress");
  press("ArrowRight");
  assert.equal(document.activeElement?.textContent, "Review");
  press("ArrowLeft");
  assert.equal(document.activeElement?.textContent, "In progress");
  /** @type {HTMLElement} */ (document.activeElement).click();
  await flush();
  assert.equal(actions.at(-1).name, "finishMove");
  assert.equal(actions.at(-1).payload.id, "tkt_1");
  assert.equal(actions.at(-1).payload.stage, "in-progress");
  assert.equal(query(root, '[data-menu-key="ticket-menu:tkt_1"]'), null);
  assert.equal(document.activeElement?.id, "ticket:tkt_1");
});

test("card menu uses one stage pill row, grouped hairline actions and a danger delete", async (t) => {
  let id;
  const initial = await realBoardState(async (projectId) => {
    id = (await store.createTicket({ projectId, title: "Grouped menu", kind: "task" })).id;
  });
  const { document } = await mountBoard(t, initial);
  document.getElementById(`card-menu:${id}`)?.click();
  const menu = query(document, ".kagan-menu.card-menu");
  assert.ok(menu);
  const strip = query(menu, ".menu-stage-strip");
  assert.ok(strip);
  const pills = queryAll(strip, ".menu-stage-pill");
  assert.deepEqual(pills.map((pill) => [pill.dataset.stage, pill.textContent]), [
    ["in-progress", "In progress"],
    ["review", "Review"],
    ["done", "Done"],
  ]);
  const labels = [...menu.querySelectorAll(".kagan-menu-item")].map((node) => node.textContent);
  for (const expected of ["In progress", "Review", "Done", "Open", "Start thread…", "Move to top", "Won't do", "Delete ticket…"]) {
    assert.ok(labels.includes(expected), `${expected} is in ${labels.join(", ")}`);
  }
  for (const removed of ["Bottom of Backlog", "Rank above…", "Rank below…", "Set parent…"]) {
    assert.equal(labels.includes(removed), false, `${removed} is gone from the card menu`);
  }
  assert.equal([...menu.querySelectorAll(".menu-separator")].length, 2);
  const remove = queryAll(menu, ".kagan-menu-item").find((node) => node.textContent === "Delete ticket…");
  assert.ok(remove?.classList.contains("menu-item-danger"));
  assert.equal(remove?.dataset.tone, "danger");
  assert.equal(query(menu, ".menu-filter"), null);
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
    request(/** @type {any} */ message) {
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
  const current = query(document, ".sidebar-row.current");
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
  assert.equal(query(document, ".kagan-menu-item"), null);
  assert.equal(document.activeElement?.id, "row-menu:tkt_2");
});

test("list row menu runs Pin, Archive and Open ticket on board", async (t) => {
  const { document, actions } = await mountList(t, listState());
  const choose = async (label) => {
    const trigger = document.getElementById("row-menu:tkt_2");
    assert.equal(trigger?.getAttribute("aria-expanded"), "false");
    trigger?.click();
    assert.equal(document.getElementById("row-menu:tkt_2")?.getAttribute("aria-expanded"), "true");
    const item = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === label);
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
  const item = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Unpin");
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
  assert.equal(queryAll(root, '[role="button"]').length, 0);
  const project = document.getElementById("project:prj_1");
  assert.equal(project.querySelector('[aria-label="Focus One rows"]')?.textContent, "Focus");
  assert.equal(project.querySelector('[aria-label="Open One board"]')?.textContent, "Board");
  assert.equal(document.getElementById("row:tkt_1")?.getAttribute("role"), "listitem");
  assert.equal(document.getElementById("row-open:tkt_1")?.getAttribute("aria-label"), "#1 Quiet");
  const status = document.getElementById("row:tkt_2")?.querySelector('[role="img"]');
  assert.equal(status?.getAttribute("aria-label"), "New reply");
  const marks = [...queryAll(root, ".agent-mark svg")].map((svg) => svg.innerHTML);
  assert.equal(new Set(marks).size, agents.length);
  const badge = document.getElementById("project:prj_1")?.querySelector(".badge");
  assert.equal(badge?.getAttribute("role"), "img");
  assert.equal(badge?.getAttribute("aria-label"), "1 ticket needs you");
  const count = query(document, ".other-row .trailing");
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
  const open = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Open");
  open?.click();
  assert.equal(document.getElementById("tab-overview")?.getAttribute("aria-pressed"), "true");
  assert.equal(document.getElementById("comment-input"), null);
  document.getElementById("edit-title")?.click();
  assert.ok(document.getElementById("ticket-title-input"));
  document.getElementById("ticket-menu:tkt_1")?.click();
  const openAgain = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Open");
  openAgain?.click();
  assert.equal(document.getElementById("ticket-title-input"), null);
});

test("the board's first state clears the loading placeholder", async (t) => {
  const { root } = await mountBoard(t, boardState());
  assert.equal(query(root, ".kagan-empty"), null);
  assert.doesNotMatch(root.textContent ?? "", /^Loading/);
});

test("a state push keeps unchanged card nodes and rebuilds only the changed card", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  const first = query(root, '[data-ticket-id="tkt_1"]');
  const second = query(root, '[data-ticket-id="tkt_2"]');
  assert.ok(first && second);
  const next = boardState({ rev: 2 });
  next.data.tickets[1].title = "Two changed";
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: next } }));
  assert.equal(query(root, '[data-ticket-id="tkt_1"]'), first);
  assert.notEqual(query(root, '[data-ticket-id="tkt_2"]'), second);
  assert.match(query(root, '[data-ticket-id="tkt_2"]')?.textContent ?? "", /Two changed/);
});

test("a card moved to another column by a push stays in exactly that column", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  const next = boardState({ rev: 2 });
  next.data.tickets[1].stage = "in-progress";
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: next } }));
  const cards = queryAll(root, '[data-ticket-id="tkt_2"]');
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.parentElement?.closest(".column")?.getAttribute("data-column"), "in-progress");
  assert.equal(query(root, '[data-column="backlog"]')?.contains(cards[0]), false);
});

test("a live thread timestamp push does not reorder cards in a non-Backlog column", async (t) => {
  const initial = boardState();
  const first = ticket("tkt_r1", 1, { title: "First", stage: "review", stageAt: 10, updatedAt: 10, threads: [thread("thr_r1", "prj_1", { updatedAt: 10 })] });
  const second = ticket("tkt_r2", 2, { title: "Second", stage: "review", stageAt: 20, updatedAt: 20, threads: [thread("thr_r2", "prj_1", { updatedAt: 20 })] });
  initial.data.tickets = [first, second];
  const { root, window } = await mountBoard(t, initial);
  const order = () => [...queryAll(root, '[data-column="review"] [data-ticket-id]')].map((node) => node.getAttribute("data-ticket-id"));
  assert.deepEqual(order(), ["tkt_r1", "tkt_r2"]);
  const next = boardState({ rev: 2 });
  next.data.tickets = [
    { ...second, updatedAt: 500, threads: [{ ...second.threads[0], updatedAt: 500 }] },
    { ...first, updatedAt: 1, threads: [{ ...first.threads[0], updatedAt: 1 }] },
  ];
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: next } }));
  assert.deepEqual(order(), ["tkt_r1", "tkt_r2"]);
});

test("an error banner goes away when the next state is clean", async (t) => {
  const initial = boardState({ error: "database is locked" });
  const { root, window } = await mountBoard(t, initial);
  assert.match(root.textContent ?? "", /database is locked/);
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: boardState({ rev: 2 }) } }));
  assert.doesNotMatch(root.textContent ?? "", /database is locked/);
  assert.equal(query(root, ".error-banner"), null);
});

test("new ticket is visible in the toolbar and C opens the composer above the cards", async (t) => {
  const { document, window } = await mountBoard(t, boardState());
  const top = document.getElementById("new-ticket");
  assert.ok(top);
  assert.equal(top?.textContent, "+ New ticket");
  document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
  const composer = document.getElementById("new-ticket-composer");
  assert.ok(composer instanceof window.HTMLInputElement);
  assert.equal(document.activeElement?.id, "new-ticket-composer");
  const row = composer?.closest(".new-ticket-row");
  const body = row?.closest(".column")?.querySelector(".column-body");
  assert.ok(row && body);
  assert.equal(body.contains(row), false, "the composer stays above the scrolling cards");
});

test("opening a ticket shows a loading state until its detail arrives", async (t) => {
  const env = setupDom();
  const initial = boardState();
  env.window.kagan = {
    request(/** @type {any} */ message) {
      if (message.type === "boot" || message.type === "state") return Promise.resolve({ state: initial });
      if (message.type === "action" && message.name === "openTicket") return new Promise(() => {});
      return Promise.resolve({ ok: true });
    },
    post() {},
  };
  await import(moduleUrl("./board.js"));
  await flush();
  const root = env.document.getElementById("app");
  query(root, '[data-ticket-id="tkt_1"]')?.dispatchEvent(new env.window.MouseEvent("click", { bubbles: true }));
  assert.match(root.textContent ?? "", /Loading ticket/);
  assert.ok(env.document.getElementById("back-board"));
  t.after(() => env.dom.window.close());
});

test("a delete comment dialog starts on Cancel and keeps Tab inside", async (t) => {
  const detail = {
    ...ticket("tkt_1", 1, { title: "One", stage: "in-progress", description: "Body", threads: [] }),
    comments: [{ id: "cmt_1", body: "Hi", threadId: null, persona: null, githubLogin: null, createdAt: 1, updatedAt: 1 }],
    stageHistory: [], handoffSources: [], acceptanceCriteria: null, startProblem: null, daysInStage: null, ageWarnDays: 14,
    titleWarning: null, wip: null, backlogRank: null, parent: null, subTickets: [], blocks: [], archivedByDone: [], links: [], handoff: null,
  };
  const initial = boardState({ ticketId: "tkt_1", ticket: detail });
  const { document, window } = await mountBoard(t, initial);
  document.getElementById("tab-activity")?.click();
  document.getElementById("comment-delete:cmt_1")?.click();
  assert.equal(document.activeElement?.id, "cancel-delete-comment:cmt_1");
  const controls = [...queryAll(document, ".dialog button, .dialog select")];
  const last = controls.at(-1);
  last?.focus();
  last?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.id, "cancel-delete-comment:cmt_1");
});

test("the Reviews tab asks for reviews only when opened and shows its loading state", async (t) => {
  const detail = {
    ...ticket("tkt_1", 1, { title: "One", stage: "in-progress", description: "Body", threads: [] }),
    comments: [], stageHistory: [], handoffSources: [], acceptanceCriteria: null, startProblem: null, daysInStage: null,
    ageWarnDays: 14, titleWarning: null, wip: null, backlogRank: null, parent: null, subTickets: [], blocks: [],
    archivedByDone: [], links: [], handoff: null,
  };
  const initial = boardState({ ticketId: "tkt_1", ticket: detail });
  const { document, actions } = await mountBoard(t, initial, (message) => {
    if (message.name === "loadReviews") return { ok: true, state: { ...initial, rev: initial.rev + 1, reviewsLoading: true } };
    return { ok: true };
  });
  document.getElementById("tab-reviews")?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "loadReviews");
  assert.match(document.getElementById("app")?.textContent ?? "", /Loading changes/);
  assert.match(document.getElementById("app")?.textContent ?? "", /Checking pull requests/);
  assert.match(document.getElementById("app")?.textContent ?? "", /Loading repos/);
});

test("an empty column says so", async (t) => {
  const state = boardState();
  state.data.tickets = [];
  const { document } = await mountBoard(t, state);
  assert.match(document.getElementById("app")?.textContent ?? "", /No tickets yet/);
});

test("list thread rows carry thread ids and the error state offers Retry", async (t) => {
  const extra = [thread("thr_loose", "prj_1", { title: "Loose row" })];
  const state = listState({ extraThreads: extra });
  state.context.threadId = "thr_loose";
  const { document, window, root, actions } = await mountList(t, state);
  const loose = document.getElementById("row:thr_loose");
  assert.equal(loose?.getAttribute("data-thread-id"), "thr_loose");
  assert.equal(loose?.querySelector(".sidebar-row")?.getAttribute("data-current"), "true");
  const failed = { ...listState({ extraThreads: extra }), rev: 2, error: "database locked" };
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: failed } }));
  assert.match(root.textContent ?? "", /database locked/);
  assert.ok(document.getElementById("retry-list"));
  document.getElementById("dismiss-list-error")?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "dismissError");
});

test("a long menu gets a filter that narrows its rows and keeps arrows working", async () => {
  const { document, window } = setupDom();
  const { menuControl, applyPendingFocus } = await import(moduleUrl("./dom.js"));
  const ui = { menu: "long", pendingMenuFocus: "long", pendingFocusId: null };
  const items = Array.from({ length: 20 }, (_, index) => ({ label: `Item ${index}`, onSelect() {} }));
  const anchor = menuControl({ key: "long", id: "long-trigger", label: "Open", items, ui, render() {} });
  document.body.append(anchor);
  applyPendingFocus(ui);
  const filter = query(document, ".menu-filter");
  assert.ok(filter instanceof window.HTMLInputElement);
  assert.equal(document.activeElement, filter);
  filter.value = "Item 19";
  filter.dispatchEvent(new window.Event("input", { bubbles: true }));
  const shown = [...queryAll(document, ".kagan-menu-item")].filter((node) => !node.hidden).map((node) => node.textContent);
  assert.deepEqual(shown, ["Item 19"]);
  filter.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.textContent, "Item 19");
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

test("checklist items wrap inline markdown in one text flex child", async () => {
  setupDom();
  const { markdownView } = await import(moduleUrl("./markdown.js"));
  const view = markdownView("- [x] Verify `alpha`, `beta` and `gamma` with `delta`.\n- plain item\n", () => {});
  const task = view.querySelector("li.md-task");
  assert.ok(task);
  const children = [...task.children];
  assert.equal(children.length, 2, "only the checkbox and one wrapper are direct flex children");
  assert.equal(children[0].tagName, "INPUT");
  assert.equal(children[1].tagName, "SPAN");
  assert.equal(children[1].className, "md-task-text");
  assert.equal(task.querySelectorAll(":scope > code").length, 0);
  const wrapper = children[1];
  assert.deepEqual([...wrapper.querySelectorAll("code")].map((code) => code.textContent), ["alpha", "beta", "gamma", "delta"]);
  assert.equal(wrapper.textContent, "Verify alpha, beta and gamma with delta.");
  const plain = [...view.querySelectorAll("li")].find((item) => item.textContent === "plain item");
  assert.ok(plain);
  assert.equal(plain.querySelector(".md-task-text"), null);
});


async function realBoardState(seed, overrides = {}) {
  const projectId = `prj_page_${Math.random().toString(36).slice(2, 8)}`;
  threads.state.projects.push({ id: projectId, kind: "project", name: "Page", path: `/tmp/${projectId}`, sort: 1 });
  const seeded = seed ? await seed(projectId) : {};
  const data = await boardData.board([projectId], { compact: true });
  const rules = { [projectId]: await store.boardRules(projectId) };
  return boardState({ projects: [{ id: projectId, name: "Page" }], projectId, data, rules, ...seeded, ...overrides });
}

test("a compact board moves a ready story, a bug, an agent's pending move and a Done ticket", async (t) => {
  /** @type {any} */ let story;
  /** @type {any} */ let bug;
  /** @type {any} */ let pending;
  /** @type {any} */ let done;
  const initial = await realBoardState(async (projectId) => {
    story = await store.createTicket({ projectId, title: "Ready story", kind: "story", description: "## Acceptance criteria\n\n- [ ] One\n" });
    bug = await store.createTicket({ projectId, title: "Filled bug", kind: "bug", stage: "in-progress", description: "## Steps to reproduce\nDo it\n\n## Expected\nWorks\n\n## Actual\nFails\n" });
    pending = await store.createTicket({ projectId, title: "Pending story", kind: "story", description: "## Acceptance criteria\n\n- [x] Done\n" });
    await store.proposeMove(pending.id, "in-progress");
    done = await store.createTicket({ projectId, title: "Done ticket", kind: "task" });
    threads.addThread("thr_page_done", { projectId, title: "Done work" });
    await store.attach(done.id, "thr_page_done");
    await store.moveTicket(done.id, "done", "wont-do");
  });
  /** @type {Map<string, any>} */
  const compact = new Map(initial.data.tickets.map((ticket) => [ticket.id, ticket]));
  assert.equal(compact.get(story.id).description, undefined);
  assert.equal(compact.get(story.id).startProblem, null);
  assert.equal(compact.get(done.id).archivedByDone.length, 1);
  const { document, window, actions } = await mountBoard(t, initial);

  document.getElementById(`card-menu:${story.id}`)?.click();
  const move = [...queryAll(document, ".menu-stage-pill")].find((node) => node.dataset.stage === "in-progress");
  assert.ok(move);
  move.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "finishMove");
  assert.equal(actions.at(-1)?.payload.id, story.id);
  assert.equal(actions.at(-1)?.payload.stage, "in-progress");

  const beforeDrag = actions.length;
  dragStart(query(document, `[data-ticket-id="${bug.id}"]`));
  const column = query(document, '[data-column="review"]');
  dragOver(column, 50);
  drop(column, 50);
  await flush();
  assert.equal(actions.length, beforeDrag + 1);
  assert.equal(actions.at(-1)?.name, "finishMove");
  assert.equal(actions.at(-1)?.payload.id, bug.id);
  assert.equal(actions.at(-1)?.payload.stage, "review");

  document.getElementById(`card:${pending.id}:accept-move`)?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "finishMove");
  assert.equal(actions.at(-1)?.payload.id, pending.id);
  assert.equal(actions.at(-1)?.payload.stage, "in-progress");

  document.getElementById(`card-menu:${done.id}`)?.click();
  const reopen = [...queryAll(document, ".menu-stage-pill")].find((node) => node.dataset.stage === "in-progress");
  reopen?.click();
  await flush();
  assert.equal(actions.some((action) => action.name === "finishMove" && action.payload.id === done.id), false, "Done is locked");
  assert.equal(document.getElementById(`cancel-move:${done.id}`), null, "Done is locked, so no move dialog opens");
});

test("the search field keeps its text and keyboard while filtering", async (t) => {
  /** @type {any} */ let match;
  /** @type {any} */ let other;
  const initial = await realBoardState(async (projectId) => {
    match = await store.createTicket({ projectId, title: "number 12", kind: "task" });
    other = await store.createTicket({ projectId, title: "Something else", kind: "task" });
  });
  const { root, document, window } = await mountBoard(t, initial);
  const search = document.getElementById("board-search");
  assert.ok(search instanceof window.HTMLInputElement);
  search.focus();
  let typed = "";
  for (const ch of "number 12") {
    typed += ch;
    search.value = typed;
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(document.activeElement, search, `focus stays after ${typed}`);
    assert.equal(search.value, typed);
  }
  assert.ok(query(root, `[data-ticket-id="${match.id}"]`));
  assert.equal(query(root, `[data-ticket-id="${other.id}"]`), null);
});

test("quick add clears after a save, sends only the new title and keeps a draft across a push", async (t) => {
  const initial = await realBoardState();
  const { document, window, actions } = await mountBoard(t, initial);
  document.getElementById("new-ticket")?.click();
  const composer = document.getElementById("new-ticket-composer");
  assert.ok(composer instanceof window.HTMLInputElement);
  assert.equal(document.activeElement, composer);
  composer.value = "Quick A";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flush();
  assert.equal(actions.at(-1)?.name, "createTicket");
  assert.equal(actions.at(-1)?.payload.title, "Quick A");
  assert.equal(composer.value, "");
  assert.equal(document.getElementById("new-ticket-composer"), composer);
  assert.equal(document.activeElement, composer);

  composer.value = "Quick B";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flush();
  assert.equal(actions.at(-1)?.payload.title, "Quick B");

  composer.value = "A draft";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: { ...initial, rev: initial.rev + 1 } } }));
  assert.equal(document.getElementById("new-ticket-composer"), composer);
  assert.equal(document.activeElement, composer);
  assert.equal(composer.value, "A draft");
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.getElementById("new-ticket-composer"), null);
  assert.equal(document.activeElement?.id, "new-ticket");
});

test("the loose thread menu opens with its five actions and runs New ticket", async (t) => {
  let looseId = "";
  const initial = await realBoardState(async (projectId) => {
    looseId = "thr_page_loose";
    threads.addThread(looseId, { projectId, title: "Loose work" });
  }, { looseOpen: true });
  const { document, actions } = await mountBoard(t, initial);
  const trigger = document.getElementById(`loose-menu:${looseId}`);
  assert.ok(trigger);
  trigger.click();
  const labels = [...queryAll(document, ".kagan-menu-item")].map((node) => node.textContent);
  assert.deepEqual(labels, ["Open thread", "New ticket", "Start in progress", "Add to ticket…", "Archive thread"]);
  const item = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "New ticket");
  item?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "createThreadTicket");
  assert.deepEqual(actions.at(-1)?.payload, { threadId: looseId, stage: "backlog" });
});

test("a form over Nothing matches opens, and clearing the search brings the columns back", async (t) => {
  let ticketId;
  const initial = await realBoardState(async (projectId) => {
    ticketId = (await store.createTicket({ projectId, title: "Back on the board", kind: "task" })).id;
  });
  const { root, document, window } = await mountBoard(t, initial);
  const search = /** @type {HTMLInputElement} */ (document.getElementById("board-search"));
  search.value = "zzzz";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.match(root.textContent ?? "", /Nothing matches/);
  document.getElementById("rules")?.click();
  assert.ok(document.getElementById("save-rules"));
  assert.match(document.getElementById("app")?.textContent ?? "", /Board rules/);
  search.value = "";
  search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.ok(query(root, `[data-ticket-id="${ticketId}"]`));
  assert.ok(document.getElementById("save-rules"), "the open form stays above the columns");
  document.getElementById("cancel-form")?.click();
  assert.equal(document.getElementById("save-rules"), null);
  assert.ok(query(root, `[data-ticket-id="${ticketId}"]`));
});

test("the loose count in the toolbar follows a pushed state", async (t) => {
  let projectId;
  const initial = await realBoardState(async (id) => {
    projectId = id;
    threads.addThread("thr_loose_one", { projectId: id, title: "One" });
  });
  const { document, window } = await mountBoard(t, initial);
  assert.equal(document.getElementById("loose-toggle")?.textContent, "1 loose");
  threads.addThread("thr_loose_two", { projectId, title: "Two" });
  const data = await boardData.board([projectId], { compact: true });
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: { ...initial, rev: initial.rev + 1, data } } }));
  assert.equal(document.getElementById("loose-toggle")?.textContent, "2 loose");
});

test("Escape in a card dialog returns focus to the card, and All tickets returns it too", async (t) => {
  let ticketId;
  const initial = await realBoardState(async (projectId) => {
    ticketId = (await store.createTicket({ projectId, title: "Focus card", kind: "task" })).id;
  });
  const { document, window } = await mountBoard(t, initial);
  document.getElementById(`card-menu:${ticketId}`)?.click();
  const remove = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Delete ticket…");
  remove?.click();
  assert.ok(document.getElementById(`cancel-delete:${ticketId}`));
  query(document, ".dialog-backdrop")?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.id, `ticket:${ticketId}`);

  const detail = await boardData.detail(ticketId);
  let state = { ...initial, rev: 10 };
  const mounted = await mountBoard(t, initial, (message) => {
    if (message.name === "openTicket") {
      state = { ...initial, rev: 11, ticketId, ticket: detail };
      return { ok: true, state };
    }
    if (message.name === "closeTicket") {
      state = { ...initial, rev: 12, ticketId: null, ticket: null };
      return { ok: true, state };
    }
    return { ok: true };
  });
  query(mounted.document, `[data-ticket-id="${ticketId}"]`)?.click();
  await flush();
  assert.equal(mounted.document.activeElement?.id, "back-board");
  mounted.document.getElementById("back-board")?.click();
  await flush();
  assert.equal(mounted.document.activeElement?.id, `ticket:${ticketId}`);
});

test("a card at rest stays quiet but keeps Start thread and Show threads in its menu", async (t) => {
  /** @type {any} */ let quiet;
  /** @type {any} */ let working;
  /** @type {any} */ let bare;
  const initial = await realBoardState(async (projectId) => {
    bare = await store.createTicket({ projectId, title: "Bare ticket", kind: "task" });
    quiet = await store.createTicket({ projectId, title: "Quiet threads", kind: "task" });
    working = await store.createTicket({ projectId, title: "Working threads", kind: "task" });
    threads.addThread("thr_quiet", { projectId, title: "Quiet work", status: "idle" });
    threads.addThread("thr_working", { projectId, title: "Running work", status: "active" });
    threads.addEvent("thr_working", { type: "turn.started" });
    await store.attach(quiet.id, "thr_quiet");
    await store.attach(working.id, "thr_working");
  });
  const { root, document } = await mountBoard(t, initial);
  assert.equal(root.textContent?.includes("Start a thread"), false);
  assert.equal(document.getElementById(`threads:${quiet.id}`), null);
  const threadToggle = document.getElementById(`threads:${working.id}`);
  assert.equal(threadToggle?.textContent, "1 working");
  assert.equal(threadToggle?.querySelector(".card-thread-dot")?.getAttribute("data-active"), "true");
  assert.ok(threadToggle?.querySelector(".card-thread-chevron"));
  document.getElementById(`card-menu:${bare.id}`)?.click();
  const start = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Start thread…");
  assert.ok(start);
  document.getElementById(`card-menu:${quiet.id}`)?.click();
  const show = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Show 1 thread");
  assert.ok(show);
  show.click();
  assert.ok(document.getElementById(`card-thread:thr_quiet`));
});

test("quick add clears on Enter, keeps letters, and creates fast titles in order", async (t) => {
  const initial = await realBoardState();
  const { document, window, actions } = await mountBoard(t, initial, (message) => {
    if (message.name === "createTicket") return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 30));
    return { ok: true };
  });
  document.getElementById("new-ticket")?.click();
  const composer = document.getElementById("new-ticket-composer");
  assert.ok(composer instanceof window.HTMLInputElement);
  composer.value = "Alpha";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  composer.value = "Beta";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  assert.equal(composer.value, "", "the box is clear on Enter");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(actions.filter((action) => action.name === "createTicket").map((action) => action.payload.title), ["Alpha", "Beta"]);
  assert.equal(composer.value, "");
});

test("a failed quick add brings its title back without losing what was typed since", async (t) => {
  const initial = await realBoardState();
  /** @type {(result: any) => void} */
  let fail = () => {};
  const { document, window } = await mountBoard(t, initial, (message) => {
    if (message.name === "createTicket") return new Promise((resolve) => { fail = resolve; });
    return { ok: true };
  });
  document.getElementById("new-ticket")?.click();
  const composer = document.getElementById("new-ticket-composer");
  assert.ok(composer instanceof window.HTMLInputElement);
  composer.value = "Alpha";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  composer.value = "Beta";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(typeof fail, "function");
  fail({ ok: false, error: "database locked" });
  await flush();
  await flush();
  assert.equal(composer.value, "Alpha Beta");
});

test("Move to Done asks for a thread moved to another project, running or idle", async (t) => {
  /** @type {any} */ let running;
  /** @type {any} */ let idle;
  const initial = await realBoardState(async (projectId) => {
    running = await store.createTicket({ projectId, title: "Running moved", kind: "task", stage: "review" });
    idle = await store.createTicket({ projectId, title: "Idle moved", kind: "task", stage: "review" });
    threads.addThread("thr_moved_running", { projectId, title: "Moved running", status: "active" });
    threads.addThread("thr_moved_idle", { projectId, title: "Moved idle", status: "idle" });
    await store.attach(running.id, "thr_moved_running");
    await store.attach(idle.id, "thr_moved_idle");
    threads.state.threads.get("thr_moved_running").projectId = "prj_elsewhere";
    threads.state.threads.get("thr_moved_idle").projectId = "prj_elsewhere";
  });
  const { document, window, actions } = await mountBoard(t, initial);
  for (const ticket of [running, idle]) {
    document.getElementById(`card-menu:${ticket.id}`)?.click();
    const item = [...queryAll(document, ".menu-stage-pill")].find((node) => node.dataset.stage === "done");
    assert.ok(item, `Move to Done for ${ticket.title}`);
    item.click();
    await flush();
    assert.ok(document.getElementById(`cancel-done:${ticket.id}`), `Done asks for ${ticket.title}`);
    assert.equal(actions.some((action) => action.name === "finishMove" && action.payload.id === ticket.id), false);
    query(document, ".dialog-backdrop")?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }
});

test("a failed action error has Dismiss, and a refresh never clears it", async (t) => {
  const initial = await realBoardState();
  const { document, actions } = await mountBoard(t, initial);
  const { panelController } = await import(moduleUrl("../web-panel.js"));
  const state = { busy: false, error: "", attached: true };
  let panel;
  panel = panelController({
    panel: "board",
    state,
    snapshot: () => ({ rev: 1 }),
    refresh: async () => { state.error = ""; },
  });
  const failed = await panel.act(async () => {
    panel.scheduleRefresh();
    throw new Error("Couldn't restore thread thr_two: gone");
  });
  await flush();
  assert.equal(failed.ok, false);
  assert.match(state.error, /thr_two/);
  panel.dismissError();
  assert.equal(state.error, "");
  void document;
  void actions;
});

test("the error banner offers Dismiss", async (t) => {
  const initial = boardState({ error: "Couldn't restore thread thr_1" });
  const { document, actions } = await mountBoard(t, initial);
  assert.match(document.getElementById("app")?.textContent ?? "", /thr_1/);
  document.getElementById("dismiss-error")?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "dismissError");
});

test("More holds Repos and Rules only on a narrow screen, and focus returns to More", async (t) => {
  const wide = await mountBoard(t, boardState());
  assert.equal(wide.document.getElementById("board-more"), null, "empty More is not drawn on a wide screen");
  assert.ok(wide.document.getElementById("repos"));
  assert.ok(wide.document.getElementById("rules"));

  const initial = await realBoardState();
  const { document, window, actions } = await mountBoard(t, initial, undefined, 280);
  const more = document.getElementById("board-more");
  assert.ok(more);
  more.focus();
  more.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  const labels = [...queryAll(document, ".kagan-menu-item")].map((node) => node.textContent);
  assert.deepEqual(labels.slice(0, 2), ["Repos", "Rules"]);
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.id, "board-more");
  document.getElementById("board-more")?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  const rules = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Rules");
  rules?.click();
  await flush();
  assert.ok(document.getElementById("save-rules"));
  assert.ok(document.activeElement?.closest(".form-card"), "opening Rules from More moves focus into the modal");
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.getElementById("save-rules"), null);
  assert.equal(document.activeElement?.id, "board-more");
  void actions;
});

test("a parent card shows sub-ticket progress, blocked marks and opens parent, blocker and issue from its menu", async (t) => {
  /** @type {any} */ let parent;
  /** @type {any} */ let child;
  /** @type {any} */ let blocker;
  /** @type {any} */ let issue;
  const initial = await realBoardState(async (projectId) => {
    parent = await store.createTicket({ projectId, title: "Parent", kind: "task" });
    blocker = await store.createTicket({ projectId, title: "Blocker", kind: "task" });
    child = await store.createTicket({ projectId, title: "Child", kind: "task", parentId: parent.id });
    await store.blockTicket(child.id, blocker.id);
    issue = await store.createTicket({ projectId, title: "Issue", kind: "task", issue: { repo: "owner/name", number: 7, url: "https://example.test/7" } });
  });
  const { document, actions } = await mountBoard(t, initial, (message) => {
    if (message.name === "openTicket") return { ok: true, state: { ...initial, rev: initial.rev + 1 } };
    return { ok: true };
  });
  assert.match(document.getElementById(`ticket:${parent.id}`)?.textContent ?? "", /0 of 1 sub-ticket done/);
  assert.match(document.getElementById(`ticket:${child.id}`)?.textContent ?? "", /Blocked #/);
  const choose = (id, label) => {
    document.getElementById(`card-menu:${id}`)?.click();
    const item = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === label);
    assert.ok(item, label);
    item.click();
  };
  choose(child.id, `Open parent #${parent.number}`);
  await flush();
  assert.deepEqual([actions.at(-1)?.name, actions.at(-1)?.payload.ticketId], ["openTicket", parent.id]);
  choose(child.id, `Open blocker #${blocker.number}`);
  await flush();
  assert.deepEqual([actions.at(-1)?.name, actions.at(-1)?.payload.ticketId], ["openTicket", blocker.id]);
  choose(issue.id, "Open issue owner/name#7");
  await flush();
  assert.deepEqual([actions.at(-1)?.name, actions.at(-1)?.payload.url], ["openUrl", "https://example.test/7"]);
});

test("a card saved copy notices a changed startProblem", async (t) => {
  let ticketId;
  let projectId;
  let ticket;
  const initial = await realBoardState(async (id) => {
    projectId = id;
    ticket = await store.createTicket({ projectId: id, title: "Bug", kind: "bug", description: "## Steps to reproduce\nDo it\n\n## Expected\nWorks\n\n## Actual\nFails\n" });
    ticketId = ticket.id;
    await store.proposeMove(ticket.id, "in-progress");
  });
  const { root, document, window, actions } = await mountBoard(t, initial);
  const before = query(root, `[data-ticket-id="${ticketId}"]`);
  await store.editTicket(ticketId, { description: "## Steps to reproduce\nDo it\n\n## Expected\nWorks\n" });
  const data = await boardData.board([projectId], { compact: true });
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: { ...initial, rev: initial.rev + 1, data } } }));
  const after = query(root, `[data-ticket-id="${ticketId}"]`);
  assert.notEqual(after, before);
  document.getElementById(`card:${ticketId}:accept-move`)?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "toast");
  assert.match(actions.at(-1)?.payload.message ?? "", /Can't start/);
  void ticket;
});

test("a cancelled drag during a push leaves no card dimmed", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  const original = query(root, '[data-ticket-id="tkt_1"]');
  dragStart(original);
  assert.equal(original.classList.contains("dimmed"), true);
  const next = boardState({ rev: 2 });
  next.data.tickets[0].title = "One changed";
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: next } }));
  const replacement = query(root, '[data-ticket-id="tkt_1"]');
  assert.notEqual(replacement, original);
  assert.equal(replacement.classList.contains("dimmed"), true);
  original.dispatchEvent(new window.Event("dragend", { bubbles: true }));
  await flush();
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.classList.contains("dimmed"), false);
  assert.equal(root.classList.contains("dragging"), false);
});

test("a card menu action keeps focus on the card where it now is", async (t) => {
  let id;
  const initial = await realBoardState(async (projectId) => {
    id = (await store.createTicket({ projectId, title: "Focus menu", kind: "task" })).id;
  });
  const { document } = await mountBoard(t, initial);
  document.getElementById(`card-menu:${id}`)?.click();
  const top = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Move to top");
  top?.click();
  await flush();
  assert.equal(document.activeElement?.id, `ticket:${id}`);
});

/** Push a new state, as kagan does after any thread event. */
function pushState(window, state) {
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state } }));
}
const press = (window, target, key) => target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const menuItem = (document, label) => [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === label);
function typeTitle(window, composer, title) {
  composer.value = title;
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  press(window, composer, "Enter");
}

test("a dialog opened from a menu holds the keyboard, and Escape closes it", async (t) => {
  let id;
  const initial = await realBoardState(async (projectId) => {
    id = (await store.createTicket({ projectId, title: "Dialogs", kind: "task", stage: "review" })).id;
    await store.createTicket({ projectId, title: "Peer", kind: "task" });
    threads.addThread("thr_dialogs", { projectId, title: "Live" });
    await store.attach(id, "thr_dialogs");
  });
  const { document, window } = await mountBoard(t, initial);
  for (const label of ["Done", "Won't do", "Delete ticket…"]) {
    document.getElementById(`card-menu:${id}`)?.click();
    const item = menuItem(document, label);
    assert.ok(item, `${label} is in ${[...queryAll(document, ".kagan-menu-item")].map((node) => node.textContent).join(", ")}`);
    item.click();
    assert.ok(document.activeElement?.closest(".dialog"), `${label} moves the focus into its dialog`);
    press(window, document.activeElement, "Escape");
    assert.equal(query(document, ".dialog"), null, `Escape closes ${label}`);
    assert.equal(document.activeElement?.id, `ticket:${id}`);
  }
});

test("a dialog about a loose thread gives the focus back to the thread's menu button", async (t) => {
  const { document, window } = await mountBoard(t, boardState({ looseOpen: true }));
  document.getElementById("loose-menu:thr_1")?.click();
  menuItem(document, "Add to ticket…").click();
  assert.equal(document.activeElement?.id, "attach-thread:thr_1");
  press(window, document.activeElement, "Escape");
  assert.equal(document.activeElement?.id, "loose-menu:thr_1");
});

test("a refresh keeps the focus in an open menu", async (t) => {
  const state = boardState({ projects: [{ id: "prj_1", name: "One" }, { id: "prj_3", name: "Three" }, { id: "prj_2", name: "Two" }] });
  const { document, window } = await mountBoard(t, state);
  document.getElementById("board-more")?.click();
  press(window, document.activeElement, "ArrowDown");
  assert.equal(document.activeElement?.textContent, "Also show Two");
  pushState(window, { ...state, rev: 2 });
  assert.equal(document.activeElement?.textContent, "Also show Two");
  pushState(window, { ...state, rev: 3, shown: ["prj_2"] });
  assert.equal(document.activeElement?.textContent, "Hide Two", "the same project keeps the focus");
  pushState(window, { ...state, rev: 4, projects: state.projects.slice(0, 2) });
  assert.equal(document.activeElement?.textContent, "Also show Three", "an item that is gone gives the focus to the menu's first item");
  press(window, document.activeElement, "Escape");
  assert.equal(query(document, ".kagan-menu"), null);
  assert.equal(document.activeElement?.id, "board-more");
});

test("a refresh keeps the words in a menu's filter, and opening it again starts empty", async (t) => {
  const projects = Array.from({ length: 20 }, (_, i) => ({ id: `prj_${i + 1}`, name: `Extra ${i + 1}` }));
  const state = boardState({ projects });
  const { document, window } = await mountBoard(t, state);
  document.getElementById("board-more")?.click();
  const filter = /** @type {HTMLInputElement} */ (document.activeElement);
  filter.value = "Extra 20";
  filter.dispatchEvent(new window.Event("input", { bubbles: true }));
  pushState(window, { ...state, rev: 2 });
  const after = /** @type {HTMLInputElement} */ (document.activeElement);
  assert.equal(after.value, "Extra 20");
  assert.equal([...queryAll(document, ".kagan-menu-item")].filter((node) => !node.hidden).length, 1);
  document.getElementById("board-more")?.click();
  document.getElementById("board-more")?.click();
  assert.equal(/** @type {HTMLInputElement} */ (document.activeElement).value, "");
});

test("a refresh keeps what is typed in Rules, and Save returns to its button", async (t) => {
  const state = boardState();
  const { document, window } = await mountBoard(t, state);
  document.getElementById("rules")?.click();
  const limit = /** @type {HTMLInputElement} */ (document.getElementById("rule-wip-limit"));
  limit.focus();
  limit.value = "1";
  limit.dispatchEvent(new window.Event("input", { bubbles: true }));
  pushState(window, { ...state, rev: 2 });
  assert.equal(document.activeElement?.id, "rule-wip-limit");
  assert.equal(/** @type {HTMLInputElement} */ (document.activeElement).value, "1");
  document.getElementById("save-rules")?.focus();
  document.getElementById("save-rules")?.click();
  await flush();
  assert.equal(document.activeElement?.id, "rules");
});

test("Start thread, Import issue and Edit ticket leave the focus on the page", async (t) => {
  const one = ticket("tkt_1", 1, { title: "One", comments: [], subTickets: [], stageHistory: [], handoffSources: [] });
  const state = boardState({ repos: ["a/b"] });
  const { document, window } = await mountBoard(t, state, (message) => {
    if (message.name === "prepare") return { ok: true, state: { ...state, rev: 5, ticketId: "tkt_1", ticket: one, prepared: { nonce: 1, form: "start", personas: [], persona: "" } } };
    return { ok: true };
  });
  document.getElementById("import-issue")?.focus();
  document.getElementById("import-issue")?.click();
  document.getElementById("cancel-form")?.focus();
  document.getElementById("cancel-form")?.click();
  assert.equal(document.activeElement?.id, "import-issue");
  document.getElementById("card-menu:tkt_1")?.click();
  menuItem(document, "Start thread…").click();
  await flush();
  assert.equal(document.activeElement?.id, "thread-prompt");
  press(window, document.activeElement, "Escape");
  assert.equal(document.activeElement?.id, "back-board");
  document.getElementById("edit-ticket")?.click();
  document.getElementById("cancel-form")?.focus();
  document.getElementById("cancel-form")?.click();
  assert.equal(document.activeElement?.id, "edit-ticket");
});

test("quick add waits for a running action and then adds each title", async (t) => {
  const state = boardState();
  let running = true;
  let rev = 1;
  const { document, window, actions } = await mountBoard(t, state, (message) => {
    if (message.name !== "createTicket") return { ok: true };
    rev += 1;
    return running ? { ok: false, busy: true, state: { ...state, rev, busy: true } } : { ok: true, state: { ...state, rev } };
  });
  document.getElementById("new-ticket")?.click();
  const composer = /** @type {HTMLInputElement} */ (document.getElementById("new-ticket-composer"));
  typeTitle(window, composer, "Alpha");
  await flush();
  typeTitle(window, composer, "Beta");
  await flush();
  assert.equal(composer.value, "");
  assert.equal(composer.placeholder, "Waiting to add 2…");
  running = false;
  actions.length = 0;
  rev += 1;
  pushState(window, { ...state, rev, busy: false });
  await flush();
  assert.deepEqual(actions.map((action) => action.payload), [
    { title: "Alpha", projectId: "prj_1", waited: true },
    { title: "Beta", projectId: "prj_1", waited: true },
  ]);
  assert.equal(composer.placeholder, "Title");
  typeTitle(window, composer, "Gamma");
  await flush();
  assert.equal(actions.at(-1)?.payload.waited, false, "a title added at once clears the last error");
});

test("a waiting title goes to the project it was typed in", async (t) => {
  const state = boardState({ projects: [{ id: "prj_1", name: "One" }, { id: "prj_2", name: "Two" }] });
  const { document, window, actions } = await mountBoard(t, state);
  document.getElementById("new-ticket")?.click();
  pushState(window, { ...state, rev: 2, busy: true });
  typeTitle(window, document.getElementById("new-ticket-composer"), "Alpha");
  actions.length = 0;
  pushState(window, { ...state, rev: 3, projectId: "prj_2" });
  await flush();
  assert.deepEqual(actions.map((action) => action.payload), [{ title: "Alpha", projectId: "prj_1", waited: true }]);
});

test("a thread that starts leaves the keyboard where the person now types", async (t) => {
  const one = ticket("tkt_1", 1, { title: "One", comments: [], subTickets: [], stageHistory: [], handoffSources: [] });
  const state = boardState({ ticketId: "tkt_1", ticket: one });
  let started = () => {};
  const { document, window } = await mountBoard(t, state, (message) => {
    if (message.name === "prepare") return { ok: true, state: { ...state, rev: 5, prepared: { nonce: 1, form: "start", personas: [], persona: "" } } };
    if (message.name === "startThread") return new Promise((resolve) => { started = () => resolve({ ok: true }); });
    return { ok: true };
  });
  for (const moved of [true, false]) {
    pushState(window, { ...state, rev: moved ? 2 : 6 });
    const opener = [...queryAll(document, "button")].find((node) => /^Start (a )?thread/.test(node.textContent ?? ""));
    assert.ok(opener?.id);
    opener.focus();
    opener.click();
    await flush();
    if (!document.getElementById("submit-thread")) pushState(window, { ...state, rev: 7, prepared: { nonce: 2, form: "start", personas: [], persona: "" } });
    document.getElementById("submit-thread")?.focus();
    document.getElementById("submit-thread")?.click();
    if (moved) document.getElementById("back-board")?.focus();
    started();
    await flush();
    await flush();
    assert.equal(document.getElementById("submit-thread"), null, "the form is closed");
    assert.equal(document.activeElement?.id, moved ? "back-board" : opener.id);
  }
});

test("when the focused control goes away the letter keys still work", async (t) => {
  const state = boardState();
  const { document, window } = await mountBoard(t, state);
  const id = state.data.tickets[0].id;
  document.getElementById(`card-menu:${id}`)?.focus();
  assert.equal(document.activeElement?.id, `card-menu:${id}`);
  pushState(window, { ...state, rev: 2, data: { ...state.data, tickets: state.data.tickets.slice(1) } });
  assert.equal(document.activeElement?.id, "new-ticket");
  press(window, document.activeElement, "c");
  assert.equal(document.activeElement?.id, "new-ticket-composer");
  assert.equal(/** @type {HTMLInputElement} */ (document.getElementById("board-search")).value, "");
});

test("accepting a suggested ticket keeps the focus on its card", async (t) => {
  let id;
  const initial = await realBoardState(async (projectId) => {
    id = (await store.createTicket({ projectId, title: "Pending", kind: "story", description: "## Acceptance criteria\n\n- [x] Done\n" })).id;
    await store.proposeMove(id, "in-progress");
  });
  const { document, window } = await mountBoard(t, initial);
  const accept = document.getElementById(`card:${id}:accept-move`);
  assert.ok(accept);
  accept.focus();
  const tickets = initial.data.tickets.map((item) => ({ ...item, pendingStage: null }));
  pushState(window, { ...initial, rev: initial.rev + 1, data: { ...initial.data, tickets } });
  assert.equal(document.getElementById(`card:${id}:accept-move`), null);
  assert.equal(document.activeElement?.id, `ticket:${id}`);
});

test("only a start that worked closes its form, and never another one", async (t) => {
  const one = ticket("tkt_1", 1, { title: "One", comments: [], subTickets: [], stageHistory: [], handoffSources: [] });
  const state = boardState({ ticketId: "tkt_1", ticket: one });
  let finish = (_ok) => {};
  const { document, window } = await mountBoard(t, state, (message) => {
    if (message.name === "startThread") return new Promise((resolve) => { finish = (ok) => resolve({ ok }); });
    return { ok: true };
  });
  const type = (node, text) => { node.value = text; node.dispatchEvent(new window.Event("input", { bubbles: true })); };
  pushState(window, { ...state, rev: 2, prepared: { nonce: 1, form: "start", personas: [], persona: "" } });
  type(document.getElementById("thread-prompt"), "A long prompt");
  document.getElementById("submit-thread")?.focus();
  document.getElementById("submit-thread")?.click();
  pushState(window, { ...state, rev: 3, busy: true });
  assert.equal(document.activeElement?.closest(".form-card") !== null, true, "the focus stays in the form while it starts");
  finish(false);
  await flush();
  assert.equal(/** @type {HTMLTextAreaElement} */ (document.getElementById("thread-prompt")).value, "A long prompt");
  pushState(window, { ...state, rev: 4 });
  document.getElementById("submit-thread")?.click();
  document.getElementById("cancel-form")?.click();
  document.getElementById("edit-ticket")?.click();
  type(document.getElementById("ticket-title-input"), "Half typed");
  finish(true);
  await flush();
  assert.equal(/** @type {HTMLInputElement} */ (document.getElementById("ticket-title-input")).value, "Half typed");
});

const GATE_FIXTURE = {
  prj_1: {
    "backlog->in-progress": [{ type: "ticket-shape" }],
    "in-progress->review": [
      { type: "clean-worktree" },
      { type: "unproven-completion" },
      { type: "receipt", path: ".git/verify.json" },
    ],
    "review->in-progress": [{ type: "max-fix-rounds" }],
    "review->done": [
      { type: "review-verdict" },
      { type: "unproven-completion" },
      { type: "acceptance-criteria-complete" },
    ],
  },
};

function transitionState(id, overrides = {}) {
  return {
    ticketId: id, projectId: "prj_1", from: "backlog", to: "in-progress", actor: "supervisor",
    stage: "running", checks: [], error: "", startedAt: 1000, updatedAt: 2000, ...overrides,
  };
}

test("a server transition renders a quiet inline inset, progress rule, destination highlight and pinned blocked state", async (t) => {
  let cleared = false;
  const { root, document, window, actions } = await mountBoard(t, boardState(), (message) => {
    if (message.name === "dismissTransition") {
      cleared = true;
      return { ok: true, state: boardState({ rev: 9 }) };
    }
    return { ok: true };
  });
  const running = boardState({
    rev: 2,
    gates: GATE_FIXTURE,
    transitions: {
      tkt_1: transitionState("tkt_1", {
        stage: "running",
        checks: [
          { gate: "ticket-shape", status: "pass", detail: "Title and ticket shape are valid", durationMs: 12 },
          { gate: "clean-worktree", status: "running", detail: null, durationMs: null },
          { gate: "receipt", status: "pending", detail: null, durationMs: null },
        ],
      }),
    },
  });
  pushState(window, running);
  let card = query(root, '[data-ticket-id="tkt_1"]');
  assert.ok(card);
  assert.equal(card.dataset.transitionState, "running");
  assert.equal(card.classList.contains("transition-running"), true);
  const inset = query(card, ".gate-transition");
  assert.ok(inset);
  assert.equal(inset.getAttribute("aria-live"), "polite");
  assert.equal(inset.querySelector(".gate-actor")?.textContent, "Supervisor");
  assert.equal(inset.querySelector(".gate-destination")?.textContent, "Moving to In progress");
  const checks = queryAll(inset, ".gate-check");
  assert.deepEqual(checks.map((check) => check.dataset.status), ["pass", "running", "pending"]);
  assert.deepEqual(checks.map((check) => check.querySelector(".gate-name")?.textContent), ["ticket-shape", "clean-worktree", "receipt"]);
  assert.equal(checks[0].querySelector(".gate-elapsed")?.textContent, "12 ms");
  assert.equal(checks[0].querySelector(".gate-detail")?.textContent, "Title and ticket shape are valid");
  const progress = query(inset, ".gate-progress");
  assert.equal(progress?.getAttribute("data-state"), "running");
  assert.equal(query(inset, ".gate-progress-bar")?.style.width, "33%");
  assert.equal(query(root, '[data-column="in-progress"]')?.classList.contains("transition-target"), true);
  assert.equal(query(root, '[data-column="backlog"]')?.classList.contains("transition-target"), false);

  const blockedState = boardState({
    rev: 3,
    gates: GATE_FIXTURE,
    transitions: {
      tkt_1: transitionState("tkt_1", {
        stage: "blocked",
        error: "Acceptance criteria missing",
        checks: [
          { gate: "ticket-shape", status: "fail", detail: "Acceptance criteria missing", durationMs: 4 },
          { gate: "clean-worktree", status: "pass", detail: "git status clean", durationMs: 7 },
        ],
      }),
    },
  });
  pushState(window, blockedState);
  card = query(root, '[data-ticket-id="tkt_1"]');
  assert.equal(card.dataset.transitionState, "blocked");
  assert.equal(card.classList.contains("card-rebound"), true);
  const blockedInset = query(card, ".gate-transition");
  assert.ok(blockedInset);
  assert.equal(blockedInset.dataset.state, "blocked");
  assert.equal(queryAll(blockedInset, ".gate-check").length, 1, "only the failing check stays pinned");
  assert.equal(query(blockedInset, ".gate-check")?.dataset.status, "fail");
  assert.equal(blockedInset.querySelector(".gate-status-word")?.textContent, "Failed");
  assert.match(blockedInset.textContent ?? "", /Acceptance criteria missing/);
  assert.equal(blockedInset.querySelector(".gate-progress")?.getAttribute("data-state"), "failed");
  assert.equal(query(root, '[data-column="in-progress"]')?.classList.contains("transition-target"), false, "a blocked move does not highlight the destination");
  const dismiss = document.getElementById("gate-dismiss:tkt_1");
  assert.ok(dismiss);
  dismiss.click();
  await flush();
  assert.equal(cleared, true);
  assert.equal(actions.at(-1)?.name, "dismissTransition");
  assert.deepEqual(actions.at(-1)?.payload, { ticketId: "tkt_1" });
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.dataset.transitionState, undefined);
  assert.equal(query(root, '[data-ticket-id="tkt_1"] .gate-transition'), null);
});

test("a passed transition glides the one card across columns with FLIP and shows the quiet completion note", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  window.HTMLElement.prototype.getBoundingClientRect = function getRect() {
    const column = this.closest && this.closest(".column") ? this.closest(".column").getAttribute("data-column") : "";
    const left = column === "in-progress" ? 320 : 0;
    return { left, top: 0, right: left + 100, bottom: 100, width: 100, height: 100, x: left, y: 0, toJSON() { return {}; } };
  };
  const passed = boardState({
    rev: 2,
    transitions: {
      tkt_1: transitionState("tkt_1", {
        stage: "passed",
        actor: "you",
        checks: [{ gate: "ticket-shape", status: "pass", detail: "Title and ticket shape are valid", durationMs: 3 }],
      }),
    },
  });
  passed.data.tickets[0].stage = "in-progress";
  pushState(window, passed);
  const cards = queryAll(root, '[data-ticket-id="tkt_1"]');
  assert.equal(cards.length, 1, "the card is never duplicated across columns");
  const card = cards[0];
  assert.equal(card.closest(".column")?.getAttribute("data-column"), "in-progress");
  assert.equal(query(root, '[data-column="backlog"]')?.contains(card), false);
  assert.equal(card.dataset.transitionState, "passed");
  assert.equal(card.classList.contains("card-gliding"), true);
  assert.equal(card.style.getPropertyValue("--card-glide-x"), "-320px");
  const body = card.closest(".column-body");
  assert.equal(body?.classList.contains("glide-unclip"), true, "the column body unclips the gliding card");
  const note = card.querySelector(".gate-transition .gate-complete-note");
  assert.equal(note?.textContent, "Moved to In progress · 1 check passed");
  assert.equal(card.querySelector(".gate-check"), null);
  assert.equal(query(root, '[data-column="in-progress"]')?.classList.contains("transition-target"), true);
  await new Promise((resolve) => setTimeout(resolve, 280));
  assert.equal(card.classList.contains("card-gliding"), false);
  assert.equal(card.style.getPropertyValue("--card-glide-x"), "");
  assert.equal(card.style.getPropertyValue("--card-glide-y"), "");
  assert.equal(body?.classList.contains("glide-unclip"), false, "the unclip is removed once the glide ends");
});

test("a mid-glide re-render does not re-capture the transformed card rect", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  window.HTMLElement.prototype.getBoundingClientRect = function getRect() {
    const column = this.closest && this.closest(".column") ? this.closest(".column").getAttribute("data-column") : "";
    const left = this.classList && this.classList.contains("card-gliding") ? 160 : column === "in-progress" ? 320 : 0;
    return { left, top: 0, right: left + 100, bottom: 100, width: 100, height: 100, x: left, y: 0, toJSON() { return {}; } };
  };
  const transition = transitionState("tkt_1", {
    stage: "passed",
    actor: "you",
    checks: [{ gate: "ticket-shape", status: "pass", detail: "Title and ticket shape are valid", durationMs: 3 }],
  });
  const passed = boardState({ rev: 2, transitions: { tkt_1: transition } });
  passed.data.tickets[0].stage = "in-progress";
  pushState(window, passed);
  const first = query(root, '[data-ticket-id="tkt_1"]');
  assert.equal(first.classList.contains("card-gliding"), true);
  assert.equal(first.style.getPropertyValue("--card-glide-x"), "-320px");
  const rerender = boardState({ rev: 3, transitions: { tkt_1: transition } });
  rerender.data.tickets[0].stage = "in-progress";
  rerender.data.tickets[0].title = "One renamed";
  pushState(window, rerender);
  const second = query(root, '[data-ticket-id="tkt_1"]');
  assert.notEqual(second, first);
  assert.equal(second.classList.contains("card-gliding"), false, "the transformed mid-flight rect is not reused as a new origin");
  assert.equal(second.style.getPropertyValue("--card-glide-x"), "");
  await new Promise((resolve) => setTimeout(resolve, 280));
});

test("a blocked transition rebounds once per updatedAt and not on later re-renders", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  const blocked = (rev, updatedAt, title) => {
    const state = boardState({
      rev,
      transitions: {
        tkt_1: transitionState("tkt_1", {
          stage: "blocked",
          updatedAt,
          error: "Acceptance criteria missing",
          checks: [{ gate: "ticket-shape", status: "fail", detail: "Acceptance criteria missing", durationMs: 4 }],
        }),
      },
    });
    state.data.tickets[0].title = title;
    return state;
  };
  pushState(window, blocked(2, 2000, "One"));
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.classList.contains("card-rebound"), true);
  pushState(window, blocked(3, 2000, "One renamed"));
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.classList.contains("card-rebound"), false, "a re-render of the same blocked transition does not replay the rebound");
  pushState(window, blocked(4, 3000, "One blocked again"));
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.classList.contains("card-rebound"), true, "a new blocked transition rebounds once");
});

test("prefers-reduced-motion skips the card glide and keeps the final state immediately", async (t) => {
  const { root, window } = await mountBoard(t, boardState());
  window.matchMedia = (query) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  });
  window.HTMLElement.prototype.getBoundingClientRect = function getRect() {
    const column = this.closest && this.closest(".column") ? this.closest(".column").getAttribute("data-column") : "";
    const left = column === "in-progress" ? 320 : 0;
    return { left, top: 0, right: left + 100, bottom: 100, width: 100, height: 100, x: left, y: 0, toJSON() { return {}; } };
  };
  const passed = boardState({
    rev: 2,
    transitions: {
      tkt_1: transitionState("tkt_1", {
        stage: "passed",
        checks: [{ gate: "ticket-shape", status: "pass", detail: "Title and ticket shape are valid", durationMs: 3 }],
      }),
    },
  });
  passed.data.tickets[0].stage = "in-progress";
  pushState(window, passed);
  const card = query(root, '[data-ticket-id="tkt_1"]');
  assert.ok(card);
  assert.equal(card.closest(".column")?.getAttribute("data-column"), "in-progress");
  assert.equal(card.classList.contains("card-gliding"), false);
  assert.equal(card.style.getPropertyValue("--card-glide-x"), "");
  assert.equal(card.querySelector(".gate-complete-note")?.textContent, "Moved to In progress · 1 check passed");
});

test("awaiting-archive handoff shows its error once and the ticket inset stays inside its container", async (t) => {
  const job = { status: "awaiting-archive", consolidate: false, done: 1, total: 2, error: "Archive thr_1 first" };
  const cardState = boardState({
    data: { tickets: [ticket("tkt_1", 1, { title: "Handoff", rank: 1, handoff: job })], loose: [] },
  });
  const { root } = await mountBoard(t, cardState);
  const card = query(root, '[data-ticket-id="tkt_1"]');
  assert.equal((card?.textContent ?? "").match(/Archive thr_1 first/g)?.length, 1, "the error renders once");
  assert.ok(card?.querySelector(".handoff-transition .gate-transition-error"));

  const detail = {
    ...ticket("tkt_1", 1, { title: "Handoff", stage: "in-progress", threads: [], handoff: job }),
    comments: [], stageHistory: [], handoffSources: [], acceptanceCriteria: null, startProblem: null, daysInStage: null,
    ageWarnDays: 14, titleWarning: null, wip: null, backlogRank: null, parent: null, subTickets: [], blocks: [],
    archivedByDone: [], links: [],
  };
  const env = await mountBoard(t, boardState({ ticketId: "tkt_1", ticket: detail }));
  const handoff = query(env.root, ".ticket-section .handoff-state");
  assert.ok(handoff);
  assert.ok(handoff.querySelector(".handoff-transition .gate-progress"));
  assert.equal((handoff.textContent ?? "").match(/Archive thr_1 first/g)?.length, 1);
});

test("active handoff phases render with the same quiet step inset", async (t) => {
  const { root, document, window } = await mountBoard(t, boardState());
  const phases = ["requested", "collecting", "spawning", "verifying", "awaiting-archive"];
  let rev = 1;
  for (const status of phases) {
    rev += 1;
    const job = { status, consolidate: status === "collecting", done: 1, total: 2, error: "" };
    const state = boardState({
      rev,
      data: { tickets: [ticket("tkt_1", 1, { title: "Handoff", rank: 1, handoff: job })], loose: [] },
    });
    pushState(window, state);
    const card = query(root, '[data-ticket-id="tkt_1"]');
    const inset = card ? query(card, ".handoff-transition") : null;
    if (!inset) assert.fail(status);
    assert.equal(inset.dataset.phase, status);
    const checks = queryAll(inset, ".gate-check");
    assert.deepEqual(checks.map((check) => check.dataset.gate), phases);
    const at = phases.indexOf(status);
    assert.deepEqual(
      checks.map((check) => check.dataset.status),
      phases.map((_, index) => index < at ? "pass" : index === at ? "running" : "pending"),
    );
    assert.ok(inset.querySelector(".gate-progress"));
    if (status === "collecting") assert.match(inset.textContent ?? "", /Consolidating 1 of 2/);
    if (status === "awaiting-archive") {
      assert.ok(document.getElementById("card:tkt_1:archive-sources"));
      assert.match(card.textContent ?? "", /Some handoff sources are still live/);
    } else {
      assert.equal(document.getElementById("card:tkt_1:archive-sources"), null);
    }
  }
});

test("column header check counts open a clean gate popover on wide and narrow boards", async (t) => {
  for (const width of [1024, 520]) {
    const state = boardState({ gates: GATE_FIXTURE });
    const { root, document, window } = await mountBoard(t, state, undefined, width);
    const review = document.getElementById("column-checks:review");
    assert.ok(review);
    assert.equal(review.hidden, false);
    assert.equal(review.textContent, "3 checks");
    assert.match(review.title, /clean-worktree/);
    assert.equal(review.classList.contains("kagan-chip"), false);
    assert.ok(review.querySelector(".column-checks-icon"));
    const reviewHeading = query(root, '[data-column="review"] .column-heading');
    assert.ok(reviewHeading?.querySelector(".column-heading-main .column-count"), "count sits beside the column title, not colliding with checks");
    assert.equal(document.getElementById("column-checks:in-progress")?.textContent, "2 checks");
    assert.equal(document.getElementById("column-checks:done")?.textContent, "3 checks");
    assert.equal(/** @type {HTMLElement} */ (document.getElementById("column-checks:backlog")).hidden, true);
    review.click();
    let popover = query(root, ".column-gates-popover");
    assert.ok(popover, `popover opens at ${width}px`);
    assert.equal(popover.getAttribute("role"), "dialog");
    assert.deepEqual(
      [...popover.querySelectorAll(".column-gates-line")].map((line) => line.textContent),
      ["In progress → Review: clean-worktree, unproven-completion, receipt (.git/verify.json)"],
    );
    assert.equal(review.getAttribute("aria-expanded"), "true");
    document.getElementById("column-checks:in-progress")?.click();
    popover = query(root, ".column-gates-popover");
    assert.equal(queryAll(root, ".column-gates-popover").length, 1);
    assert.deepEqual(
      [...popover.querySelectorAll(".column-gates-line")].map((line) => line.textContent),
      ["Backlog → In progress: ticket-shape", "Review → In progress: max-fix-rounds"],
    );
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(query(root, ".column-gates-popover"), null);
    assert.equal(document.activeElement?.id, "column-checks:in-progress");
    document.getElementById("column-checks:done")?.click();
    assert.ok(query(root, ".column-gates-popover"));
    root.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(query(root, ".column-gates-popover"), null);
  }
});

test("transition CSS uses native light/dark tokens, quiet motion timings and reduced-motion rules", async () => {
  const boardCss = await readFile(new URL("./board.css", import.meta.url), "utf8");
  const orchestratorCss = await readFile(new URL("./orchestrator.css", import.meta.url), "utf8");
  assert.match(boardCss, /\.ticket-card\.card-gliding\s*\{[^}]*220ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  assert.match(boardCss, /\.ticket-card\.card-gliding\s*\{[^}]*z-index:\s*\d+/);
  assert.match(boardCss, /\.column-body\.glide-unclip\s*\{[^}]*overflow:\s*visible/);
  assert.match(boardCss, /\.handoff-state\s*\{[^}]*position:\s*relative/);
  assert.match(boardCss, /\.ticket-card\.card-rebound\s*\{[^}]*180ms ease-out/);
  assert.match(boardCss, /\.column\.transition-target\s*\{[^}]*var\(--accent\)/);
  assert.match(boardCss, /\.column-checks\s*\{[^}]*font-size: var\(--text-caption\)/);
  assert.match(boardCss, /\.column-gates-popover\s*\{[^}]*var\(--surface\)[^}]*var\(--line\)/);
  assert.match(boardCss, /@container \(max-width: 46rem\)/);
  assert.match(boardCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*animation: none;[\s\S]*transition: none;/);
  assert.match(orchestratorCss, /\.gate-progress\s*\{[^}]*height: 2px/);
  assert.match(orchestratorCss, /\.gate-progress\[data-state="failed"\] \.gate-progress-bar\s*\{[^}]*var\(--failed\)/);
  assert.match(orchestratorCss, /\.gate-transition\[data-state="passed"\]\s*\{[^}]*gate-complete 2s/);
  assert.match(orchestratorCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*\.gate-transition[\s\S]*animation: none;[\s\S]*transition: none;/);
  const gateCss = orchestratorCss.slice(orchestratorCss.indexOf("/* Quiet gate and handoff steps"));
  for (const css of [boardCss, orchestratorCss]) {
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "the board uses Kagan tokens instead of hardcoded colors");
  }
  for (const css of [boardCss, gateCss]) {
    assert.doesNotMatch(css, /text-transform:\s*uppercase/, "no uppercase eyebrow labels in the gate UI");
    assert.doesNotMatch(css, /glow/i, "no neon glow");
  }
});

test("card metadata hides 0d age, formats acceptance progress cleanly, and keeps menu-open visible", async (t) => {
  const now = Date.now();
  const fresh = ticket("tkt_fresh", 22, {
    stage: "in-progress",
    kind: "bug",
    stageAt: now - 1000,
    acceptanceCriteria: { done: 0, total: 4 },
    projectId: "prj_1",
  });
  const aged = ticket("tkt_aged", 23, {
    stage: "review",
    kind: "story",
    stageAt: now - 3 * 24 * 60 * 60 * 1000,
    acceptanceCriteria: { done: 4, total: 4 },
    projectId: "prj_2",
  });
  const state = boardState({
    projects: [{ id: "prj_1", name: "kagan" }, { id: "prj_2", name: "plugins" }],
    shown: ["prj_2"],
    data: { tickets: [fresh, aged], loose: [] },
  });
  const { root, document } = await mountBoard(t, state);
  const freshCard = query(root, '[data-ticket-id="tkt_fresh"]');
  const agedCard = query(root, '[data-ticket-id="tkt_aged"]');
  assert.ok(freshCard && agedCard);
  assert.equal(freshCard.querySelector(".card-ac")?.textContent, "0/4");
  assert.equal(freshCard.querySelector(".card-ac")?.getAttribute("data-complete"), "false");
  assert.equal(freshCard.querySelector(".card-age"), null, "0d age noise is hidden");
  assert.equal(freshCard.querySelector(".card-kind")?.getAttribute("data-kind"), "bug");
  assert.equal(agedCard.querySelector(".card-ac")?.textContent, "4/4");
  assert.equal(agedCard.querySelector(".card-ac")?.getAttribute("data-complete"), "true");
  assert.equal(agedCard.querySelector(".card-age")?.textContent, "3d");
  assert.equal(agedCard.querySelector(".card-repo")?.textContent, "plugins");

  document.getElementById("card-menu:tkt_fresh")?.click();
  assert.equal(query(root, '[data-ticket-id="tkt_fresh"]')?.classList.contains("menu-open"), true);
});

test("an active ACP thread with busy=false does not spin or show working, and updates immediately when busy flips", async (t) => {
  const idleActive = ticket("tkt_acp_idle", 30, {
    stage: "in-progress",
    threads: [thread("thr_acp_1", "prj_1", { title: "Alive idle ACP", status: "active", busy: false })],
  });
  const busyActive = ticket("tkt_acp_busy", 31, {
    stage: "in-progress",
    threads: [thread("thr_acp_2", "prj_1", { title: "Working ACP", status: "active", busy: true })],
  });
  const initial = boardState({ data: { tickets: [idleActive, busyActive], loose: [] } });
  const { root, document, window } = await mountBoard(t, initial);

  // Idle active ACP thread does not show a working footer bar.
  assert.equal(document.getElementById("threads:tkt_acp_idle"), null);
  // Expanding it via the card menu renders a calm idle status mark (not data-status="active").
  document.getElementById("card-menu:tkt_acp_idle")?.click();
  const show = [...queryAll(document, ".kagan-menu-item")].find((node) => node.textContent === "Show 1 thread");
  show?.click();
  const idleMark = query(root, '[data-ticket-id="tkt_acp_idle"] .card-thread-row .kagan-status');
  assert.equal(idleMark?.dataset.status, "idle");

  // Busy active ACP thread DOES show working footer and spins when expanded.
  const busyToggle = document.getElementById("threads:tkt_acp_busy");
  assert.equal(busyToggle?.textContent, "1 working");
  assert.equal(busyToggle?.querySelector(".card-thread-dot")?.getAttribute("data-active"), "true");
  busyToggle?.click();
  const busyMark = query(root, '[data-ticket-id="tkt_acp_busy"] .card-thread-row .kagan-status');
  assert.equal(busyMark?.dataset.status, "active");

  // Pushing a state update where the turn ended stops the spinner immediately (cardSignature tracks busy).
  const ended = boardState({
    rev: 2,
    data: {
      tickets: [
        idleActive,
        ticket("tkt_acp_busy", 31, {
          stage: "in-progress",
          threads: [thread("thr_acp_2", "prj_1", { title: "Working ACP", status: "active", busy: false })],
        }),
      ],
      loose: [],
    },
  });
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: ended } }));
  const afterEndMark = query(root, '[data-ticket-id="tkt_acp_busy"] .card-thread-row .kagan-status');
  assert.equal(afterEndMark?.dataset.status, "idle");
  assert.equal(document.getElementById("threads:tkt_acp_busy")?.querySelector(".card-thread-dot")?.getAttribute("data-active"), "false");
});

test("board forms open as modal dialogs and dismiss via Escape, backdrop click, close button, and Cancel", async (t) => {
  const { root, document, window } = await mountBoard(t, boardState());
  const backdrop = query(root, ".board-form-backdrop");
  assert.ok(backdrop);
  assert.equal(backdrop.hidden, true);

  // Open Board rules from toolbar trigger.
  const rulesBtn = document.getElementById("rules");
  assert.ok(rulesBtn);
  rulesBtn.focus();
  rulesBtn.click();
  assert.equal(backdrop.hidden, false);
  const card = query(backdrop, ".form-card");
  assert.ok(card);
  assert.equal(card.getAttribute("role"), "dialog");
  assert.equal(card.getAttribute("aria-modal"), "true");
  assert.equal(card.getAttribute("aria-labelledby"), "form-dialog-title");
  assert.equal(document.getElementById("form-dialog-title")?.textContent, "Board rules");
  assert.ok(document.getElementById("close-form"));

  // Clicking inside the dialog does not dismiss it.
  card.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(backdrop.hidden, false);
  assert.ok(document.getElementById("save-rules"));

  // Clicking the dimmed backdrop outside the dialog dismisses it and restores focus.
  backdrop.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(backdrop.hidden, true);
  assert.equal(document.getElementById("save-rules"), null);
  assert.equal(document.activeElement?.id, "rules");

  // Escape dismisses the modal and restores focus to trigger.
  rulesBtn.click();
  assert.equal(backdrop.hidden, false);
  document.getElementById("rule-warn-days")?.focus();
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(backdrop.hidden, true);
  assert.equal(document.activeElement?.id, "rules");

  // Linked repos opens as modal with inline flex row and dismisses via close button and Cancel.
  const reposBtn = document.getElementById("repos");
  assert.ok(reposBtn);
  reposBtn.focus();
  reposBtn.click();
  assert.equal(backdrop.hidden, false);
  assert.equal(document.getElementById("form-dialog-title")?.textContent, "Linked repos");
  const repoInput = document.getElementById("repo-input");
  const linkBtn = document.getElementById("link-repo");
  assert.ok(repoInput && linkBtn);
  assert.equal(linkBtn.textContent, "Link");
  assert.equal(repoInput.closest(".form-inline-row"), linkBtn.closest(".form-inline-row"));
  assert.ok(repoInput.closest(".form-inline-row"));

  document.getElementById("close-form")?.click();
  assert.equal(backdrop.hidden, true);
  assert.equal(document.activeElement?.id, "repos");

  reposBtn.click();
  assert.equal(backdrop.hidden, false);
  document.getElementById("cancel-form")?.click();
  assert.equal(backdrop.hidden, true);
  assert.equal(document.activeElement?.id, "repos");
});

test("board form modals move initial focus inside the dialog and trap Tab cycling", async (t) => {
  const { root, document, window } = await mountBoard(t, boardState({ repos: ["kagan-sh/plugins"] }));

  // Rules modal focuses its first input on open and traps Tab / Shift+Tab.
  document.getElementById("rules")?.focus();
  document.getElementById("rules")?.click();
  assert.equal(document.activeElement?.id, "rule-warn-days");
  const controls = queryAll(root, ".board-form-backdrop .form-card button:not(:disabled), .board-form-backdrop .form-card input:not(:disabled)");
  assert.ok(controls.length >= 4);
  const first = controls[0];
  const last = controls.at(-1);
  assert.ok(first && last);
  last.focus();
  last.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, first, "Tab from last modal control wraps to first");
  first.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, last, "Shift+Tab from first modal control wraps to last");
  document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(document.activeElement?.id, "rules");

  // Linked repos modal focuses its repo input on open.
  document.getElementById("repos")?.focus();
  document.getElementById("repos")?.click();
  assert.equal(document.activeElement?.id, "repo-input");
  document.getElementById("close-form")?.click();
  assert.equal(document.activeElement?.id, "repos");

  // Import issue modal focuses its search input on open.
  document.getElementById("import-issue")?.focus();
  document.getElementById("import-issue")?.click();
  assert.equal(document.activeElement?.id, "issue-query");
  document.getElementById("cancel-form")?.click();
  assert.equal(document.activeElement?.id, "import-issue");
});

test("modal form and inline repo row CSS keep columns fixed and prevent button truncation", async () => {
  const boardCss = await readFile(new URL("./board.css", import.meta.url), "utf8");
  assert.match(boardCss, /\.board-form-backdrop\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/);
  assert.match(boardCss, /\.board-form-backdrop \.form-card\s*\{[^}]*max-height:/);
  assert.match(boardCss, /\.form-card \.form-inline-row input\[type="text"\]\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;[^}]*width:\s*auto;/);
  assert.match(boardCss, /\.form-card \.form-inline-row \.kagan-button\s*\{[^}]*flex:\s*none;[^}]*flex-shrink:\s*0;/);
  assert.match(boardCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*\.board-form-backdrop\.modal-enter/);
});

test("cards render minimal PR & CI strip, hairline progress bar when pending, and update via cardSignature", async (t) => {
  const pendingTicket = ticket("tkt_pr_pending", 10, {
    title: "Pending CI",
    stage: "in-progress",
    pr: {
      number: 465,
      title: "Add CI progress bar",
      url: "https://github.com/kagan-sh/plugins/pull/465",
      state: "OPEN",
      isDraft: false,
      checks: { total: 22, passed: 18, pending: 4, failed: 0, skipped: 0, pendingNames: ["e2e", "macos"], failedNames: [] },
    },
  });
  const passingTicket = ticket("tkt_pr_pass", 11, {
    title: "Passing CI",
    stage: "review",
    pr: {
      number: 466,
      title: "Clean refactor",
      url: "https://github.com/kagan-sh/plugins/pull/466",
      state: "OPEN",
      isDraft: false,
      checks: { total: 8, passed: 8, pending: 0, failed: 0, skipped: 0, pendingNames: [], failedNames: [] },
    },
  });
  const failingTicket = ticket("tkt_pr_fail", 12, {
    title: "Failing CI",
    stage: "review",
    pr: {
      number: 467,
      title: "Broken lint",
      url: "https://github.com/kagan-sh/plugins/pull/467",
      state: "OPEN",
      isDraft: true,
      checks: { total: 10, passed: 7, pending: 2, failed: 1, skipped: 0, pendingNames: ["build"], failedNames: ["lint"] },
    },
  });
  const plainTicket = ticket("tkt_no_pr", 13, { title: "No PR", stage: "backlog", pr: null });

  const initial = boardState({
    data: { tickets: [pendingTicket, passingTicket, failingTicket, plainTicket], loose: [] },
  });
  const { root, document, window, actions } = await mountBoard(t, initial);

  // Pending card: clickable PR link, 18/22 checks, tooltip, and 2px hairline progress bar.
  const pendingCard = query(root, '[data-ticket-id="tkt_pr_pending"]');
  assert.ok(pendingCard);
  const pendingStrip = query(pendingCard, ".card-pr");
  assert.ok(pendingStrip);
  assert.equal(query(pendingStrip, ".card-pr-number")?.textContent, "PR #465");
  assert.equal(query(pendingStrip, ".card-pr-summary")?.textContent, "18/22 checks");
  assert.match(pendingStrip.title, /Pending: e2e, macos/);
  const bar = query(pendingStrip, ".card-pr-progress");
  assert.ok(bar);
  assert.equal(bar.getAttribute("role"), "progressbar");
  assert.equal(bar.getAttribute("aria-valuenow"), "18");
  assert.equal(bar.getAttribute("aria-valuemax"), "22");
  const fill = query(bar, ".card-pr-progress-fill");
  assert.equal(fill?.style.width, "82%");

  // Clicking the PR link opens the PR URL instead of opening the ticket.
  document.getElementById("card-pr:tkt_pr_pending")?.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "openUrl");
  assert.equal(actions.at(-1)?.payload.url, "https://github.com/kagan-sh/plugins/pull/465");

  // Passing card: "Checks passed", no pending progress bar.
  const passingCard = query(root, '[data-ticket-id="tkt_pr_pass"]');
  assert.equal(query(passingCard, ".card-pr-summary")?.textContent, "Checks passed");
  assert.equal(query(passingCard, ".card-pr-progress"), null);

  // Failing + pending card: failed tone on both status and progress bar, failed check in tooltip.
  const failingCard = query(root, '[data-ticket-id="tkt_pr_fail"]');
  assert.equal(query(failingCard, ".card-pr-status")?.dataset.tone, "failed");
  assert.equal(query(failingCard, ".card-pr-summary")?.textContent, "8/10 · 1 failed");
  assert.equal(query(failingCard, ".card-pr-progress")?.dataset.tone, "failed");
  assert.match(query(failingCard, ".card-pr")?.title ?? "", /Failed: lint/);

  // Card without PR renders no PR strip.
  assert.equal(query(root, '[data-ticket-id="tkt_no_pr"] .card-pr'), null);

  // Updating CI counts via state push rebuilds only the changed card (cardSignature includes PR).
  const next = boardState({
    rev: 2,
    data: {
      tickets: [
        {
          ...pendingTicket,
          pr: {
            ...pendingTicket.pr,
            checks: { total: 22, passed: 22, pending: 0, failed: 0, skipped: 0, pendingNames: [], failedNames: [] },
          },
        },
        passingTicket,
        failingTicket,
        plainTicket,
      ],
      loose: [],
    },
  });
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: next } }));
  const updatedPending = query(root, '[data-ticket-id="tkt_pr_pending"]');
  assert.notEqual(updatedPending, pendingCard, "changed CI counts rebuild the card");
  assert.equal(query(updatedPending, ".card-pr-summary")?.textContent, "Checks passed");
  assert.equal(query(updatedPending, ".card-pr-progress"), null);
  assert.equal(query(root, '[data-ticket-id="tkt_pr_pass"]'), passingCard, "unchanged PR card keeps its DOM node");
  // Pending card with skipped checks aligns summary text, aria-valuenow, and fill width.
  const skippedPending = ticket("tkt_pr_skip", 14, {
    title: "Skipped + Pending CI",
    stage: "in-progress",
    pr: {
      number: 469,
      title: "Docs skipped",
      url: "https://github.com/kagan-sh/plugins/pull/469",
      state: "OPEN",
      isDraft: false,
      checks: { total: 10, passed: 5, skipped: 2, pending: 3, failed: 0, pendingNames: ["e2e"], failedNames: [] },
    },
  });
  const withSkipped = boardState({
    rev: 3,
    data: { tickets: [skippedPending], loose: [] },
  });
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state: withSkipped } }));
  const skippedCard = query(root, '[data-ticket-id="tkt_pr_skip"]');
  assert.equal(query(skippedCard, ".card-pr-summary")?.textContent, "7/10 checks");
  assert.equal(query(skippedCard, ".card-pr-progress")?.getAttribute("aria-valuenow"), "7");
  assert.equal(query(skippedCard, ".card-pr-progress-fill")?.style.width, "70%");
});

test("ticket detail view surfaces clickable PR link and ordered per-check breakdown", async (t) => {
  const detail = {
    ...ticket("tkt_1", 1, { title: "One", stage: "review", description: "Body", threads: [] }),
    pr: {
      repo: "kagan-sh/plugins",
      number: 465,
      title: "Add CI progress bar",
      url: "https://github.com/kagan-sh/plugins/pull/465",
      state: "OPEN",
      isDraft: false,
      checks: {
        total: 4,
        passed: 1,
        pending: 1,
        failed: 1,
        skipped: 1,
        items: [
          { name: "typecheck", state: "passed" },
          { name: "docs", state: "skipped" },
          { name: "e2e", state: "pending" },
          { name: "lint", state: "failed" },
        ],
      },
    },
    comments: [], stageHistory: [], handoffSources: [], acceptanceCriteria: null, startProblem: null,
    daysInStage: null, ageWarnDays: 14, titleWarning: null, wip: null, backlogRank: null,
    parent: null, subTickets: [], blocks: [], archivedByDone: [], links: [], handoff: null,
  };
  const { root, document, actions } = await mountBoard(t, boardState({ ticketId: "tkt_1", ticket: detail }));
  const link = document.getElementById("ticket-pr-link");
  assert.ok(link);
  assert.match(link.textContent ?? "", /PR #465/);
  link.click();
  await flush();
  assert.equal(actions.at(-1)?.name, "openUrl");
  assert.equal(actions.at(-1)?.payload.url, "https://github.com/kagan-sh/plugins/pull/465");

  // Ordered: failed -> pending -> passed -> skipped.
  const rows = queryAll(root, ".ticket-pr-check").map((node) => `${node.dataset.state}:${node.querySelector(".ticket-pr-check-name")?.textContent}`);
  assert.deepEqual(rows, ["failed:lint", "pending:e2e", "passed:typecheck", "skipped:docs"]);
  assert.ok(query(root, ".ticket-pr-surface .card-pr-progress"));
});

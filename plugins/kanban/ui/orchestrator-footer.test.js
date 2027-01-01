// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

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
    lastReadAt: 0, latestAttentionAt: 0, archivedAt: null, createdAt: 1, updatedAt: 1, ...extra,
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
  return {
    rev: 1, busy: false, error: "", note: "", projects: [{ id: "prj_1", name: "One" }],
    projectId: "prj_1", shown: [], looseOpen: false,
    data: { tickets: [t1], loose: [thread("thr_other", "prj_1", { title: "Other" })] },
    rules: { prj_1: { ageWarnDays: 14, wipLimit: null } },
    gates: { prj_1: { "backlog->in-progress": [{ type: "ticket-shape" }, { type: "clean-worktree" }] } },
    orchestrator: {
      projectId: "prj_1", mode: "supervised", modeEpoch: 3, supervisorThreadId: "thr_sup",
      supervisorState: "active",
      supervisor: { id: "thr_sup", title: "Orchestrator", status: "active", state: "active", updatedAt: 1 },
      threads: [{ id: "thr_sup", title: "Orchestrator", status: "active" }, { id: "thr_other", title: "Other", status: "idle" }],
      messages: [{ id: "m1", role: "assistant", text: "Watching the board", at: 1000 }],
      error: "",
    },
    repos: [], ticketId: null, ticket: null, briefing: null, seenAt: 0, pulls: [], pullsError: null,
    ticketRepos: [], changes: [], prepared: null, requestedMove: null, requestedStart: null, ...overrides,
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

function pushState(window, state) {
  window.dispatchEvent(new window.CustomEvent("kagan", { detail: { type: "state", state } }));
}

function dragStart(el) {
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  const dataTransfer = { data: {}, setData(key, value) { this.data[key] = value; }, effectAllowed: "", dropEffect: "" };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  el.dispatchEvent(event);
}

function dragOver(el, y) {
  const event = new Event("dragover", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientY", { value: y });
  Object.defineProperty(event, "dataTransfer", { value: { dropEffect: "" } });
  el.dispatchEvent(event);
}

function drop(el, y) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientY", { value: y });
  el.dispatchEvent(event);
}

test("orchestrator footer collapses, expands, sends chat and supports shortcuts", async (t) => {
  const { root, document, window, actions, last } = await mountBoard(t, boardState());
  const footer = query(root, ".orchestrator-footer");
  assert.ok(footer);
  assert.equal(query(footer, ".orchestrator-dot")?.dataset.state, "active");
  assert.equal(footer.querySelector(".orchestrator-state")?.textContent, "Idle");
  assert.equal(footer.querySelector(".orchestrator-mode-badge")?.textContent, "supervised");
  assert.match(footer.querySelector(".orchestrator-title")?.textContent ?? "", /Orchestrator/);
  assert.ok(footer.querySelector(".orchestrator-bar #orchestrator-open-thread"));
  const toggle = /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-toggle"));
  assert.equal(toggle.textContent, "Show chat");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(document.getElementById("orchestrator-drawer"), null);

  toggle.click();
  await flush();
  assert.equal(document.getElementById("orchestrator-toggle")?.textContent, "Hide chat");
  assert.equal(document.getElementById("orchestrator-toggle")?.getAttribute("aria-expanded"), "true");
  const drawer = document.getElementById("orchestrator-drawer");
  assert.ok(drawer);
  assert.equal(drawer.querySelector(".orchestrator-drawer-head"), null);
  assert.equal(drawer.querySelector(".orchestrator-setup"), null);
  const log = drawer.querySelector(".orchestrator-chat");
  assert.equal(log?.getAttribute("role"), "log");
  assert.equal(log?.getAttribute("aria-live"), "polite");
  assert.match(drawer.textContent ?? "", /Watching the board/);

  const input = /** @type {HTMLTextAreaElement} */ (document.getElementById("orchestrator-input"));
  assert.equal(input.rows, 1);
  assert.equal(input.placeholder, "Message orchestrator…");
  assert.match(drawer.querySelector(".orchestrator-composer-hint")?.textContent ?? "", /Enter to send/);
  assert.ok(document.getElementById("orchestrator-resize-handle"));
  input.value = "Hello from the board";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(actions.some((action) => action.name === "sendOrchestrator"), false);
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flush();
  assert.equal(last()?.name, "sendOrchestrator");
  assert.equal(last()?.payload.message, "Hello from the board");

  const freshInput = /** @type {HTMLTextAreaElement} */ (document.getElementById("orchestrator-input"));
  freshInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await flush();
  assert.equal(document.getElementById("orchestrator-drawer"), null);
  assert.equal(document.getElementById("orchestrator-toggle")?.getAttribute("aria-expanded"), "false");
});

test("orchestrator setup switches mode, attaches a thread and starts a new thread", async (t) => {
  const { root, document, window, actions, last } = await mountBoard(t, boardState());
  const setupButton = /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-setup"));
  setupButton.click();
  await flush();
  const setupPanel = document.getElementById("orchestrator-setup-panel");
  assert.ok(setupPanel);
  assert.equal(setupPanel.querySelector(".tiny"), null);
  assert.equal(query(document, ".orchestrator-chat"), null);
  assert.equal(query(document, ".orchestrator-composer"), null);
  assert.equal(document.getElementById("orchestrator-setup")?.getAttribute("aria-expanded"), "true");
  assert.equal(document.getElementById("orchestrator-mode:supervised")?.getAttribute("aria-pressed"), "true");
  const auto = /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-mode:auto"));
  auto.click();
  await flush();
  assert.equal(last()?.name, "setMode");
  assert.equal(last()?.payload.mode, "auto");

  const select = /** @type {HTMLSelectElement} */ (document.getElementById("orchestrator-thread-select"));
  select.value = "thr_other";
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  await flush();
  assert.equal(last()?.name, "attachSupervisor");
  assert.equal(last()?.payload.threadId, "thr_other");

  const start = /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-start"));
  start.click();
  await flush();
  assert.equal(last()?.name, "startOrchestrator");
  assert.ok(query(root, ".orchestrator-footer"));
  assert.ok(actions.some((action) => action.name === "setMode"));
});

test("orchestrator setup and chat are mutually exclusive and chat renders safe markdown", async (t) => {
  const state = boardState();
  state.orchestrator.messages = [
    { id: "m1", role: "assistant", text: "**Or** use `setup`\n\n- one\n- two", at: 1000 },
    { id: "m2", role: "user", text: "<img src=x onerror=alert(1)>", at: 1001 },
  ];
  const { document, window, last } = await mountBoard(t, state);
  const byId = (id) => /** @type {HTMLButtonElement} */ (document.getElementById(id));

  byId("orchestrator-setup").click();
  await flush();
  assert.ok(document.getElementById("orchestrator-setup-panel"));
  assert.equal(query(document, ".orchestrator-chat"), null);
  assert.equal(byId("orchestrator-toggle").textContent, "Show chat");

  byId("orchestrator-toggle").click();
  await flush();
  assert.equal(document.getElementById("orchestrator-setup-panel"), null);
  const chat = query(document, ".orchestrator-chat");
  assert.ok(chat);
  const messages = chat.querySelectorAll(".orchestrator-message");
  assert.equal(messages.length, 2);
  const first = messages[0].querySelector(".orchestrator-message-text");
  assert.equal(first.querySelector("strong")?.textContent, "Or");
  assert.equal(first.querySelector("code")?.textContent, "setup");
  assert.equal(first.querySelectorAll("li").length, 2);
  assert.equal(messages[1].querySelector("img"), null);
  assert.match(messages[1].textContent ?? "", /<img src=x onerror=alert\(1\)>/);
  assert.equal(byId("orchestrator-toggle").textContent, "Hide chat");

  byId("orchestrator-toggle").click();
  await flush();
  assert.equal(document.getElementById("orchestrator-drawer"), null);

  const openThread = /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-open-thread"));
  openThread.click();
  await flush();
  assert.equal(last()?.name, "openThread");
  assert.equal(last()?.payload.threadId, "thr_sup");
});

test("orchestrator chat reconciles in place and keeps message identity, scroll and composer focus", async (t) => {
  const initial = boardState();
  initial.orchestrator.supervisorState = "busy";
  initial.orchestrator.items = [
    { kind: "message", id: "m1", role: "assistant", text: "First answer", at: 1000 },
    { kind: "thought", id: "th1", text: "Checking", at: 1100 },
  ];
  const { root, document, window } = await mountBoard(t, initial);
  /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-toggle")).click();
  await flush();
  const footer = query(root, ".orchestrator-footer");
  const chat = /** @type {HTMLElement} */ (query(document, ".orchestrator-chat"));
  const firstMessage = query(document, '[data-msg-key="message:m1"]');
  const firstThought = /** @type {HTMLDetailsElement | null} */ (query(document, '[data-msg-key="thought:th1"]'));
  const input = /** @type {HTMLTextAreaElement} */ (document.getElementById("orchestrator-input"));
  assert.ok(firstMessage);
  assert.ok(firstThought);
  assert.equal(firstThought.tagName, "DETAILS");
  assert.equal(firstThought.open, true);
  input.focus();
  input.value = "Still typing";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(document.activeElement, input);
  Object.defineProperty(chat, "scrollHeight", { value: 500, configurable: true });
  Object.defineProperty(chat, "clientHeight", { value: 200, configurable: true });
  chat.scrollTop = 290;

  const next = boardState({ rev: 2 });
  next.orchestrator.supervisorState = "busy";
  next.orchestrator.items = [
    { kind: "message", id: "m1", role: "assistant", text: "First answer", at: 1000 },
    { kind: "thought", id: "th1", text: "Checking deeper", at: 1200 },
  ];
  pushState(window, next);
  assert.equal(query(root, ".orchestrator-footer"), footer);
  assert.equal(query(document, '[data-msg-key="message:m1"]'), firstMessage);
  assert.equal(query(document, '[data-msg-key="thought:th1"]'), firstThought);
  assert.equal(firstThought?.querySelector(".orchestrator-thought-text")?.textContent, "Checking deeper");
  assert.equal(document.getElementById("orchestrator-input"), input);
  assert.equal(document.activeElement, input);
  assert.equal(input.value, "Still typing");
  assert.equal(chat.scrollTop, 300, "near-bottom chats follow new output");

  chat.scrollTop = 10;
  const third = boardState({ rev: 3 });
  third.orchestrator.supervisorState = "busy";
  third.orchestrator.items = [
    { kind: "message", id: "m1", role: "assistant", text: "First answer", at: 1000 },
    { kind: "thought", id: "th1", text: "Checking deeper", at: 1200 },
    { kind: "message", id: "m2", role: "assistant", text: "New output", at: 1300 },
  ];
  pushState(window, third);
  assert.equal(query(document, '[data-msg-key="message:m1"]'), firstMessage);
  assert.equal(document.getElementById("orchestrator-input"), input);
  assert.equal(document.activeElement, input);
  assert.equal(chat.scrollTop, 10, "scrolled-up chats keep their position");
});

test("orchestrator chat renders thinking and grouped collapsible tool activity cleanly", async (t) => {
  const initial = boardState();
  initial.orchestrator.supervisorState = "busy";
  initial.orchestrator.items = [
    { kind: "thought", id: "th1", text: "Inspecting the board", at: 1000 },
    { kind: "tool", id: "tool_1", title: "File ../../../.gemini/scratch/ruleset-30121012.json", status: "completed", at: 1050 },
    { kind: "tool", id: "tool_2", title: "kg thread run --project-id prj_1 --parent-thread-id thr_1", status: "running", at: 1100 },
  ];
  const { document, window } = await mountBoard(t, initial);
  /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-toggle")).click();
  await flush();
  const thought = /** @type {HTMLDetailsElement} */ (query(document, ".orchestrator-thought"));
  assert.ok(thought);
  assert.equal(thought.open, true);
  assert.match(thought.textContent ?? "", /Inspecting the board/);
  const group = /** @type {HTMLDetailsElement | null} */ (query(document, ".orchestrator-tool-group"));
  assert.ok(group);
  assert.equal(group.tagName, "DETAILS");
  assert.equal(group.getAttribute("data-status"), "running");
  assert.equal(group.getAttribute("data-count"), "2");
  assert.equal(group.querySelector(".orchestrator-tool-summary-text")?.textContent, "Running kg thread run (2 tool calls)");
  assert.equal(group.querySelectorAll(".orchestrator-tool-item").length, 2);
  assert.equal(group.querySelector(".orchestrator-tool-item-label")?.textContent, "Read ruleset-30121012.json");

  const done = boardState({ rev: 2 });
  done.orchestrator.supervisorState = "idle";
  done.orchestrator.items = [
    { kind: "thought", id: "th1", text: "Inspecting the board", at: 1000 },
    { kind: "tool", id: "tool_1", title: "File ../../../.gemini/scratch/ruleset-30121012.json", status: "completed", at: 1050 },
    { kind: "tool", id: "tool_2", title: "kg thread run --project-id prj_1 --parent-thread-id thr_1", status: "completed", at: 1200 },
    { kind: "message", id: "m1", role: "assistant", text: "All done", at: 1300 },
  ];
  pushState(window, done);
  const collapsed = /** @type {HTMLDetailsElement} */ (query(document, ".orchestrator-thought"));
  assert.equal(collapsed.open, false, "older thinking collapses once the turn is over");
  assert.equal(collapsed.querySelector(".orchestrator-thought-label")?.textContent, "Thought");
  const doneGroup = query(document, ".orchestrator-tool-group");
  assert.equal(doneGroup?.getAttribute("data-status"), "done");
  assert.equal(doneGroup?.querySelector(".orchestrator-tool-summary-text")?.textContent, "2 tool calls · Ran kg thread run");
});

test("orchestrator resize handle adjusts and persists drawer height via keyboard", async (t) => {
  const { document, window } = await mountBoard(t, boardState());
  /** @type {HTMLButtonElement} */ (document.getElementById("orchestrator-toggle")).click();
  await flush();
  const handle = document.getElementById("orchestrator-resize-handle");
  const drawer = document.getElementById("orchestrator-drawer");
  assert.ok(handle && drawer);
  handle.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
  assert.equal(drawer.style.height, "284px");
  assert.equal(window.localStorage.getItem("kagan.kanban.orchestratorHeight"), "284");
  handle.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
  assert.equal(drawer.style.height, "");
  assert.equal(window.localStorage.getItem("kagan.kanban.orchestratorHeight"), null);
});

test("moving a card shows running gates, then the blocked result and its detail", async (t) => {
  const { root, actions } = await mountBoard(t, boardState(), (message) => {
    if (message.name !== "finishMove") return { ok: true };
    return {
      ok: false,
      blocked: true,
      error: "Acceptance criteria missing",
      gates: [
        { gate: "ticket-shape", status: "fail", detail: "Acceptance criteria missing" },
        { gate: "clean-worktree", status: "pass", detail: null },
      ],
    };
  });
  const card = query(root, '[data-ticket-id="tkt_1"]');
  assert.ok(card);
  dragStart(card);
  const column = query(root, '[data-column="in-progress"]');
  dragOver(column, 50);
  drop(column, 50);
  const running = query(root, '[data-ticket-id="tkt_1"] .gate-transition');
  assert.ok(running);
  assert.equal(running.dataset.state, "running");
  assert.equal(running.getAttribute("aria-live"), "polite");
  assert.equal(running.querySelector(".gate-actor")?.textContent, "You");
  assert.equal(running.querySelector(".gate-destination")?.textContent, "Moving to In progress");
  assert.deepEqual(queryAll(running, ".gate-check").map((item) => item.dataset.status), ["pending", "pending"]);
  const progress = running.querySelector(".gate-progress");
  assert.equal(progress?.getAttribute("data-state"), "running");
  await flush();
  assert.equal(actions.at(-1)?.name, "finishMove");
  const blocked = query(root, '[data-ticket-id="tkt_1"] .gate-transition');
  assert.equal(blocked?.dataset.state, "blocked");
  assert.match(blocked?.textContent ?? "", /Moving to In progress/);
  assert.match(blocked?.textContent ?? "", /Acceptance criteria missing/);
  assert.deepEqual(queryAll(blocked, ".gate-check").map((item) => item.dataset.status), ["fail"]);
  assert.equal(blocked.querySelector(".gate-check[data-status=fail] .gate-status-word")?.textContent, "Failed");
  assert.equal(blocked.querySelector(".gate-progress")?.getAttribute("data-state"), "failed");
  const cardAfter = query(root, '[data-ticket-id="tkt_1"]');
  assert.equal(cardAfter?.dataset.transitionState, "blocked");
  assert.equal(cardAfter?.classList.contains("card-rebound"), true);
  assert.ok(document.getElementById("gate-dismiss:tkt_1"));
});

test("a passed gate run marks the transition passed", async (t) => {
  const { root } = await mountBoard(t, boardState(), (message) => {
    if (message.name !== "finishMove") return { ok: true };
    return {
      ok: true,
      gates: [
        { gate: "ticket-shape", status: "pass", detail: null },
        { gate: "clean-worktree", status: "pass", detail: null },
      ],
    };
  });
  const card = query(root, '[data-ticket-id="tkt_1"]');
  dragStart(card);
  const column = query(root, '[data-column="in-progress"]');
  dragOver(column, 50);
  drop(column, 50);
  await flush();
  const passed = query(root, '[data-ticket-id="tkt_1"] .gate-transition');
  assert.equal(passed?.dataset.state, "passed");
  assert.match(passed?.textContent ?? "", /Moved to In progress · 2 checks passed/);
  assert.equal(passed?.querySelector(".gate-progress"), null);
  assert.equal(query(root, '[data-ticket-id="tkt_1"]')?.dataset.transitionState, "passed");
});

test("acceptance-criteria-complete renders as a named gate in a Review to Done transition", async (t) => {
  const review = ticket("tkt_1", 1, { stage: "review", title: "One", rank: 1 });
  const { root } = await mountBoard(
    t,
    boardState({
      data: { tickets: [review], loose: [] },
      gates: { prj_1: { "review->done": [{ type: "acceptance-criteria-complete" }] } },
    }),
    (message) => {
      if (message.name !== "finishMove") return { ok: true };
      return {
        ok: false,
        blocked: true,
        error: 'Unchecked acceptance criteria (1 remaining): "It is logged"',
        gates: [{ gate: "acceptance-criteria-complete", status: "fail", detail: 'Unchecked acceptance criteria (1 remaining): "It is logged"' }],
      };
    },
  );
  const card = query(root, '[data-ticket-id="tkt_1"]');
  dragStart(card);
  const column = query(root, '[data-column="done"]');
  dragOver(column, 50);
  drop(column, 50);
  await flush();
  const blocked = query(root, '[data-ticket-id="tkt_1"] .gate-transition');
  assert.equal(blocked?.dataset.state, "blocked");
  assert.equal(blocked?.querySelector(".gate-name")?.textContent, "acceptance-criteria-complete");
  assert.match(blocked?.textContent ?? "", /Unchecked acceptance criteria/);
});

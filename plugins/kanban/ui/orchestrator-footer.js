// @ts-check
// Collapsible project orchestrator footer: single status bar, setup view and chat drawer.
import { stamp } from "../view-model.js";
import { el, textButton, tiny } from "./dom.js";
import { markdownView } from "./markdown.js";

const MODES = ["manual", "supervised", "auto"];
const ACTIVE_TOOL_STATUS = new Set(["running", "active", "pending", "started", "queued", "in_progress", "in-progress"]);
/** @type {WeakMap<object, any>} */
const footerStates = new WeakMap();

/** @param {any} raw */
function normalizeItems(raw) {
  const source = Array.isArray(raw?.items)
    ? raw.items
    : Array.isArray(raw?.messages)
      ? raw.messages.map((message) => ({ ...message, kind: "message" }))
      : [];
  /** @type {any[]} */
  const items = [];
  for (let index = 0; index < source.length; index += 1) {
    const item = source[index] && typeof source[index] === "object" ? source[index] : {};
    const kind = item.kind === "thought" || item.kind === "tool" ? item.kind : "message";
    const at = Number(item.at ?? 0);
    if (kind === "message") {
      const rawRole = String(item.role ?? "").toLowerCase();
      const role = rawRole === "user" ? "user" : rawRole === "assistant" || rawRole === "agent" ? "assistant" : null;
      const text = typeof item.text === "string" ? item.text : "";
      if (!role || !text) continue;
      items.push({ kind, id: String(item.id ?? `m:${index}`), role, text, at });
      continue;
    }
    if (kind === "thought") {
      const text = typeof item.text === "string" ? item.text : "";
      if (!text) continue;
      items.push({ kind, id: String(item.id ?? `t:${index}`), text, at });
      continue;
    }
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "tool";
    items.push({ kind, id: String(item.id ?? `tool:${index}`), title, status: String(item.status ?? ""), at });
  }
  return items;
}

/** @param {any} snapshot */
function orchestratorData(snapshot) {
  const raw = snapshot?.orchestrator && typeof snapshot.orchestrator === "object" ? snapshot.orchestrator : null;
  return {
    projectId: raw?.projectId ?? snapshot?.projectId ?? null,
    mode: MODES.includes(String(raw?.mode)) ? String(raw.mode) : "manual",
    modeEpoch: Number(raw?.modeEpoch ?? 0),
    supervisorThreadId: raw?.supervisorThreadId ? String(raw.supervisorThreadId) : null,
    supervisorState: ["idle", "active", "busy", "stopped"].includes(String(raw?.supervisorState)) ? String(raw.supervisorState) : "stopped",
    supervisor: raw?.supervisor && typeof raw.supervisor === "object" ? raw.supervisor : null,
    threads: Array.isArray(raw?.threads) ? raw.threads : [],
    items: normalizeItems(raw),
    error: String(raw?.error ?? ""),
  };
}

/** @param {string} state */
function stateLabel(state) {
  if (state === "busy") return "Busy";
  if (state === "active" || state === "idle") return "Idle";
  return "Off";
}

/** @param {HTMLElement} node @param {string} text */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/** @param {HTMLElement} node @param {string} name @param {string} value */
function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

/** @param {any} ctx @param {string} name @param {Record<string, any>} payload */
async function runActionResult(ctx, name, payload) {
  ctx.ui.orchestratorError = "";
  const response = await ctx.sendAction(name, payload);
  if (!response || !response.ok) ctx.ui.orchestratorError = String(response?.error ?? "The orchestrator action failed");
  return response;
}

/** @param {any} ctx */
async function submitMessage(ctx) {
  const ui = ctx.ui;
  const text = String(ui.orchestratorDraft ?? "").trim();
  if (!text || ui.orchestratorSending) return;
  const projectId = ctx.snapshot?.projectId ?? null;
  ui.orchestratorSending = true;
  ui.orchestratorError = "";
  ui.pendingFocusId = "orchestrator-input";
  ctx.render();
  const response = await ctx.sendAction("sendOrchestrator", { message: text, projectId });
  ui.orchestratorSending = false;
  if (response && response.ok) ui.orchestratorDraft = "";
  else ui.orchestratorError = String(response?.error ?? "Couldn't send the message");
  ui.pendingFocusId = "orchestrator-input";
  ctx.render();
}

/** @param {any} ctx @param {any} data */
function renderSetup(ctx, data) {
  const busy = Boolean(ctx.snapshot?.busy);
  const panel = el("div", "orchestrator-setup");
  panel.id = "orchestrator-setup-panel";

  const segmented = el("div", "orchestrator-mode-group");
  segmented.setAttribute("role", "group");
  segmented.setAttribute("aria-label", "Orchestrator mode");
  for (const value of MODES) {
    const active = data.mode === value;
    const option = el("button", `orchestrator-mode-option${active ? " selected" : ""}`, value);
    option.type = "button";
    option.id = `orchestrator-mode:${value}`;
    option.setAttribute("aria-pressed", String(active));
    option.disabled = busy;
    option.addEventListener("click", async () => {
      if (busy || active) return;
      await runActionResult(ctx, "setMode", { mode: value, projectId: data.projectId ?? ctx.snapshot?.projectId });
      ctx.ui.pendingFocusId = `orchestrator-mode:${value}`;
      ctx.render();
    });
    segmented.append(option);
  }
  panel.append(segmented);

  const select = el("select", "kagan-select orchestrator-thread-select");
  select.id = "orchestrator-thread-select";
  select.setAttribute("aria-label", "Orchestrator thread");
  select.disabled = busy;
  const none = el("option", "", "No thread attached");
  none.value = "";
  select.append(none);
  const known = new Set();
  for (const thread of data.threads) {
    const id = String(thread.id ?? "");
    if (!id) continue;
    known.add(id);
    const option = el("option", "", String(thread.title ?? id));
    option.value = id;
    select.append(option);
  }
  if (data.supervisorThreadId && !known.has(data.supervisorThreadId)) {
    const option = el("option", "", data.supervisor?.title ?? data.supervisorThreadId);
    option.value = data.supervisorThreadId;
    select.append(option);
  }
  select.value = data.supervisorThreadId ?? "";
  select.addEventListener("change", async () => {
    await runActionResult(ctx, "attachSupervisor", {
      threadId: select.value || null,
      projectId: data.projectId ?? ctx.snapshot?.projectId,
    });
    ctx.render();
  });
  panel.append(select);

  const newThread = textButton({
    id: "orchestrator-start",
    label: "New thread",
    title: "Start a new project orchestrator thread",
    className: "orchestrator-start",
    onClick: async () => {
      if (busy) return;
      await runActionResult(ctx, "startOrchestrator", { projectId: data.projectId ?? ctx.snapshot?.projectId });
      ctx.render();
    },
  });
  newThread.disabled = busy;
  panel.append(newThread);
  return panel;
}

/** @param {string} text */
function errorNode(text) {
  const node = el("div", "orchestrator-error");
  node.setAttribute("role", "alert");
  node.append(tiny(text, "destructive"));
  return node;
}

/** @param {HTMLTextAreaElement} input */
function autoGrowInput(input) {
  const height = Math.min(Math.max(Number(input.scrollHeight) || 34, 34), 96);
  const next = `${height}px`;
  if (input.style.height !== next) input.style.height = next;
}

/** @param {any} ctx @param {any} state */
function updateSendButton(ctx, state) {
  const data = state.data;
  const ui = ctx.ui;
  if (!state.send || !state.input || !data) return;
  const sending = Boolean(ui.orchestratorSending);
  const label = sending ? "Sending…" : "Send";
  if (state.send.textContent !== label) state.send.textContent = label;
  const canSend = Boolean(data.supervisorThreadId) && !sending && !ctx.snapshot?.busy && String(ui.orchestratorDraft ?? "").trim().length > 0;
  if (state.send.disabled !== !canSend) state.send.disabled = !canSend;
}

/** @param {any} ctx @param {any} state */
function buildComposer(ctx, state) {
  const form = el("form", "orchestrator-composer");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitMessage(ctx);
  });
  const input = el("textarea", "kagan-field orchestrator-input");
  input.id = "orchestrator-input";
  input.rows = 1;
  input.setAttribute("aria-label", "Message the orchestrator");
  input.placeholder = "Message orchestrator… (Enter to send, Shift+Enter for newline)";
  input.addEventListener("input", () => {
    ctx.ui.orchestratorDraft = input.value;
    updateSendButton(ctx, state);
    autoGrowInput(input);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      ctx.ui.orchestratorOpen = false;
      ctx.ui.orchestratorSetupOpen = false;
      ctx.ui.pendingFocusId = "orchestrator-toggle";
      ctx.render();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitMessage(ctx);
    }
  });
  const send = el("button", "kagan-button primary small orchestrator-send", "Send");
  send.type = "submit";
  send.id = "orchestrator-send";
  const row = el("div", "orchestrator-composer-row");
  row.append(input, send);
  form.append(row);
  state.composer = form;
  state.input = input;
  state.send = send;
  return form;
}

/** @param {any} ctx */
function createFooterState(ctx) {
  /** @type {any} */
  const state = {
    root: null,
    bar: null,
    dot: null,
    title: null,
    stateNode: null,
    modeBadge: null,
    openThread: null,
    setupButton: null,
    toggle: null,
    drawer: null,
    view: null,
    errorNode: null,
    errorText: null,
    chat: null,
    chatInner: null,
    emptyNode: null,
    emptyText: null,
    composer: null,
    input: null,
    send: null,
    itemRecords: new Map(),
    data: null,
    mode: "manual",
  };

  const root = el("section", "orchestrator-footer");
  root.setAttribute("aria-label", "Project orchestrator");
  const bar = el("div", "orchestrator-bar");
  const dot = el("span", "orchestrator-dot");
  dot.dataset.state = "stopped";
  dot.setAttribute("aria-hidden", "true");
  const label = el("span", "orchestrator-label", "Orchestrator");
  const title = el("span", "orchestrator-title truncate", "Not set");
  const stateNode = el("span", "orchestrator-state", "Off");
  stateNode.dataset.state = "stopped";
  stateNode.setAttribute("role", "status");
  stateNode.setAttribute("aria-live", "polite");
  const modeBadge = el("button", "orchestrator-mode-badge", "manual");
  modeBadge.type = "button";
  modeBadge.id = "orchestrator-mode-badge";
  modeBadge.title = "Change the orchestrator mode";
  modeBadge.addEventListener("click", () => {
    const modeValue = orchestratorData(ctx.snapshot).mode;
    ctx.ui.orchestratorOpen = true;
    ctx.ui.orchestratorSetupOpen = true;
    ctx.ui.pendingFocusId = `orchestrator-mode:${modeValue}`;
    ctx.render();
  });
  const spacer = el("span", "spacer");
  const setupButton = textButton({
    id: "orchestrator-setup",
    label: "Setup",
    title: "Set up the project orchestrator",
    onClick: () => {
      const open = Boolean(ctx.ui.orchestratorOpen);
      const setupOpen = Boolean(ctx.ui.orchestratorSetupOpen);
      const next = !(open && setupOpen);
      ctx.ui.orchestratorOpen = next;
      ctx.ui.orchestratorSetupOpen = next;
      ctx.ui.pendingFocusId = next ? `orchestrator-mode:${orchestratorData(ctx.snapshot).mode}` : "orchestrator-setup";
      ctx.render();
    },
  });
  setupButton.setAttribute("aria-controls", "orchestrator-setup-panel");
  const toggle = el("button", "kagan-button small orchestrator-toggle", "Show chat");
  toggle.type = "button";
  toggle.id = "orchestrator-toggle";
  toggle.setAttribute("aria-controls", "orchestrator-drawer");
  toggle.addEventListener("click", () => {
    const open = Boolean(ctx.ui.orchestratorOpen);
    const setupOpen = Boolean(ctx.ui.orchestratorSetupOpen);
    const chatOpen = open && !setupOpen;
    if (chatOpen) {
      ctx.ui.orchestratorOpen = false;
      ctx.ui.orchestratorSetupOpen = false;
    } else {
      ctx.ui.orchestratorOpen = true;
      ctx.ui.orchestratorSetupOpen = false;
    }
    ctx.ui.pendingFocusId = "orchestrator-toggle";
    ctx.render();
  });
  bar.append(dot, label, title, stateNode, modeBadge, spacer, setupButton, toggle);
  root.append(bar);
  state.root = root;
  state.bar = bar;
  state.dot = dot;
  state.title = title;
  state.stateNode = stateNode;
  state.modeBadge = modeBadge;
  state.setupButton = setupButton;
  state.toggle = toggle;
  return state;
}

/** @param {any} state */
function teardownView(state) {
  if (state.drawer && state.drawer.parentNode) state.drawer.remove();
  state.drawer = null;
  state.view = null;
  state.errorNode = null;
  state.errorText = null;
  state.chat = null;
  state.chatInner = null;
  state.emptyNode = null;
  state.emptyText = null;
  state.composer = null;
  state.input = null;
  state.send = null;
  state.itemRecords.clear();
}

/** @param {any} ctx @param {any} state */
function buildChatView(ctx, state) {
  const drawer = el("div", "orchestrator-drawer");
  drawer.id = "orchestrator-drawer";
  drawer.dataset.view = "chat";

  const error = el("div", "orchestrator-error");
  error.setAttribute("role", "alert");
  const errorText = tiny("", "destructive");
  error.append(errorText);
  error.hidden = true;

  const chat = el("div", "orchestrator-chat");
  chat.setAttribute("role", "log");
  chat.setAttribute("aria-live", "polite");
  chat.setAttribute("aria-label", "Orchestrator messages");
  const inner = el("div", "orchestrator-chat-inner");
  const empty = el("div", "orchestrator-empty");
  const emptyText = tiny("");
  empty.append(emptyText);
  inner.append(empty);
  chat.append(inner);

  const composer = buildComposer(ctx, state);

  drawer.append(error, chat, composer);
  state.root.append(drawer);
  state.drawer = drawer;
  state.view = "chat";
  state.errorNode = error;
  state.errorText = errorText;
  state.chat = chat;
  state.chatInner = inner;
  state.emptyNode = empty;
  state.emptyText = emptyText;
}

/** @param {any} ctx @param {any} state @param {any} data */
function updateChatView(ctx, state, data) {
  const items = data.items;
  const working = data.supervisorState === "busy";
  const chat = state.chat;
  const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 40;

  const errorText = String(ctx.ui.orchestratorError || data.error || "");
  state.errorNode.hidden = !errorText;
  setText(state.errorText, errorText);

  setText(state.emptyText, data.supervisorThreadId
    ? "No recent messages yet. Send a prompt below to talk to the orchestrator."
    : "No orchestrator attached. Use Setup to attach a project thread or start one.");
  state.emptyNode.hidden = items.length > 0;

  /** @type {HTMLElement[]} */
  const desired = [];
  const seen = new Set();
  const lastIndex = items.length - 1;
  let lastMessageIndex = -1;
  for (let index = 0; index < items.length; index += 1) if (items[index].kind === "message") lastMessageIndex = index;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    let key = `${item.kind}:${item.id}`;
    if (seen.has(key)) key = `${key}:${index}`;
    seen.add(key);
    let record = state.itemRecords.get(key);
    if (!record) {
      record = createItemRecord(item.kind, key);
      state.itemRecords.set(key, record);
    }
    const isLatest = index === lastIndex;
    if (item.kind === "tool") updateToolRecord(record, item, working, isLatest);
    else if (item.kind === "thought") updateThoughtRecord(record, item, working && index > lastMessageIndex);
    else updateMessageRecord(ctx, record, item);
    desired.push(record.node);
  }

  for (const [key, record] of [...state.itemRecords]) {
    if (seen.has(key)) continue;
    record.node.remove();
    state.itemRecords.delete(key);
  }

  let cursor = state.chatInner.firstChild;
  for (const node of desired) {
    if (node === cursor) {
      cursor = cursor instanceof Node ? cursor.nextSibling : null;
      continue;
    }
    state.chatInner.insertBefore(node, cursor);
  }

  if (nearBottom && typeof chat.scrollTop === "number") chat.scrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight);
}

/** @param {string} kind @param {string} key */
function createItemRecord(kind, key) {
  if (kind === "thought") {
    const node = el("details", "orchestrator-thought");
    node.dataset.msgKey = key;
    const summary = el("summary", "orchestrator-thought-summary", "Thought");
    const body = el("div", "orchestrator-thought-text");
    node.append(summary, body);
    return { kind, key, node, summary, body, text: null, active: null };
  }
  if (kind === "tool") {
    const node = el("div", "orchestrator-tool");
    node.dataset.msgKey = key;
    node.dataset.status = "done";
    return { kind, key, node, text: null };
  }
  const node = el("article", "orchestrator-message");
  node.dataset.msgKey = key;
  const meta = el("div", "orchestrator-message-meta");
  const role = el("span", "orchestrator-message-role");
  const time = el("time", "orchestrator-message-time");
  meta.append(role, time);
  const body = el("div", "orchestrator-message-text");
  node.append(meta, body);
  return { kind, key, node, role, time, body, roleValue: null, timeValue: null, text: null };
}

/** @param {any} ctx @param {any} record @param {any} item */
function updateMessageRecord(ctx, record, item) {
  const role = item.role === "user" ? "user" : "assistant";
  const roleText = role === "user" ? "You" : "Orchestrator";
  if (record.node.dataset.role !== role) record.node.dataset.role = role;
  if (record.roleValue !== roleText) {
    record.roleValue = roleText;
    record.role.textContent = roleText;
  }
  const timeText = item.at ? stamp(Number(item.at)) : "";
  if (record.timeValue !== timeText) {
    record.timeValue = timeText;
    record.time.textContent = timeText;
  }
  if (record.text !== item.text) {
    record.text = item.text;
    record.body.replaceChildren(markdownView(String(item.text ?? ""), (url) => ctx.openUrl(url)));
  }
}

/** @param {any} record @param {any} item @param {boolean} active */
function updateThoughtRecord(record, item, active) {
  if (record.text !== item.text) {
    record.text = item.text;
    record.body.textContent = String(item.text ?? "");
  }
  const label = active ? "Thinking" : "Thought";
  if (record.summary.textContent !== label) record.summary.textContent = label;
  const activeValue = String(active);
  if (record.node.dataset.active !== activeValue) record.node.dataset.active = activeValue;
  if (record.active !== active) {
    record.active = active;
    record.node.open = active;
  }
}

/** @param {any} record @param {any} item @param {boolean} working @param {boolean} isLatest */
function updateToolRecord(record, item, working, isLatest) {
  const status = String(item.status ?? "");
  const lower = status.toLowerCase();
  const active = ACTIVE_TOOL_STATUS.has(lower)
    ? (working || isLatest)
    : lower === "" && working;
  const statusValue = active ? "running" : (lower || "done");
  if (record.node.dataset.status !== statusValue) record.node.dataset.status = statusValue;
  const text = active
    ? `Running: ${item.title}`
    : status
      ? `Tool: ${item.title} (${status})`
      : `Tool: ${item.title}`;
  if (record.text !== text) {
    record.text = text;
    record.node.textContent = text;
  }
}

/** @param {any} ctx @param {any} state @param {any} data */
function syncFooterState(ctx, state, data) {
  const ui = ctx.ui;
  state.data = data;
  state.mode = data.mode;
  const open = Boolean(ui.orchestratorOpen);
  const setupOpen = Boolean(ui.orchestratorSetupOpen);
  const chatOpen = open && !setupOpen;

  if (state.root.classList.contains("open") !== open) state.root.classList.toggle("open", open);
  if (state.root.dataset.state !== data.supervisorState) state.root.dataset.state = data.supervisorState;
  if (state.root.dataset.mode !== data.mode) state.root.dataset.mode = data.mode;
  if (state.dot.dataset.state !== data.supervisorState) state.dot.dataset.state = data.supervisorState;
  setText(state.title, data.supervisor?.title || "Not set");
  setText(state.stateNode, stateLabel(data.supervisorState));
  if (state.stateNode.dataset.state !== data.supervisorState) state.stateNode.dataset.state = data.supervisorState;
  setText(state.modeBadge, data.mode);
  setAttr(state.modeBadge, "aria-label", `Orchestrator mode: ${data.mode}. Open setup.`);

  if (data.supervisorThreadId) {
    if (!state.openThread) {
      state.openThread = textButton({
        id: "orchestrator-open-thread",
        label: "Open thread",
        title: "Open the orchestrator thread",
        onClick: () => {
          const id = orchestratorData(ctx.snapshot).supervisorThreadId;
          if (id) void ctx.sendAction("openThread", { threadId: id });
        },
      });
    }
    if (state.openThread.parentNode !== state.bar) state.bar.insertBefore(state.openThread, state.setupButton);
  } else if (state.openThread && state.openThread.parentNode) {
    state.openThread.remove();
  }

  setAttr(state.setupButton, "aria-expanded", String(open && setupOpen));
  setAttr(state.setupButton, "aria-controls", "orchestrator-setup-panel");
  setText(state.toggle, chatOpen ? "Hide chat" : "Show chat");
  setAttr(state.toggle, "aria-expanded", String(chatOpen));
  setAttr(state.toggle, "aria-controls", "orchestrator-drawer");
  setAttr(state.toggle, "title", chatOpen ? "Collapse the orchestrator chat" : "Expand the orchestrator chat");

  if (!open) {
    if (state.drawer) teardownView(state);
    return;
  }

  const errorText = String(ui.orchestratorError || data.error || "");
  if (setupOpen) {
    if (state.view !== "setup") {
      teardownView(state);
      const drawer = el("div", "orchestrator-drawer");
      drawer.id = "orchestrator-drawer";
      drawer.dataset.view = "setup";
      state.root.append(drawer);
      state.drawer = drawer;
      state.view = "setup";
    }
    const children = [renderSetup(ctx, data)];
    if (errorText) children.push(errorNode(errorText));
    state.drawer.replaceChildren(...children);
    return;
  }

  if (state.view !== "chat") {
    teardownView(state);
    buildChatView(ctx, state);
  }
  if (state.input) {
    const draft = String(ui.orchestratorDraft ?? "");
    if (state.input.value !== draft) state.input.value = draft;
    const disabled = !data.supervisorThreadId;
    if (state.input.disabled !== disabled) state.input.disabled = disabled;
    autoGrowInput(state.input);
  }
  updateSendButton(ctx, state);
  updateChatView(ctx, state, data);
}

/** @param {any} ctx */
export function renderOrchestratorFooter(ctx) {
  if (!ctx.snapshot) return null;
  let state = footerStates.get(ctx);
  if (!state) {
    state = createFooterState(ctx);
    footerStates.set(ctx, state);
  }
  syncFooterState(ctx, state, orchestratorData(ctx.snapshot));
  return state.root;
}

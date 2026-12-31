// @ts-check
// Collapsible project orchestrator footer: status bar, setup and embedded chat drawer.
import { stamp } from "../view-model.js";
import { el, textButton, tiny } from "./dom.js";

const MODES = ["manual", "supervised", "auto"];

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
    messages: Array.isArray(raw?.messages) ? raw.messages : [],
    error: String(raw?.error ?? ""),
  };
}

/** @param {string} state */
function stateLabel(state) {
  if (state === "busy") return "Busy";
  if (state === "active") return "Active";
  if (state === "idle") return "Idle";
  return "Stopped";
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
  const ui = ctx.ui;
  const busy = Boolean(ctx.snapshot?.busy);
  const panel = el("div", "orchestrator-setup");
  panel.id = "orchestrator-setup-panel";

  const modeRow = el("div", "orchestrator-setup-row");
  modeRow.append(el("span", "orchestrator-setup-label", "Mode"));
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
  modeRow.append(segmented);
  panel.append(modeRow);

  const threadRow = el("div", "orchestrator-setup-row");
  threadRow.append(el("span", "orchestrator-setup-label", "Thread"));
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
  threadRow.append(select);
  const newThread = textButton({
    id: "orchestrator-start",
    label: "New thread",
    title: "Start a new project orchestrator thread",
    onClick: async () => {
      if (busy) return;
      await runActionResult(ctx, "startOrchestrator", { projectId: data.projectId ?? ctx.snapshot?.projectId });
      ctx.render();
    },
  });
  newThread.disabled = busy;
  threadRow.append(newThread);
  panel.append(threadRow);

  if (data.supervisorThreadId) {
    panel.append(tiny("The selected thread receives board chat messages and the project supervisor role."));
  } else {
    panel.append(tiny("Attach an existing project thread or start a new one to use the orchestrator."));
  }
  return panel;
}

/** @param {any} ctx @param {any} data */
function renderMessages(ctx, data) {
  const chat = el("div", "orchestrator-chat");
  chat.dataset.scrollKey = "orchestrator-messages";
  chat.setAttribute("role", "log");
  chat.setAttribute("aria-live", "polite");
  chat.setAttribute("aria-label", "Orchestrator messages");
  const inner = el("div", "orchestrator-chat-inner");
  if (!data.messages.length) {
    const empty = el("div", "orchestrator-empty");
    empty.append(tiny(data.supervisorThreadId
      ? "No recent messages yet. Send a prompt below to talk to the orchestrator."
      : "No orchestrator attached. Use Setup to attach a project thread or start one."));
    inner.append(empty);
  } else {
    for (const message of data.messages) {
      const role = message.role === "user" ? "user" : "assistant";
      const row = el("article", "orchestrator-message");
      row.dataset.role = role;
      const meta = el("div", "orchestrator-message-meta");
      meta.append(el("span", "orchestrator-message-role", role === "user" ? "You" : "Orchestrator"));
      meta.append(el("time", "orchestrator-message-time", message.at ? stamp(Number(message.at)) : ""));
      row.append(meta);
      row.append(el("div", "orchestrator-message-text", String(message.text ?? "")));
      inner.append(row);
    }
  }
  chat.append(inner);
  return chat;
}

/** @param {any} ctx @param {any} data */
function renderComposer(ctx, data) {
  const ui = ctx.ui;
  const form = el("form", "orchestrator-composer");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitMessage(ctx);
  });
  const input = el("textarea", "kagan-field orchestrator-input");
  input.id = "orchestrator-input";
  input.rows = 2;
  input.value = String(ui.orchestratorDraft ?? "");
  input.setAttribute("aria-label", "Message the orchestrator");
  input.placeholder = data.supervisorThreadId ? "Message the orchestrator…" : "Attach an orchestrator thread first";
  input.disabled = !data.supervisorThreadId;
  const send = el("button", "kagan-button primary small orchestrator-send", ui.orchestratorSending ? "Sending…" : "Send");
  send.type = "submit";
  send.id = "orchestrator-send";
  const canSend = Boolean(data.supervisorThreadId) && !ui.orchestratorSending && !ctx.snapshot?.busy && String(ui.orchestratorDraft ?? "").trim().length > 0;
  send.disabled = !canSend;
  input.addEventListener("input", () => {
    ui.orchestratorDraft = input.value;
    send.disabled = Boolean(ctx.snapshot?.busy) || !data.supervisorThreadId || ui.orchestratorSending || !String(input.value ?? "").trim();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      ui.orchestratorOpen = false;
      ui.orchestratorSetupOpen = false;
      ui.pendingFocusId = "orchestrator-toggle";
      ctx.render();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitMessage(ctx);
    }
  });
  const row = el("div", "orchestrator-composer-row");
  row.append(input, send);
  form.append(row);
  form.append(tiny("Enter to send · Shift+Enter for a new line · Esc to close"));
  return form;
}

/** @param {any} ctx */
export function renderOrchestratorFooter(ctx) {
  if (!ctx.snapshot) return null;
  const ui = ctx.ui;
  const data = orchestratorData(ctx.snapshot);
  const open = Boolean(ui.orchestratorOpen);
  const setupOpen = Boolean(ui.orchestratorSetupOpen);
  const busy = Boolean(ctx.snapshot.busy);
  const modeValue = data.mode;

  const section = el("section", `orchestrator-footer${open ? " open" : ""}`);
  section.setAttribute("aria-label", "Project orchestrator");
  section.dataset.state = data.supervisorState;
  section.dataset.mode = modeValue;

  const bar = el("div", "orchestrator-bar");
  const dot = el("span", "orchestrator-dot");
  dot.dataset.state = data.supervisorState;
  dot.setAttribute("aria-hidden", "true");
  bar.append(dot);
  bar.append(el("span", "orchestrator-label", "Orchestrator"));
  const state = el("span", "orchestrator-state", stateLabel(data.supervisorState));
  state.dataset.state = data.supervisorState;
  state.setAttribute("role", "status");
  state.setAttribute("aria-live", "polite");
  bar.append(state);
  bar.append(el("span", "orchestrator-title truncate", data.supervisor?.title || "No thread attached"));

  const modeBadge = el("button", "orchestrator-mode-badge", modeValue);
  modeBadge.type = "button";
  modeBadge.id = "orchestrator-mode-badge";
  modeBadge.title = "Change the orchestrator mode";
  modeBadge.setAttribute("aria-label", `Orchestrator mode: ${modeValue}. Open setup.`);
  modeBadge.addEventListener("click", () => {
    ui.orchestratorOpen = true;
    ui.orchestratorSetupOpen = true;
    ui.pendingFocusId = `orchestrator-mode:${modeValue}`;
    ctx.render();
  });
  bar.append(modeBadge);
  bar.append(el("span", "spacer"));

  const setupButton = textButton({
    id: "orchestrator-setup",
    label: "Setup",
    title: "Set up the project orchestrator",
    onClick: () => {
      ui.orchestratorOpen = true;
      ui.orchestratorSetupOpen = !setupOpen || !open;
      ui.pendingFocusId = ui.orchestratorSetupOpen ? `orchestrator-mode:${modeValue}` : "orchestrator-toggle";
      ctx.render();
    },
  });
  setupButton.setAttribute("aria-expanded", String(open && setupOpen));
  setupButton.setAttribute("aria-controls", "orchestrator-setup-panel");
  bar.append(setupButton);

  const toggle = el("button", "kagan-button small orchestrator-toggle", open ? "Hide chat" : "Chat");
  toggle.type = "button";
  toggle.id = "orchestrator-toggle";
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute("aria-controls", "orchestrator-drawer");
  toggle.title = open ? "Collapse the orchestrator chat" : "Expand the orchestrator chat";
  toggle.addEventListener("click", () => {
    ui.orchestratorOpen = !ui.orchestratorOpen;
    if (!ui.orchestratorOpen) ui.orchestratorSetupOpen = false;
    ui.pendingFocusId = "orchestrator-toggle";
    ctx.render();
  });
  bar.append(toggle);
  section.append(bar);

  if (open) {
    const drawer = el("div", "orchestrator-drawer");
    drawer.id = "orchestrator-drawer";
    const head = el("div", "orchestrator-drawer-head");
    const dot2 = el("span", "orchestrator-dot");
    dot2.dataset.state = data.supervisorState;
    dot2.setAttribute("aria-hidden", "true");
    head.append(dot2);
    head.append(el("strong", "orchestrator-drawer-title", "Project orchestrator"));
    const state2 = el("span", "orchestrator-state", stateLabel(data.supervisorState));
    state2.dataset.state = data.supervisorState;
    head.append(state2);
    if (data.supervisorThreadId) {
      head.append(el("span", "orchestrator-thread-id truncate", data.supervisorThreadId));
    }
    head.append(el("span", "spacer"));
    if (data.supervisorThreadId) {
      head.append(textButton({
        id: "orchestrator-open-thread",
        label: "Open thread",
        onClick: () => void ctx.sendAction("openThread", { threadId: data.supervisorThreadId }),
      }));
    }
    const setupToggle = textButton({
      id: "orchestrator-setup-toggle",
      label: setupOpen ? "Hide setup" : "Setup",
      onClick: () => {
        ui.orchestratorSetupOpen = !ui.orchestratorSetupOpen;
        ui.pendingFocusId = "orchestrator-setup-toggle";
        ctx.render();
      },
    });
    setupToggle.setAttribute("aria-expanded", String(setupOpen));
    setupToggle.setAttribute("aria-controls", "orchestrator-setup-panel");
    head.append(setupToggle);
    drawer.append(head);

    if (setupOpen) drawer.append(renderSetup(ctx, data));

    const errorText = String(ui.orchestratorError || data.error || "");
    if (errorText) {
      const error = el("div", "orchestrator-error");
      error.setAttribute("role", "alert");
      error.append(tiny(errorText, "destructive"));
      drawer.append(error);
    }

    drawer.append(renderMessages(ctx, data));
    drawer.append(renderComposer(ctx, data));
    section.append(drawer);
  }
  return section;
}

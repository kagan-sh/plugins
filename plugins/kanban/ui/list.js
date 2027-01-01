// @ts-check
// The sidebar list page: the replaceable threads slot. Receives pushed snapshots; never polls.
import { sidebarRows } from "../model.js";
import { rowActions, statusWord, withOtherThreads } from "../view-model.js";
import { applyPendingFocus, captureFocus, el, menuControl, restoreFocus, stageGlyph, textButton, tiny } from "./dom.js";
import { agentGlyph } from "./agent-marks.js";

const root = /** @type {HTMLElement} */ (document.getElementById("app"));
const ui = {
  hasState: false,
  collapsed: new Set(),
  onlyNeeds: false,
  expanded: new Set(),
  frozen: [],
  frozenOnHover: [],
  selected: null,
  menu: null,
  pendingMenuFocus: null,
  pendingFocusId: null,
  rowCache: new Map(),
  renderedNodes: [],
  visibleRows: [],
  busySet: new Set(),
  scrollNode: null,
  listNode: null,
  errorNode: null,
  errorText: null,
};

/** @type {any} */
let snapshot = null;
let bootError = "";

function sendAction(name, payload = {}) {
  return /** @type {Promise<any>} */ (window.kagan.request({ type: "action", name, payload })).then((response) => {
    if (response && response.state) applyState(response.state);
    return response;
  }, (error) => {
    console.error("kanban list action failed", name, error);
    return { ok: false, error: String(error) };
  });
}

function visibleRows() {
  if (!snapshot) return [];
  const rows = sidebarRows(
    snapshot.sidebar.projects,
    snapshot.tickets,
    snapshot.sidebar.threads,
    snapshot.context.projectId,
    ui.expanded,
    ui.collapsed,
    ui.frozen,
  );
  const all = withOtherThreads(rows, ui.collapsed);
  const threadId = snapshot.context.threadId;
  return ui.onlyNeeds
    ? all.filter((row) => row.project || row.kind === "other" || row.needs || row.pinned || (threadId != null && row.thread?.id === threadId))
    : all;
}

function ensureSkeleton() {
  if (ui.listNode) return;
  root.replaceChildren();
  const error = el("div", "list-error");
  const message = tiny("", "destructive");
  error.append(message, textButton({
    id: "retry-list",
    label: "Retry",
    className: "small",
    onClick: () => void sendAction("retry", {}),
  }), textButton({
    id: "dismiss-list-error",
    label: "Dismiss",
    className: "small",
    onClick: () => void sendAction("dismissError", {}),
  }));
  error.hidden = true;
  const scroll = el("div", "list-scroll");
  const listNode = el("div", "sidebar-list");
  listNode.id = "kanban-sidebar";
  listNode.setAttribute("role", "list");
  listNode.setAttribute("aria-label", "Ticket list");
  scroll.append(listNode);
  root.append(error, scroll);
  ui.errorNode = error;
  ui.errorText = message;
  ui.scrollNode = scroll;
  ui.listNode = listNode;
}

function rowSignature(row) {
  const ticket = row.kind === "ticket" ? row.ticket : null;
  const current = row.id === ui.selected
    || (row.thread != null && isShown(row.thread.id))
    || (ticket != null && !ui.expanded.has(row.id) && (row.threads ?? []).some((thread) => isShown(thread.id)));
  const thread = row.thread;
  const own = row.kind === "ticket" ? (row.threads ?? []) : thread ? [thread] : [];
  const menuOpen = ui.menu === `row:${row.id}`;
  return JSON.stringify([
    row.kind, row.id, row.depth, current, menuOpen, ui.expanded.has(row.id), ui.collapsed.has(row.id), ui.onlyNeeds, row.project?.name, row.needs,
    ticket ? [ticket.id, ticket.number, ticket.title, ticket.stage, ticket.proposed] : null,
    thread ? [thread.id, thread.title, thread.status, thread.agent, thread.indicator, thread.indicatorLabel, thread.lastReadAt, thread.latestAttentionAt, ui.busySet.has(thread.id)] : null,
    own.map((item) => `${item.id}:${item.pinned ? 1 : 0}`).join(","),
  ]);
}

function cachedRow(row) {
  const signature = rowSignature(row);
  const cached = ui.rowCache.get(row.id);
  if (cached && cached.signature === signature) return cached.node;
  const node = row.project ? projectRow(row) : row.kind === "other" ? otherRow(row) : itemRow(row);
  ui.rowCache.set(row.id, { signature, node });
  return node;
}

function render() {
  if (!snapshot) {
    root.replaceChildren(el("div", "kagan-empty", bootError ? `Couldn't open the ticket list: ${bootError}` : "Loading…"));
    return;
  }
  ensureSkeleton();
  const savedFocus = captureFocus(root);
  root.className = "list-root";
  if (snapshot.error) {
    ui.errorText.textContent = snapshot.error;
    ui.errorNode.hidden = false;
  } else {
    ui.errorNode.hidden = true;
    ui.errorText.textContent = "";
  }
  const rows = visibleRows();
  ui.visibleRows = rows;
  const ids = new Set(rows.map((row) => row.id));
  for (const id of ui.rowCache.keys()) if (!ids.has(id)) ui.rowCache.delete(id);
  const nodes = rows.map(cachedRow);
  const same = nodes.length === ui.renderedNodes.length && nodes.every((node, index) => node === ui.renderedNodes[index]);
  if (!same) {
    ui.listNode.replaceChildren(...nodes);
    ui.renderedNodes = nodes;
  }
  restoreFocus(savedFocus);
  applyPendingFocus(ui);
}

function applyState(next) {
  if (!next) return;
  if (snapshot && next.rev < snapshot.rev) return;
  snapshot = next;
  ui.busySet = new Set(Array.isArray(next.busyIds) ? next.busyIds : []);
  if (!ui.hasState) {
    ui.hasState = true;
    ui.collapsed = new Set(Array.isArray(next.prefs?.collapsed) ? next.prefs.collapsed : []);
    ui.onlyNeeds = Boolean(next.prefs?.onlyNeeds);
  }
  render();
}

function isShown(threadId) {
  return threadId === snapshot.context.threadId || snapshot.onScreen.includes(threadId);
}

/** @param {any} row */
function openRow(row) {
  const payload = row.thread
    ? { threadId: row.thread.id }
    : {
      projectId: row.project ? row.project.id : row.ticket.projectId,
      ticketId: row.project ? null : row.ticket.id,
    };
  void sendAction("openRow", payload);
}

function toggleCollapsed(id) {
  if (ui.collapsed.has(id)) ui.collapsed.delete(id);
  else ui.collapsed.add(id);
  render();
  void sendAction("setCollapsed", { collapsed: [...ui.collapsed] });
}

function toggleOnlyNeeds() {
  ui.onlyNeeds = !ui.onlyNeeds;
  ui.renderedNodes = [];
  render();
  void sendAction("setOnlyNeeds", { onlyNeeds: ui.onlyNeeds });
}

/** @param {any} row */
function projectRow(row) {
  const folded = ui.collapsed.has(row.id);
  const node = el("div", "project-row");
  node.id = `project:${row.id}`;
  node.setAttribute("role", "listitem");
  const fold = el("button", "kagan-button text-action project-fold");
  fold.type = "button";
  fold.id = `fold:${row.id}`;
  fold.setAttribute("aria-expanded", String(!folded));
  fold.setAttribute("aria-label", `${folded ? "Show" : "Hide"} ${row.project.name} rows`);
  fold.append(el("span", "chevron", folded ? "▸" : "▾"), el("span", "project-name", row.project.name));
  fold.addEventListener("click", () => toggleCollapsed(row.id));
  node.append(fold);
  if (row.needs > 0) {
    const badge = el("span", "badge", String(row.needs));
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", `${row.needs} ${row.needs === 1 ? "ticket needs" : "tickets need"} you`);
    node.append(badge);
  }
  const focus = textButton({
    id: `focus:${row.id}`,
    label: ui.onlyNeeds ? "Focus on" : "Focus",
    ariaLabel: `Focus ${row.project.name} rows`,
    className: `header-action${ui.onlyNeeds ? " lit" : ""}`,
    title: ui.onlyNeeds ? "Show only rows that need you" : "Focus on rows that need you",
    onClick: () => toggleOnlyNeeds(),
  });
  focus.setAttribute("aria-pressed", String(ui.onlyNeeds));
  node.append(focus);
  node.append(textButton({
    id: `new:${row.id}`,
    label: "+ New",
    ariaLabel: `New thread in ${row.project.name}`,
    className: "header-action",
    title: "Start a new thread in this project",
    onClick: () => void sendAction("newThread", { projectId: row.project.id }),
  }));
  node.append(textButton({
    id: `board:${row.id}`,
    label: "Board",
    ariaLabel: `Open ${row.project.name} board`,
    className: "header-action",
    title: "Open the board",
    onClick: () => void sendAction("openRow", { projectId: row.project.id, ticketId: null }),
  }));
  return node;
}

/** @param {any} row */
function otherRow(row) {
  const folded = ui.collapsed.has(row.id);
  const node = el("div", "other-row");
  node.id = row.id;
  node.setAttribute("role", "listitem");
  const fold = el("button", "kagan-button text-action other-fold");
  fold.type = "button";
  fold.id = `fold:${row.id}`;
  fold.setAttribute("aria-expanded", String(!folded));
  fold.setAttribute("aria-label", `${folded ? "Show" : "Hide"} other threads`);
  fold.append(el("span", "chevron", folded ? "▸" : "▾"), el("span", "other-name", "Other threads"));
  fold.addEventListener("click", () => toggleCollapsed(row.id));
  node.append(fold);
  const count = el("span", "trailing", String(row.count));
  count.setAttribute("role", "img");
  count.setAttribute("aria-label", `${row.count} ${row.count === 1 ? "thread" : "threads"}`);
  node.append(count);
  return node;
}

/** @param {any} row @param {any} ticket */
function leadMark(row, ticket) {
  const box = el("span", "lead");
  if (ticket) {
    box.append(stageGlyph(ticket.stage));
    return box;
  }
  const mark = agentGlyph(row.thread?.agent);
  if (mark) {
    box.classList.add("agent-mark");
    box.append(mark);
    return box;
  }
  box.append(el("span", row.kind === "ticket-thread" ? "thread-dot" : "thread-ring"));
  return box;
}

const INDICATOR_MARK = {
  needs: "needs-dot",
  failed: "failed-bang",
  working: "spinner",
  ended: "ended-dot",
  unread: "unread-dot",
};

/** @param {any} thread */
function statusMark(thread) {
  if (!thread) return null;
  const box = el("span", "trailing");
  let label = "";
  if (typeof thread.indicator === "string") {
    const mark = INDICATOR_MARK[/** @type {keyof typeof INDICATOR_MARK} */ (thread.indicator)];
    if (!mark) return null;
    box.append(el("span", mark, mark === "failed-bang" ? "!" : undefined));
    label = thread.indicatorLabel || thread.indicator;
  } else if (thread.status === "starting" || thread.status === "running" || ui.busySet.has(thread.id) || thread.busy === true) {
    box.append(el("span", "spinner"));
    label = statusWord(thread.status === "starting" ? "starting" : "active");
  } else if (thread.status === "error") {
    box.append(el("span", "failed-bang", "!"));
    label = statusWord("error");
  } else if ((thread.lastReadAt ?? 0) < (thread.latestAttentionAt ?? 0)) {
    box.append(el("span", "unread-dot"));
    label = statusWord("unread");
  } else return null;
  box.setAttribute("role", "img");
  box.setAttribute("aria-label", label);
  return box;
}

/** @param {any} row */
function itemRow(row) {
  const ticket = row.kind === "ticket" ? row.ticket : null;
  const current = row.id === ui.selected
    || (row.thread != null && isShown(row.thread.id))
    || (ticket != null && !ui.expanded.has(row.id) && (row.threads ?? []).some((thread) => isShown(thread.id)));
  const item = el("div", "sidebar-row-item");
  item.id = `row:${row.id}`;
  item.setAttribute("role", "listitem");
  if (row.thread) item.dataset.threadId = row.thread.id;
  if (row.ticket) item.dataset.ticketId = row.ticket.id;
  const node = el("div", `sidebar-row${current ? " current" : ""}`);
  node.dataset.current = current ? "true" : "false";
  if (row.thread) node.dataset.threadId = row.thread.id;
  node.style.paddingLeft = `${Math.min(1 + (row.depth ?? 0), 3) * 12}px`;
  const title = ticket ? `#${ticket.number} ${ticket.title}` : row.thread.title;
  const open = el("button", "kagan-button text-action row-open");
  open.type = "button";
  open.id = `row-open:${row.id}`;
  open.setAttribute("aria-label", title);
  open.append(leadMark(row, ticket));
  if (ticket) open.append(el("span", "row-number", `#${ticket.number}`));
  open.append(el("span", "row-title", ticket ? ticket.title : row.thread.title));
  if (ticket?.proposed) open.append(el("span", "pill", "Proposed"));
  open.addEventListener("click", () => {
    ui.selected = row.id;
    openRow(row);
    render();
  });
  node.append(open);
  const mark = statusMark(row.thread);
  if (mark) node.append(mark);
  if ((row.threads?.length ?? 0) > 1) {
    const expanded = ui.expanded.has(row.id);
    const expand = el("button", "kagan-button text-action row-expand");
    expand.type = "button";
    expand.id = `expand:${row.id}`;
    expand.textContent = `${row.threads.length} ${expanded ? "▾" : "▸"}`;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.setAttribute("aria-label", `${expanded ? "Hide" : "Show"} ${row.threads.length} threads`);
    expand.addEventListener("click", (event) => {
      event.stopPropagation();
      if (expanded) ui.expanded.delete(row.id);
      else ui.expanded.add(row.id);
      render();
    });
    node.append(expand);
  }
  const openMenu = ui.menu === `row:${row.id}`;
  const trigger = el("button", "kagan-button icon-button row-menu-trigger");
  trigger.id = `row-menu:${row.id}`;
  node.append(trigger);
  item.append(node);
  const menu = menuControl({
    key: `row:${row.id}`,
    id: trigger.id,
    label: "···",
    title: "Row actions",
    ariaLabel: `Row actions for ${title}`,
    trigger,
    items: () => rowActions(row).flatMap((action, index) => (index > 0 ? [{ separator: true }, {
      id: `row-action:${action.id}:${row.id}`,
      label: action.label,
      onSelect: () => {
        void sendAction("rowAction", {
          action: action.id,
          threadIds: action.threadIds,
          pinned: action.pinned,
          projectId: action.projectId,
          ticketId: action.ticketId,
        });
      },
    }] : [{
      id: `row-action:${action.id}:${row.id}`,
      label: action.label,
      onSelect: () => {
        void sendAction("rowAction", {
          action: action.id,
          threadIds: action.threadIds,
          pinned: action.pinned,
          projectId: action.projectId,
          ticketId: action.ticketId,
        });
      },
    }])),
    ui,
    render,
    menuClassName: "inline-row-menu",
  });
  if (openMenu) {
    const wrap = el("div", "row-menu-wrap");
    wrap.append(menu);
    item.append(wrap);
  }
  return item;
}

function onKey(event) {
  if (!snapshot) return;
  const target = event.target;
  if (target instanceof Element && target.closest("input, textarea, select, [contenteditable=true]")) return;
  if (target instanceof Element && target.closest("button, a") && (event.key === "Enter" || event.key === " " || event.key === "Spacebar")) return;
  const all = ui.visibleRows;
  const rows = all.filter((row) => row.kind !== "other");
  if (!rows.length) return;
  const found = rows.findIndex((row) => row.id === ui.selected);
  const ix = found === -1 ? 0 : found;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const at = Math.max(0, Math.min(rows.length - 1, found + (event.key === "ArrowDown" ? 1 : -1)));
    ui.selected = rows[at]?.id ?? ui.selected;
    render();
  } else if (event.key === "Enter" && rows[ix]) {
    event.preventDefault();
    ui.selected = rows[ix].id;
    openRow(rows[ix]);
    render();
  } else if (event.key === "n" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const need = [...rows.slice(ix + 1), ...rows.slice(0, ix + 1)].find((row) => row.needs && !row.project);
    if (need) {
      event.preventDefault();
      ui.selected = need.id;
      openRow(need);
      render();
    }
  } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && rows[ix]?.ticket) {
    event.preventDefault();
    if (event.key === "ArrowRight") ui.expanded.add(rows[ix].ticket.id);
    else ui.expanded.delete(rows[ix].ticket.id);
    render();
  }
}

root.addEventListener("keydown", onKey);
root.addEventListener("pointerenter", () => {
  if (!snapshot) return;
  ui.frozenOnHover = visibleRows().map((row) => row.id);
  ui.frozen = ui.frozenOnHover;
});
root.addEventListener("pointerleave", () => {
  ui.frozenOnHover = [];
  ui.frozen = [];
});

window.addEventListener("kagan", (event) => {
  const detail = /** @type {any} */ (/** @type {CustomEvent} */ (event).detail);
  if (detail && detail.type === "state" && detail.state) applyState(detail.state);
});

async function refreshState() {
  try {
    const response = /** @type {any} */ (await window.kagan.request({ type: "state" }));
    if (response && response.state) applyState(response.state);
  } catch (error) {
    bootError = error instanceof Error ? error.message : String(error);
    render();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshState();
});

render();
void refreshState();

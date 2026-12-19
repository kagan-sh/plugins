// @ts-check
// Board page controller: renders the board and ticket detail, sends intents to the plugin, and
// never polls. State arrives on requests and plugin pushes.
import { AGE_WARN_DAYS } from "../rules.js";
import { STAGES, TITLES, canNest, parseDrag, planMove, rankOrder, dropOnCard, dropOnColumn, dropOnLoose, ticketMatches } from "../model.js";
import { looseThreads, ticketCount, ticketsIn, waitingTickets } from "../view-model.js";
import { applyPendingFocus, button, captureFocus, el, menuControl, restoreFocus, statusMark, textButton, tiny } from "./dom.js";
import { renderCard } from "./cards-view.js";
import { renderForm, requestIssues } from "./forms-view.js";
import { renderTicketView } from "./ticket-view.js";

const root = /** @type {HTMLElement} */ (document.getElementById("app"));

/** @type {any} */
let snapshot = null;
let bootError = "";

const ui = {
  hasState: false,
  search: "",
  doneLimit: 5,
  looseLimit: 20,
  composerOpen: false,
  composer: "",
  openThreads: new Set(),
  jumpIndex: -1,
  jumpId: null,
  form: null,
  section: "overview",
  editCommentId: null,
  commentDraft: "",
  pendingMove: null,
  preparePendingMove: null,
  personas: [],
  persona: "",
  sourceIds: new Set(),
  preparedNonce: 0,
  handledMoveNonce: 0,
  handledStartNonce: 0,
  lastTicketId: null,
  issueQuery: "",
  issueFilters: { label: "", assignee: "", author: "" },
  issues: [],
  issuesLoading: false,
  issuesError: "",
  issuesToken: 0,
  dialog: null,
  menu: null,
  pendingMenuFocus: null,
  pendingFocusId: null,
  focusDialog: false,
  drag: null,
  over: null,
  pendingMoveRequest: null,
};

/** @param {string} name @param {Record<string, any>} [payload] @returns {Promise<any>} */
async function sendAction(name, payload = {}) {
  try {
    const response = /** @type {any} */ (await window.kagan.request({ type: "action", name, payload }));
    if (response && response.state) applyState(response.state);
    return response || { ok: false };
  } catch (error) {
    console.error("kanban action failed", name, error);
    return { ok: false, error: String(error) };
  }
}

function render() {
  if (!snapshot) {
    root.replaceChildren(el("div", "kagan-empty", bootError ? `Couldn't open the board: ${bootError}` : "Loading…"));
    return;
  }
  const savedFocus = captureFocus(root);
  const scrolls = {};
  for (const node of root.querySelectorAll("[data-scroll-key]")) {
    if (node instanceof HTMLElement) scrolls[node.dataset.scrollKey] = node.scrollTop;
  }
  root.className = [
    "board-root",
    snapshot.looseOpen ? "loose-open" : "",
    ui.drag ? "dragging" : "",
    ui.drag ? `dragging-${ui.drag.kind}` : "",
    ui.search.trim() ? "searching" : "",
  ].filter(Boolean).join(" ");
  root.replaceChildren();
  if (snapshot.error) {
    const banner = el("div", "error-banner");
    banner.append(tiny(snapshot.error, "destructive grow"));
    banner.append(button({ id: "retry-board", label: "Retry", className: "small", onClick: () => ctx.retry() }));
    root.append(banner);
  }
  if (snapshot.note) {
    const note = el("div", "note-banner");
    note.append(tiny(snapshot.note));
    root.append(note);
  }
  if (!snapshot.projectId) {
    root.append(el("div", "board-empty-center", "Create a project to see its tickets here."));
  } else if (snapshot.ticketId && snapshot.ticket) {
    root.append(renderTicketView(ctx));
  } else {
    root.append(buildToolbar());
    const content = el("div", "board-content");
    content.id = "board-content";
    for (const node of buildBoardContent()) content.append(node);
    root.append(content);
  }
  if (ui.dialog) root.append(renderDialog());
  for (const node of root.querySelectorAll("[data-scroll-key]")) {
    if (node instanceof HTMLElement && scrolls[node.dataset.scrollKey] != null) node.scrollTop = scrolls[node.dataset.scrollKey];
  }
  restoreFocus(savedFocus);
  applyPendingFocus(ui);
  if (ui.focusDialog) {
    ui.focusDialog = false;
    const target = root.querySelector(".dialog .primary, .dialog select, .dialog button");
    if (target instanceof HTMLElement) target.focus();
  }
}

function renderBoardContentOnly() {
  const content = document.getElementById("board-content");
  if (!content) { render(); return; }
  content.replaceChildren();
  for (const node of buildBoardContent()) content.append(node);
}

/** @param {any} next */
function applyState(next) {
  if (!next) return;
  if (snapshot && next.rev < snapshot.rev) return;
  const previousTicket = snapshot ? snapshot.ticketId : null;
  const firstState = !ui.hasState;
  snapshot = next;
  ui.hasState = true;
  if (next.ticketId !== ui.lastTicketId) {
    ui.form = null;
    ui.section = "overview";
    ui.editCommentId = null;
    ui.commentDraft = "";
    ui.pendingMove = null;
    ui.menu = null;
    ui.lastTicketId = next.ticketId ?? null;
  }
  if (next.prepared && next.prepared.nonce > ui.preparedNonce) {
    ui.preparedNonce = next.prepared.nonce;
    if (firstState) {
      // A page that reloaded does not reopen a form from an earlier visit.
    } else {
    const prepared = next.prepared;
    ui.form = { kind: prepared.form, prompt: "" };
    ui.personas = Array.isArray(prepared.personas) ? prepared.personas : [];
    ui.persona = prepared.persona ?? "";
    ui.section = "overview";
    ui.pendingMove = ui.preparePendingMove;
    ui.preparePendingMove = null;
    if (prepared.form === "handoff" || prepared.form === "consolidate") {
      const sources = snapshot.ticket?.handoffSources ?? [];
      ui.sourceIds = new Set(prepared.form === "handoff" ? sources.slice(0, 1).map((item) => item.id) : sources.map((item) => item.id));
    } else {
      ui.sourceIds = new Set();
    }
    }
  }
  if (snapshot.requestedMove && snapshot.requestedMove.nonce !== ui.handledMoveNonce
    && snapshot.ticket && snapshot.ticket.id === snapshot.requestedMove.ticketId) {
    const request = snapshot.requestedMove;
    ui.handledMoveNonce = request.nonce;
    void sendAction("consumeRequest", { kind: "move", nonce: request.nonce });
    ui.pendingMoveRequest = { ticket: snapshot.ticket, stage: request.stage };
  }
  if (snapshot.requestedStart && snapshot.requestedStart.nonce !== ui.handledStartNonce
    && snapshot.ticket && snapshot.ticket.id === snapshot.requestedStart.ticketId) {
    const request = snapshot.requestedStart;
    ui.handledStartNonce = request.nonce;
    void sendAction("consumeRequest", { kind: "start", nonce: request.nonce });
    void sendAction("prepare", { form: "start", ticketId: request.ticketId });
  }
  render();
  if (ui.pendingMoveRequest) {
    const pending = ui.pendingMoveRequest;
    ui.pendingMoveRequest = null;
    moveFlow(pending.ticket, pending.stage);
  }
  void previousTicket;
}

/** @param {any} detail */
function handleIssues(detail) {
  if (!detail || detail.token !== ui.issuesToken) return;
  ui.issuesLoading = false;
  if (detail.error) {
    ui.issuesError = String(detail.error);
    ui.issues = [];
  } else {
    ui.issuesError = "";
    ui.issues = Array.isArray(detail.issues) ? detail.issues : [];
  }
  render();
}

/** @param {any} detail */
function handleResult(detail) {
  if (!detail || typeof detail !== "object") return;
  if (detail.action === "linkRepo" && detail.ok) {
    if (ui.form && (ui.form.kind === "link" || ui.form.kind === "repos")) {
      if (detail.closeForm) ui.form = null;
      else ui.form.repo = "";
    }
    render();
  } else if (detail.action === "importIssue" && detail.ok) {
    ui.form = null;
    render();
  } else if (!detail.ok) {
    render();
  }
}

function buildToolbar() {
  const s = snapshot;
  const bar = el("div", "board-toolbar");
  const select = el("select", "kagan-select board-project");
  select.id = "board-project";
  select.setAttribute("aria-label", "Project");
  for (const project of s.projects) {
    const option = el("option", "", project.name);
    option.value = project.id;
    select.append(option);
  }
  select.value = s.projectId ?? "";
  select.addEventListener("change", () => {
    ui.menu = null;
    ui.form = null;
    ui.jumpIndex = -1;
    void sendAction("selectProject", { projectId: select.value });
  });
  bar.append(select);
  bar.append(textButton({
    id: "repos",
    label: s.repos.length ? `Repos ${s.repos.length}` : "Repos",
    onClick: () => {
      ui.menu = null;
      ui.form = { kind: "repos", repo: "" };
      ui.issues = [];
      ui.issuesError = "";
      ui.issuesLoading = false;
      render();
      void sendAction("maybeAutoLink", {});
    },
  }));
  bar.append(textButton({ id: "rules", label: "Rules", onClick: () => openRulesForm() }));
  const shown = new Set(s.shown);
  if (s.projects.length > 1) {
    bar.append(menuControl({
      key: "board-more",
      id: "board-more",
      label: "More",
      items: s.projects.filter((project) => project.id !== s.projectId).map((project) => ({
        label: `${shown.has(project.id) ? "Hide" : "Also show"} ${project.name}`,
        onSelect: () => void sendAction("toggleShown", { projectId: project.id }),
      })),
      ui,
      render,
    }));
  }
  bar.append(el("span", "spacer"));
  bar.append(attentionButtons(true));
  const search = el("input", "kagan-field board-search");
  search.id = "board-search";
  search.type = "search";
  search.setAttribute("aria-label", "Search tickets and threads");
  search.placeholder = "Search tickets and threads";
  search.value = ui.search;
  search.addEventListener("input", () => {
    ui.search = search.value;
    root.classList.toggle("searching", Boolean(ui.search.trim()));
    renderBoardContentOnly();
  });
  bar.append(search);
  return bar;
}

/** @param {boolean} loose */
function attentionButtons(loose) {
  const fragment = document.createDocumentFragment();
  const s = snapshot;
  const shown = new Set(s.shown);
  const need = waitingTickets(s.data, s.projectId, shown);
  if (need.length) {
    const btn = el("button", "kagan-button text-action attention-button");
    btn.type = "button";
    btn.id = "next-needs";
    btn.title = "Jump to the next one. Press N.";
    btn.setAttribute("aria-label", `${need.length} ${need.length === 1 ? "needs" : "need"} you`);
    btn.append(el("span", "needs-dot"), document.createTextNode(`${need.length} ${need.length === 1 ? "needs" : "need"} you`));
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (snapshot.ticketId) void sendAction("closeTicket", {}).then(() => jumpNext());
      else jumpNext();
    });
    fragment.append(btn);
  }
  if (loose) {
    const looseCount = s.data.loose.filter((thread) => thread.projectId === s.projectId || shown.has(thread.projectId)).length;
    if (looseCount || s.looseOpen) {
      fragment.append(textButton({
        id: "loose-toggle",
        label: looseCount ? `${looseCount} loose` : "Loose threads",
        title: "Threads that are not on a ticket",
        onClick: () => {
          ui.form = null;
          ui.menu = null;
          void sendAction("setLoose", { open: !snapshot.looseOpen });
        },
      }));
    }
  }
  return fragment;
}

function jumpNext() {
  if (!snapshot) return;
  const shown = new Set(snapshot.shown);
  const waiting = waitingTickets(snapshot.data, snapshot.projectId, shown);
  if (!waiting.length) return;
  ui.jumpIndex = (ui.jumpIndex + 1) % waiting.length;
  const target = waiting[ui.jumpIndex];
  ui.jumpId = target.id;
  if (!ticketMatches(target, ui.search)) ui.search = "";
  if (target.stage === "done") {
    const list = ticketsIn(snapshot.data, snapshot.projectId, shown, "done", "");
    const index = list.findIndex((ticket) => ticket.id === target.id);
    if (index >= ui.doneLimit) ui.doneLimit = index + 1;
  }
  ui.pendingFocusId = `ticket:${target.id}`;
  ui.form = null;
  render();
  const card = document.getElementById(`ticket:${target.id}`);
  if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function openRulesForm() {
  const rules = snapshot.rules[snapshot.projectId] ?? { ageWarnDays: AGE_WARN_DAYS, wipLimit: null };
  ui.menu = null;
  ui.form = {
    kind: "rules",
    warnDays: String(rules.ageWarnDays),
    wipLimit: rules.wipLimit == null ? "" : String(rules.wipLimit),
  };
  render();
}

function openImportForm() {
  ui.menu = null;
  ui.form = { kind: "import" };
  ui.issues = [];
  ui.issuesError = "";
  ui.issuesLoading = false;
  requestIssues(ctx);
}

function closeForm() {
  ui.form = null;
  ui.pendingMove = null;
  ui.menu = null;
  render();
}

function beginEdit() {
  const ticket = snapshot.ticket;
  if (!ticket) return;
  ui.section = "overview";
  ui.form = { kind: "edit", title: ticket.title, description: ticket.description ?? "" };
  ui.pendingFocusId = "ticket-title-input";
  render();
}

/** @param {string} form @param {string} ticketId @param {object} [options] */
function prepare(form, ticketId, options = {}) {
  ui.menu = null;
  void sendAction("prepare", { form, ticketId, ...options });
}

function openTicket(id) {
  ui.menu = null;
  ui.form = null;
  ui.section = "overview";
  ui.editCommentId = null;
  ui.commentDraft = "";
  ui.pendingMove = null;
  ui.dialog = null;
  render();
  void sendAction("openTicket", { ticketId: id });
}

function openUrl(url) {
  void sendAction("openUrl", { url });
}

function toast(message) {
  void sendAction("toast", { message });
}

/** @param {any} dialog */
function openDialog(dialog) {
  ui.menu = null;
  ui.dialog = dialog;
  ui.focusDialog = true;
  render();
}

function closeDialog() {
  ui.dialog = null;
  render();
}

/** @param {string} ticketId @param {string} stage @param {string} [resolution] */
function finishMove(ticketId, stage, resolution) {
  ui.dialog = null;
  render();
  void sendAction("finishMove", { id: ticketId, stage, resolution });
}

/** @param {any} ticket @param {string} stage @param {string} [resolution] */
function moveFlow(ticket, stage, resolution = "done") {
  const plan = planMove(ticket, stage, resolution);
  if (plan.action === "ignore") return;
  if (plan.action === "refuse") { toast(plan.reason); return; }
  if (plan.action === "confirm-done") {
    openDialog({ kind: "confirm-done", ticketId: ticket.id, resolution: plan.resolution, wont: plan.resolution === "wont-do" });
    return;
  }
  if (plan.action === "handoff") {
    openDialog({ kind: "handoff-move", ticketId: ticket.id, stage: plan.stage });
    return;
  }
  finishMove(ticket.id, plan.stage, plan.resolution);
}

/** @param {any} ticket @param {"before" | "after"} side */
function openRankDialog(ticket, side) {
  openDialog({ kind: "rank", ticketId: ticket.id, side });
}

/** @param {any} ticket */
function openParentDialog(ticket) {
  openDialog({ kind: "parent", ticketId: ticket.id });
}

/** @param {any} thread */
function openAttachDialog(thread) {
  openDialog({ kind: "attach-thread", threadId: thread.id, projectId: thread.projectId });
}

/** @param {any} ticket */
function confirmDeleteTicket(ticket) {
  openDialog({ kind: "delete-ticket", ticketId: ticket.id });
}

/** @param {any} comment */
function confirmDeleteComment(comment) {
  openDialog({ kind: "delete-comment", commentId: comment.id });
}

function findTicket(id) {
  return snapshot?.data.tickets.find((ticket) => ticket.id === id) ?? null;
}

function closeMissingDialog() {
  ui.dialog = null;
  return null;
}

function renderDialog() {
  const dialog = ui.dialog;
  if (!dialog) return null;
  const overlay = el("div", "dialog-backdrop");
  const sheet = el("div", "dialog");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  overlay.addEventListener("click", (event) => { if (event.target === overlay) closeDialog(); });
  overlay.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeDialog();
  });
  const addTitle = (text) => {
    const title = el("div", "dialog-title", text);
    title.id = "dialog-title";
    sheet.setAttribute("aria-labelledby", "dialog-title");
    sheet.append(title);
  };
  const addBody = (text) => sheet.append(el("div", "dialog-body", text));
  const actions = el("div", "dialog-actions");
  const cancel = (id, label = "Cancel") => textButton({ id, label, onClick: () => closeDialog() });
  if (dialog.kind === "confirm-done") {
    const ticket = findTicket(dialog.ticketId);
    if (!ticket) return closeMissingDialog();
    const wont = dialog.wont;
    addTitle(`Move #${ticket.number} to Done${wont ? " as won't do" : ""}?`);
    addBody("This archives every live thread on the ticket. Moving it out of Done brings back the threads this move archived. Won't do ends the ticket the same way.");
    actions.append(cancel(`cancel-done:${ticket.id}`));
    actions.append(button({
      id: `alt-done:${ticket.id}`,
      label: wont ? "Move to Done and archive threads" : "Archive as won't do",
      className: "small",
      onClick: () => finishMove(ticket.id, "done", wont ? "done" : "wont-do"),
    }));
    actions.append(button({
      id: `confirm-done:${ticket.id}`,
      label: wont ? "Archive as won't do" : "Move to Done and archive threads",
      className: "primary small",
      onClick: () => finishMove(ticket.id, "done", dialog.resolution),
    }));
  } else if (dialog.kind === "handoff-move") {
    const ticket = findTicket(dialog.ticketId);
    if (!ticket) return closeMissingDialog();
    addTitle(`Move #${ticket.number} to ${TITLES[dialog.stage]}?`);
    addBody("Move keeps the current threads. Hand off asks a thread to write a handoff and starts a new one from it.");
    actions.append(cancel(`cancel-move:${ticket.id}`));
    actions.append(button({
      id: `handoff-move:${ticket.id}`,
      label: "Hand off…",
      className: "small",
      onClick: () => {
        ui.dialog = null;
        ui.preparePendingMove = { id: ticket.id, stage: dialog.stage };
        ui.section = "overview";
        render();
        void sendAction("prepare", { form: "handoff", ticketId: ticket.id, personaStage: dialog.stage });
      },
    }));
    actions.append(button({
      id: `just-move:${ticket.id}`,
      label: "Move without starting a thread",
      className: "small",
      onClick: () => finishMove(ticket.id, dialog.stage, "done"),
    }));
  } else if (dialog.kind === "rank") {
    const ticket = findTicket(dialog.ticketId);
    if (!ticket) return closeMissingDialog();
    const word = dialog.side === "before" ? "above" : "below";
    addTitle(`Rank #${ticket.number} ${word} another ticket in this project.`);
    const peers = snapshot.data.tickets
      .filter((p) => p.projectId === ticket.projectId && p.stage === "backlog" && p.id !== ticket.id)
      .sort(rankOrder);
    if (peers.length) {
      const select = el("select", "kagan-select");
      select.id = `rank-${dialog.side}:${ticket.id}`;
      select.setAttribute("aria-label", "Choose a ticket");
      const placeholder = el("option", "", "Choose a ticket");
      placeholder.value = "";
      placeholder.disabled = true;
      placeholder.selected = true;
      select.append(placeholder);
      for (const peer of peers) {
        const option = el("option", "", `#${peer.number} ${peer.title}`);
        option.value = peer.id;
        select.append(option);
      }
      select.addEventListener("change", () => {
        if (!select.value) return;
        const place = dialog.side === "before" ? { before: select.value } : { after: select.value };
        closeDialog();
        void sendAction("rank", { id: ticket.id, place });
      });
      sheet.append(select);
    } else {
      addBody("No other Backlog ticket in this project.");
    }
    actions.append(cancel(`cancel-rank:${ticket.id}`));
  } else if (dialog.kind === "parent") {
    const ticket = findTicket(dialog.ticketId);
    if (!ticket) return closeMissingDialog();
    addTitle(`Set the parent of #${ticket.number}.`);
    const peers = snapshot.data.tickets.filter((p) => canNest(snapshot.data.tickets, ticket.id, p.id));
    const select = el("select", "kagan-select");
    select.id = `parent-pick:${ticket.id}`;
    select.setAttribute("aria-label", "Choose a parent");
    const none = el("option", "", "No parent");
    none.value = "none";
    select.append(none);
    for (const peer of peers) {
      const option = el("option", "", `#${peer.number} ${peer.title}`);
      option.value = peer.id;
      select.append(option);
    }
    select.addEventListener("change", () => {
      closeDialog();
      void sendAction("setParent", { id: ticket.id, parentId: select.value === "none" ? null : select.value });
    });
    sheet.append(select);
    actions.append(cancel(`cancel-parent:${ticket.id}`));
  } else if (dialog.kind === "attach-thread") {
    addTitle("Add this thread to a ticket.");
    const choices = snapshot.data.tickets.filter((ticket) => ticket.projectId === dialog.projectId && !ticket.proposed && ticket.stage !== "done");
    const select = el("select", "kagan-select");
    select.id = `attach-thread:${dialog.threadId}`;
    select.setAttribute("aria-label", "Choose a ticket");
    const placeholder = el("option", "", "Choose a ticket");
    placeholder.value = "";
    placeholder.disabled = true;
    placeholder.selected = true;
    select.append(placeholder);
    for (const choice of choices) {
      const option = el("option", "", `#${choice.number} ${choice.title}`);
      option.value = choice.id;
      select.append(option);
    }
    if (!choices.length) select.disabled = true;
    select.addEventListener("change", () => {
      if (!select.value) return;
      closeDialog();
      void sendAction("attach", { ticketId: select.value, threadId: dialog.threadId });
    });
    sheet.append(select);
    actions.append(cancel(`cancel-attach:${dialog.threadId}`));
  } else if (dialog.kind === "delete-ticket") {
    const ticket = findTicket(dialog.ticketId) ?? (snapshot.ticket && snapshot.ticket.id === dialog.ticketId ? snapshot.ticket : null);
    if (!ticket) return closeMissingDialog();
    const count = ticket.threads.length;
    addTitle(`Delete #${ticket.number}?`);
    addBody(count
      ? `Its ${count} thread${count === 1 ? "" : "s"} will be archived. You can unarchive them from kagan later.`
      : "The ticket and its comments will be deleted.");
    actions.append(cancel(`cancel-delete:${ticket.id}`));
    actions.append(button({
      id: `confirm-delete:${ticket.id}`,
      label: "Delete ticket",
      className: "danger small",
      onClick: () => {
        closeDialog();
        void sendAction("deleteTicket", { id: ticket.id });
      },
    }));
  } else if (dialog.kind === "delete-comment") {
    addTitle("Delete this comment?");
    actions.append(cancel(`cancel-delete-comment:${dialog.commentId}`));
    actions.append(button({
      id: `confirm-delete-comment:${dialog.commentId}`,
      label: "Delete comment",
      className: "primary small",
      onClick: () => {
        closeDialog();
        void sendAction("deleteComment", { id: dialog.commentId });
      },
    }));
  }
  sheet.append(actions);
  overlay.append(sheet);
  return overlay;
}

function buildBoardContent() {
  const s = snapshot;
  const nodes = [];
  if (ui.form) {
    const wrap = el("div", "board-form-wrap");
    wrap.append(renderForm(ctx));
    nodes.push(wrap);
  }
  const needle = ui.search.trim();
  const shown = new Set(s.shown);
  const loose = looseThreads(s.data, s.projectId, shown, needle);
  const count = ticketCount(s.data, s.projectId, shown, needle);
  if (needle && count === 0 && loose.length === 0) {
    const empty = el("div", "board-no-match stack");
    empty.append(tiny(`Nothing matches “${needle}”`));
    empty.append(button({
      id: "clear-search",
      label: "Clear search",
      onClick: () => {
        ui.search = "";
        root.classList.remove("searching");
        const search = document.getElementById("board-search");
        if (search instanceof HTMLInputElement) search.value = "";
        renderBoardContentOnly();
      },
    }));
    nodes.push(empty);
    return nodes;
  }
  const columns = el("div", "board-columns");
  columns.append(renderLoose(loose));
  for (const stage of STAGES) columns.append(renderColumn(stage));
  nodes.push(columns);
  return nodes;
}

/** @param {string} stage */
function renderColumn(stage) {
  const s = snapshot;
  const needle = ui.search.trim();
  const shown = new Set(s.shown);
  const tickets = ticketsIn(s.data, s.projectId, shown, stage, needle);
  const visible = stage === "done" && !needle ? tickets.slice(0, ui.doneLimit) : tickets;
  const rules = s.rules[s.projectId] ?? { ageWarnDays: AGE_WARN_DAYS, wipLimit: null };
  const ownWorking = s.data.tickets.filter((ticket) => ticket.projectId === s.projectId && ticket.stage === "in-progress").length;
  const over = stage === "in-progress" && rules.wipLimit !== null && ownWorking > rules.wipLimit;
  const active = ui.over && ui.over.id === `column:${stage}`;
  const column = el("div", "column");
  column.id = `column:${stage}`;
  column.dataset.column = stage;
  if (active) column.classList.add("drop-active");
  if (!tickets.length) column.classList.add("column-empty");
  const heading = el("div", "column-heading");
  heading.append(el("div", "column-title", TITLES[stage]));
  if (over || tickets.length) {
    heading.append(tiny(over ? `${ownWorking} / ${rules.wipLimit}` : String(tickets.length), over ? "warn" : ""));
  }
  column.append(heading);
  const body = el("div", "column-body");
  body.dataset.scrollKey = `column-${stage}`;
  for (const ticket of visible) body.append(renderCard(ctx, ticket));
  const label = el("div", "drop-label");
  if (active && ui.over.label) label.textContent = ui.over.label;
  body.append(label);
  const hint = el("div", "drop-hint-empty");
  hint.append(el("span", "drop-hint-card", "Drop here"), el("span", "drop-hint-thread", "Drop to make a ticket"));
  body.append(hint);
  if (stage === "backlog" && !needle) {
    const footer = el("div", "new-ticket-row");
    if (ui.composerOpen) {
      const composer = el("input", "kagan-field");
      composer.id = "new-ticket-composer";
      composer.type = "text";
      composer.setAttribute("aria-label", "New ticket title");
      composer.value = ui.composer;
      composer.addEventListener("input", () => { ui.composer = composer.value; });
      composer.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          void submitComposer();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          ui.composerOpen = false;
          ui.composer = "";
          ui.pendingFocusId = "new-ticket";
          render();
        }
      });
      footer.append(composer);
    } else {
      footer.append(textButton({
        id: "new-ticket",
        label: "+ New ticket",
        onClick: () => {
          ui.composerOpen = true;
          ui.composer = "";
          ui.pendingFocusId = "new-ticket-composer";
          render();
        },
      }));
    }
    if (s.repos.length) {
      footer.append(textButton({ id: "import-issue", label: "Import issue", onClick: () => openImportForm() }));
    }
    body.append(footer);
  }
  column.append(body);
  if (stage === "done" && !needle && visible.length < tickets.length) {
    const more = el("div", "column-footer");
    more.append(button({
      id: "more-done",
      label: `Show ${tickets.length - visible.length} more`,
      className: "small",
      onClick: () => { ui.doneLimit += 20; render(); },
    }));
    column.append(more);
  }
  return column;
}

async function submitComposer() {
  const title = ui.composer.trim();
  if (!title) return;
  ui.pendingFocusId = "new-ticket-composer";
  const result = await sendAction("createTicket", { title });
  if (result && result.ok) {
    ui.composer = "";
    ui.composerOpen = true;
    ui.pendingFocusId = "new-ticket-composer";
    render();
  }
}

/** @param {any[]} loose */
function renderLoose(loose) {
  const s = snapshot;
  const active = ui.over && ui.over.id === "loose";
  const column = el("div", "column loose-column");
  column.id = "loose";
  column.dataset.loose = "1";
  if (active) column.classList.add("drop-active");
  const heading = el("div", "column-heading");
  const left = el("div", "row baseline");
  left.append(el("div", "column-title", "Loose threads"), tiny(String(loose.length)));
  heading.append(left);
  heading.append(textButton({
    id: "loose-close",
    label: "Hide",
    onClick: () => void sendAction("setLoose", { open: false }),
  }));
  column.append(heading);
  const body = el("div", "column-body loose-body");
  body.dataset.scrollKey = "loose";
  body.append(tiny("Not on a ticket yet. Drag one onto a ticket or a column."));
  for (const thread of loose.slice(0, ui.looseLimit)) {
    const row = el("div", "row loose-row");
    row.dataset.drag = `thread:${thread.id}`;
    row.draggable = true;
    if (ui.drag && ui.drag.kind === "thread" && ui.drag.id === thread.id) row.classList.add("dimmed");
    row.append(statusMark(thread.status));
    row.append(textButton({
      id: `loose-open:${thread.id}`,
      label: thread.title,
      title: thread.title,
      className: "grow truncate",
      onClick: () => void sendAction("openThread", { threadId: thread.id }),
    }));
    row.append(menuControl({
      key: `loose-menu:${thread.id}`,
      id: `loose-menu:${thread.id}`,
      label: "···",
      title: "Thread actions",
      ariaLabel: `Thread actions for ${thread.title}`,
      className: "icon-button",
      items: [
        { label: "Open thread", onSelect: () => void sendAction("openThread", { threadId: thread.id }) },
        { label: "New ticket", onSelect: () => void sendAction("createThreadTicket", { threadId: thread.id, stage: "backlog" }) },
        { label: "Start in progress", onSelect: () => void sendAction("createThreadTicket", { threadId: thread.id, stage: "in-progress" }) },
        { label: "Add to ticket…", onSelect: () => openAttachDialog(thread) },
        { label: "Archive thread", onSelect: () => void sendAction("archiveThread", { threadId: thread.id }) },
      ],
      ui,
      render,
    }));
    body.append(row);
  }
  if (!loose.length) {
    const empty = el("div", "loose-empty");
    empty.append(tiny(ui.drag && ui.drag.kind === "thread" ? "Drop to take it off its ticket" : "Every thread is on a ticket"));
    body.append(empty);
  } else if (loose.length > ui.looseLimit) {
    body.append(button({
      id: "more-loose",
      label: `Show ${loose.length - ui.looseLimit} more`,
      className: "small",
      onClick: () => { ui.looseLimit += 20; render(); },
    }));
  }
  const label = el("div", "drop-label");
  if (active && ui.over.label) label.textContent = ui.over.label;
  body.append(label);
  column.append(body);
  return column;
}

function applyDrop(decision) {
  if (!decision || decision.action === "ignore") return;
  if (decision.action === "refuse") { toast(decision.reason); return; }
  if (decision.action === "move") {
    const ticket = snapshot.data.tickets.find((item) => item.id === decision.id);
    if (ticket) moveFlow(ticket, decision.stage);
    return;
  }
  if (decision.action === "rank") { void sendAction("rank", { id: decision.id, place: decision.place }); return; }
  if (decision.action === "nest") { void sendAction("setParent", { id: decision.id, parentId: decision.parentId }); return; }
  if (decision.action === "attach") { void sendAction("attach", { ticketId: decision.ticketId, threadId: decision.threadId }); return; }
  if (decision.action === "detach") { void sendAction("detachThread", { threadId: decision.threadId }); return; }
  if (decision.action === "create") { void sendAction("createThreadTicket", { threadId: decision.threadId, stage: decision.stage }); return; }
}

function clearOver() {
  if (ui.over && ui.over.element) ui.over.element.classList.remove("drop-active", "drop-top", "drop-bottom");
  for (const label of root.querySelectorAll(".drop-label")) label.textContent = "";
  ui.over = null;
}

/** @param {Element} element @param {string} id @param {string | null} side @param {string} label */
function setOver(element, id, side, label) {
  if (ui.over && ui.over.element === element && ui.over.side === side && ui.over.label === label) return;
  clearOver();
  element.classList.add("drop-active");
  if (side === "top") element.classList.add("drop-top");
  if (side === "bottom") element.classList.add("drop-bottom");
  ui.over = { id, side, label, element };
  if (label && element.classList.contains("column")) {
    const labelNode = element.querySelector(".drop-label");
    if (labelNode) labelNode.textContent = label;
  }
}

/** @param {DragEvent} event */
function dropTargetOf(event) {
  if (!(event.target instanceof Element)) return null;
  return event.target.closest("[data-ticket-id], [data-column], [data-loose]");
}

/** @param {DragEvent} event @param {Element} target @returns {any} */
function decisionAt(event, target) {
  if (!ui.drag) return null;
  const payload = `${ui.drag.kind}:${ui.drag.id}`;
  const tickets = snapshot.data.tickets;
  if (target.hasAttribute("data-ticket-id")) {
    const ticket = tickets.find((item) => item.id === target.getAttribute("data-ticket-id"));
    if (!ticket) return null;
    const rect = target.getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const side = ratio < 0.25 ? "top" : ratio > 0.75 ? "bottom" : "middle";
    return { decision: dropOnCard(payload, side, ticket, tickets, snapshot.data.loose), id: ticket.id, side };
  }
  if (target.hasAttribute("data-column")) {
    const stage = target.getAttribute("data-column") ?? "";
    return { decision: dropOnColumn(payload, stage, tickets), id: `column:${stage}`, side: null };
  }
  if (target.hasAttribute("data-loose")) {
    return { decision: dropOnLoose(payload, tickets), id: "loose", side: null };
  }
  return null;
}

/** @param {DragEvent} event */
function onDragStart(event) {
  const target = event.target instanceof Element ? event.target.closest("[data-drag]") : null;
  if (!target) return;
  if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) {
    event.preventDefault();
    return;
  }
  const parsed = parseDrag(target.getAttribute("data-drag") ?? "");
  if (!parsed) return;
  ui.drag = parsed;
  if (event.dataTransfer) {
    event.dataTransfer.setData("text/plain", `${parsed.kind}:${parsed.id}`);
    event.dataTransfer.effectAllowed = "move";
  }
  root.classList.add("dragging", `dragging-${parsed.kind}`);
  target.classList.add("dimmed");
}

/** @param {DragEvent} event */
function onDragOver(event) {
  if (!ui.drag) return;
  const target = dropTargetOf(event);
  if (!target) { clearOver(); return; }
  const found = decisionAt(event, target);
  if (!found) { clearOver(); return; }
  const label = found.decision && found.decision.label ? String(found.decision.label) : "";
  if (!label) { clearOver(); return; }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  setOver(target, found.id, found.side, label);
}

/** @param {DragEvent} event */
function onDragLeave(event) {
  if (!ui.drag || !ui.over) return;
  const target = ui.over.element;
  const related = event.relatedTarget;
  if (related instanceof Node && (target.contains(related) || root.contains(related))) return;
  clearOver();
}

/** @param {DragEvent} event */
function onDrop(event) {
  if (!ui.drag) return;
  const target = dropTargetOf(event);
  if (!target) { cancelDrag(); return; }
  event.preventDefault();
  const found = decisionAt(event, target);
  cancelDrag();
  if (found && found.decision) applyDrop(found.decision);
}

function onDragEnd() {
  cancelDrag();
}

function cancelDrag() {
  clearOver();
  ui.drag = null;
  root.classList.remove("dragging", "dragging-thread", "dragging-ticket");
  for (const node of root.querySelectorAll(".dimmed")) node.classList.remove("dimmed");
}

const ctx = {
  ui,
  get snapshot() { return snapshot; },
  render,
  sendAction,
  attentionButtons,
  moveFlow,
  finishMove,
  openTicket,
  openUrl,
  toast,
  prepare,
  closeForm,
  beginEdit,
  openParentDialog,
  openRankDialog,
  confirmDeleteTicket,
  confirmDeleteComment,
  retry: () => { void sendAction("retry", {}); },
};

// Persistent listeners.
root.addEventListener("click", (event) => {
  if (!ui.menu) return;
  if (event.target instanceof Element && event.target.closest(".menu-anchor")) return;
  ui.menu = null;
  render();
});
root.addEventListener("dragstart", onDragStart);
root.addEventListener("dragover", onDragOver);
root.addEventListener("dragleave", onDragLeave);
root.addEventListener("drop", onDrop);
root.addEventListener("dragend", onDragEnd);
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  if (event.key === "Escape" && ui.form && !ui.menu && !ui.dialog) {
    event.preventDefault();
    closeForm();
    return;
  }
  if (ui.dialog || ui.form || ui.menu) return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable=true]")) return;
  if ((event.key === "n" || event.key === "N") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (!snapshot || !snapshot.projectId) return;
    event.preventDefault();
    if (snapshot.ticketId) void sendAction("closeTicket", {}).then(() => jumpNext());
    else jumpNext();
  }
});

window.addEventListener("kagan", (event) => {
  const detail = /** @type {any} */ (/** @type {CustomEvent} */ (event).detail);
  if (!detail || typeof detail !== "object") return;
  if (detail.type === "state" && detail.state) applyState(detail.state);
  else if (detail.type === "issues") handleIssues(detail);
  else if (detail.type === "result") handleResult(detail);
});

async function refreshState(type = "state") {
  try {
    const response = /** @type {any} */ (await window.kagan.request({ type }));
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
void refreshState("boot");

// @ts-check
// Board page controller: renders the board and ticket detail, sends intents to the plugin, and
// never polls. State arrives on requests and plugin pushes.
import { AGE_WARN_DAYS, GATE_DEFAULTS } from "../rules.js";
import { STAGES, TITLES, boardIndex, linkChoices, parseDrag, planMove, rankOrder, dropOnCard, dropOnColumn, dropOnLoose, threadDisplayStatus, ticketMatches } from "../model.js";
import { boardView, ticketsIn, waitingTickets } from "../view-model.js";
import { applyPendingFocus, button, captureFocus, el, menuControl, restoreFocus, statusMark, svgIcon, textButton, tiny } from "./dom.js";
import { cardSignature, renderCard } from "./cards-view.js";
import { renderForm, requestIssues } from "./forms-view.js";
import { renderTicketView } from "./ticket-view.js";
import { renderOrchestratorFooter } from "./orchestrator-footer.js";
import { applyGateResponse, beginGateTransition, gateSpecLabel, prefersReducedMotion } from "./gate-transition.js";

const root = /** @type {HTMLElement} */ (document.getElementById("app"));
const CARD_GLIDE_SETTLE_MS = 260;
/** @type {Map<HTMLElement, { body: Element | null, timer: any }>} */
const cardGlides = new Map();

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
  menuFilter: "",
  pendingMenuFocus: null,
  pendingFocusId: null,
  formOpener: null,
  composerQueue: [],
  composerPending: false,
  narrow: null,
  focusDialog: false,
  focusForm: false,
  drag: null,
  over: null,
  pendingMoveRequest: null,
  cardCache: new Map(),
  reboundTransitions: new Map(),
  indexCache: null,
  indexData: null,
  openingTicketId: null,
  dialogReturnFocusId: null,
  returnTicketId: null,
  view: null,
  waiting: [],
  orchestratorOpen: false,
  orchestratorSetupOpen: false,
  orchestratorDraft: "",
  orchestratorSending: false,
  orchestratorError: "",
  transition: null,
  gatePopover: null,
};

const nodes = { search: null, searchWrap: null, searchClear: null, composer: null };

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

function dataIndex() {
  if (ui.indexData !== snapshot?.data) {
    ui.indexData = snapshot?.data ?? null;
    ui.indexCache = snapshot?.data ? boardIndex(snapshot.data.tickets, snapshot.data.loose) : null;
  }
  return ui.indexCache;
}

function pruneCardCache() {
  if (!snapshot?.data) {
    ui.cardCache.clear();
    ui.reboundTransitions.clear();
    return;
  }
  const ids = new Set(snapshot.data.tickets.map((ticket) => ticket.id));
  for (const id of ui.cardCache.keys()) if (!ids.has(id)) ui.cardCache.delete(id);
  for (const id of ui.reboundTransitions.keys()) if (!ids.has(id)) ui.reboundTransitions.delete(id);
}

function cachedCard(ticket) {
  const signature = cardSignature(ctx, ticket);
  const cached = ui.cardCache.get(ticket.id);
  if (cached && cached.signature === signature) return cached.node;
  const node = renderCard(ctx, ticket);
  ui.cardCache.set(ticket.id, { signature, node });
  return node;
}

function ensureSearch() {
  if (nodes.searchWrap) return nodes.searchWrap;
  const wrap = el("div", "board-search-wrap");
  const icon = svgIcon("search", "board-search-icon");
  const search = el("input", "kagan-field board-search");
  search.id = "board-search";
  search.type = "search";
  search.setAttribute("aria-label", "Search tickets and threads");
  search.placeholder = "Search tickets and threads";
  search.value = ui.search;
  const clear = el("button", "board-search-clear");
  clear.type = "button";
  clear.id = "board-search-clear";
  clear.title = "Clear search";
  clear.setAttribute("aria-label", "Clear search");
  clear.append(svgIcon("x"));
  clear.hidden = !ui.search;
  clear.addEventListener("click", (event) => {
    event.stopPropagation();
    setSearch("");
    ui.pendingFocusId = "board-search";
    renderBoardContentOnly();
  });
  search.addEventListener("input", () => {
    ui.search = search.value;
    clear.hidden = !ui.search;
    root.classList.toggle("searching", Boolean(ui.search.trim()));
    renderBoardContentOnly();
  });
  wrap.append(icon, search, clear);
  nodes.search = search;
  nodes.searchWrap = wrap;
  nodes.searchClear = clear;
  return wrap;
}

/** @param {string} value */
function setSearch(value) {
  ui.search = value;
  root.classList.toggle("searching", Boolean(ui.search.trim()));
  if (nodes.search) nodes.search.value = value;
  if (nodes.searchClear) nodes.searchClear.hidden = !value;
}

function ensureComposer() {
  if (nodes.composer) return nodes.composer;
  const composer = el("input", "kagan-field");
  composer.id = "new-ticket-composer";
  composer.type = "text";
  composer.setAttribute("aria-label", "New ticket title");
  composer.placeholder = "Title";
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
      setComposer("");
      ui.pendingFocusId = "new-ticket";
      render();
    }
  });
  nodes.composer = composer;
  return composer;
}

/** @param {string} value */
function setComposer(value) {
  ui.composer = value;
  if (nodes.composer) nodes.composer.value = value;
}

function updateView() {
  const shown = new Set(snapshot.shown);
  ui.view = boardView(snapshot.data, snapshot.projectId, shown, ui.search);
  ui.waiting = ui.search.trim() ? boardView(snapshot.data, snapshot.projectId, shown, "").waiting : ui.view.waiting;
}

const EMPTY_COLUMN = {
  backlog: "No tickets yet. Add one above.",
  "in-progress": "No tickets in progress.",
  review: "Nothing to review.",
  done: "Nothing done yet.",
};

function createColumnState(stage) {
  const column = el("div", "column");
  column.id = `column:${stage}`;
  column.dataset.column = stage;
  const heading = el("div", "column-heading");
  const main = el("div", "column-heading-main");
  const count = el("span", "tiny column-count");
  count.hidden = true;
  main.append(el("h2", "column-title", TITLES[stage]), count);
  const checksButton = el("button", "column-checks");
  checksButton.type = "button";
  checksButton.id = `column-checks:${stage}`;
  checksButton.hidden = true;
  checksButton.setAttribute("aria-haspopup", "dialog");
  checksButton.setAttribute("aria-expanded", "false");
  const checksLabel = el("span", "column-checks-label");
  checksButton.append(svgIcon("shield-check", "column-checks-icon"), checksLabel);
  checksButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = ui.gatePopover === stage ? null : stage;
    ui.gatePopover = open;
    if (!open) ui.pendingFocusId = `column-checks:${stage}`;
    renderBoardContentOnly();
  });
  heading.append(main, checksButton);
  const body = el("div", "column-body");
  body.dataset.scrollKey = `column-${stage}`;
  const emptyNote = el("div", "column-empty-note", EMPTY_COLUMN[stage]);
  const label = el("div", "drop-label");
  const hint = el("div", "drop-hint-empty");
  hint.append(el("span", "drop-hint-card", "Drop here"), el("span", "drop-hint-thread", "Drop to make a ticket"));
  body.append(emptyNote, label, hint);
  column.append(heading, body);
  return { column, heading, main, count, checksButton, checksLabel, gatesPopover: null, body, label, hint, emptyNote, cards: [], footer: null };
}

/** @param {string} stage */
function columnGateTransitions(stage) {
  const gates = snapshot?.gates?.[snapshot.projectId];
  if (!gates || typeof gates !== "object") return [];
  const out = [];
  for (const key of Object.keys(GATE_DEFAULTS)) {
    if (!key.endsWith(`->${stage}`)) continue;
    const specs = Array.isArray(gates[key]) ? gates[key] : [];
    if (!specs.length) continue;
    const from = key.split("->")[0];
    out.push({ key, from, to: stage, specs });
  }
  return out;
}

/** @param {string} stage */
function transitionTargets(stage) {
  const list = [];
  const visible = (projectId) => !projectId || projectId === snapshot?.projectId || (snapshot?.shown ?? []).includes(projectId);
  const server = snapshot?.transitions && typeof snapshot.transitions === "object" ? Object.values(snapshot.transitions) : [];
  for (const transition of server) {
    if (!transition || transition.to !== stage) continue;
    if (transition.stage !== "running" && transition.stage !== "passed") continue;
    if (!visible(transition.projectId)) continue;
    list.push(transition);
  }
  const local = ui.transition;
  if (local && local.to === stage && (local.stage === "running" || local.stage === "passed") && !(snapshot?.transitions && snapshot.transitions[local.ticketId])) list.push(local);
  return list;
}

/** @param {any} state @param {string} stage */
function syncColumnGates(state, stage) {
  const transitions = columnGateTransitions(stage);
  const total = transitions.reduce((sum, transition) => sum + transition.specs.length, 0);
  const label = `${total} check${total === 1 ? "" : "s"}`;
  const lines = transitions.map((transition) => {
    const specs = transition.specs.map(gateSpecLabel).join(", ");
    return `${TITLES[/** @type {keyof typeof TITLES} */ (transition.from)] ?? transition.from} → ${TITLES[/** @type {keyof typeof TITLES} */ (stage)]}: ${specs}`;
  });
  state.checksButton.hidden = total === 0;
  if (state.checksLabel.textContent !== label) state.checksLabel.textContent = label;
  const tooltip = lines.join("\n");
  if (state.checksButton.title !== tooltip) state.checksButton.title = tooltip;
  state.checksButton.setAttribute("aria-expanded", String(ui.gatePopover === stage));
  state.checksButton.setAttribute("aria-label", `${label} before entering ${TITLES[stage]}`);
  const open = ui.gatePopover === stage && total > 0;
  if (!open) {
    if (state.gatesPopover) {
      state.gatesPopover.remove();
      state.gatesPopover = null;
    }
    return;
  }
  if (!state.gatesPopover) {
    state.gatesPopover = el("div", "column-gates-popover");
    state.gatesPopover.setAttribute("role", "dialog");
    state.gatesPopover.setAttribute("aria-label", `Gates entering ${TITLES[stage]}`);
    state.column.append(state.gatesPopover);
  }
  const signature = tooltip;
  if (state.gatesPopover.dataset.signature === signature) return;
  state.gatesPopover.dataset.signature = signature;
  state.gatesPopover.replaceChildren(...lines.map((line) => el("div", "column-gates-line", line)));
}

function makeNoMatch(needle) {
  const empty = el("div", "board-no-match stack");
  empty.append(tiny(`Nothing matches “${needle}”`));
  empty.append(button({
    id: "clear-search",
    label: "Clear search",
    onClick: () => {
      setSearch("");
      ui.pendingFocusId = "board-search";
      renderBoardContentOnly();
    },
  }));
  return empty;
}

function ensureShell() {
  if (ui.shell) return ui.shell;
  const toolbar = el("div", "board-toolbar");
  toolbar.append(ensureSearch());
  const content = el("div", "board-content");
  content.id = "board-content";
  const formWrap = el("div", "board-form-wrap board-form-backdrop");
  formWrap.hidden = true;
  formWrap.addEventListener("click", (event) => {
    if (event.target === formWrap) closeForm(true);
  });
  formWrap.addEventListener("animationend", () => {
    formWrap.classList.remove("modal-enter");
  });
  formWrap.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeForm(true);
      return;
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(
      formWrap.querySelectorAll("button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href]"),
      (node) => /** @type {HTMLElement} */ (node),
    );
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  const boardHost = el("div", "board-host");
  const columns = el("div", "board-columns");
  boardHost.append(columns);
  content.append(formWrap, boardHost);
  const states = new Map();
  for (const stage of STAGES) {
    const state = createColumnState(stage);
    states.set(stage, state);
    columns.append(state.column);
  }
  const newTicketRow = el("div", "new-ticket-row");
  const importButton = textButton({ id: "import-issue", label: "Import issue", onClick: () => openImportForm() });
  const footer = el("div", "board-footer");
  footer.id = "board-footer";
  const shell = { toolbar, content, formWrap, boardHost, columns, states, newTicketRow, importButton, looseNode: null, footer };
  for (const child of [...root.children]) {
    if (!child.classList.contains("error-banner") && !child.classList.contains("note-banner")) child.remove();
  }
  root.append(toolbar, content, footer);
  ui.shell = shell;
  return shell;
}

/** @param {any} shell */
function syncFooter(shell) {
  const node = renderOrchestratorFooter(ctx);
  if (!node) {
    if (shell.footer.firstChild) shell.footer.replaceChildren();
    shell.footer.hidden = true;
    return;
  }
  shell.footer.hidden = false;
  if (node.parentNode !== shell.footer) shell.footer.replaceChildren(node);
}

function syncColumnState(state, stage, view) {
  const s = snapshot;
  const needle = ui.search.trim();
  const tickets = view.columns[stage];
  const visible = stage === "done" && !needle ? tickets.slice(0, ui.doneLimit) : tickets;
  const rules = s.rules[s.projectId] ?? { ageWarnDays: AGE_WARN_DAYS, wipLimit: null };
  const over = stage === "in-progress" && rules.wipLimit !== null && view.wipCount > rules.wipLimit;
  const active = Boolean(ui.over && ui.over.id === `column:${stage}`);
  state.column.classList.toggle("drop-active", active);
  state.column.classList.toggle("column-empty", !tickets.length);
  state.column.classList.toggle("transition-target", transitionTargets(stage).length > 0);
  syncColumnGates(state, stage);
  const countText = over || tickets.length ? (over ? `${view.wipCount} / ${rules.wipLimit}` : String(tickets.length)) : "";
  if (state.count.textContent !== countText) state.count.textContent = countText;
  state.count.hidden = !countText;
  const countClass = over ? "tiny column-count warn" : "tiny column-count";
  if (state.count.className !== countClass) state.count.className = countClass;
  const desired = visible.map((ticket) => cachedCard(ticket));
  const previous = state.cards;
  const same = previous.length === desired.length && previous.every((node, index) => node === desired[index]);
  if (!same) {
    const wanted = new Set(desired);
    for (const old of previous) if (!wanted.has(old) && old.parentNode === state.body) old.remove();
    const present = previous.filter((node) => wanted.has(node) && node.parentNode === state.body);
    if (!present.length && desired.length) {
      const fragment = document.createDocumentFragment();
      for (const node of desired) fragment.append(node);
      state.body.insertBefore(fragment, state.emptyNote);
    } else {
      let at = 0;
      for (const node of desired) {
        if (present[at] === node) { at += 1; continue; }
        state.body.insertBefore(node, present[at] ?? state.emptyNote);
        const from = present.indexOf(node);
        if (from >= 0) present.splice(from, 1);
        present.splice(at, 0, node);
        at += 1;
      }
    }
    state.cards = desired;
  }
  if (state.emptyNote.parentNode !== state.body) state.body.append(state.emptyNote);
  if (state.label.parentNode !== state.body) state.body.append(state.label);
  if (state.hint.parentNode !== state.body) state.body.append(state.hint);
  const labelText = active && ui.over?.label ? String(ui.over.label) : "";
  if (state.label.textContent !== labelText) state.label.textContent = labelText;
  const showMore = stage === "done" && !needle && visible.length < tickets.length;
  if (showMore) {
    const moreText = `Show ${tickets.length - visible.length} more`;
    if (!state.footer) {
      state.footer = el("div", "column-footer");
      state.footer.append(button({ id: "more-done", label: moreText, className: "column-more-button", onClick: () => { ui.doneLimit += 20; render(); } }));
      state.column.append(state.footer);
    } else {
      const btn = state.footer.querySelector("button");
      if (btn && btn.textContent !== moreText) btn.textContent = moreText;
    }
  } else if (state.footer) {
    state.footer.remove();
    state.footer = null;
  }
}

/** @param {any} shell */
function syncToolbar(shell) {
  for (const child of [...shell.toolbar.children]) if (child !== nodes.searchWrap) child.remove();
  nodes.search.placeholder = isNarrow() ? "Search" : "Search tickets and threads";
  const right = el("div", "toolbar-group toolbar-right");
  const filters = el("div", "toolbar-filters");
  filters.append(attentionButtons(true));
  if (filters.childNodes.length) right.append(filters);
  right.append(nodes.searchWrap, button({ id: "new-ticket", label: "+ New ticket", className: "primary small toolbar-primary", title: "New ticket (C)", onClick: () => openComposer() }));
  shell.toolbar.append(buildToolbarControls(), el("span", "spacer"), right);
}

/** @param {any} shell @param {string} needle */
function syncComposerRow(shell, needle) {
  const backlog = shell.states.get("backlog");
  if (needle) {
    if (shell.newTicketRow.parentNode) shell.newTicketRow.remove();
    return;
  }
  const wanted = [];
  if (ui.composerOpen) {
    const composer = ensureComposer();
    composer.placeholder = snapshot.busy && ui.composerQueue.length ? `Waiting to add ${ui.composerQueue.length}…` : "Title";
    wanted.push(composer);
  }
  if (snapshot.repos.length) wanted.push(shell.importButton);
  if (!wanted.length) {
    shell.newTicketRow.remove();
    return;
  }
  for (const child of [...shell.newTicketRow.children]) if (!wanted.includes(child)) child.remove();
  wanted.forEach((node, index) => {
    if (shell.newTicketRow.children[index] !== node) shell.newTicketRow.insertBefore(node, shell.newTicketRow.children[index] ?? null);
  });
  if (shell.newTicketRow.parentNode !== backlog.column) backlog.column.insertBefore(shell.newTicketRow, backlog.body);
}

/** @param {any} shell @param {any[]} loose */
function syncLoose(shell, loose) {
  const node = renderLoose(loose);
  if (shell.looseNode && shell.looseNode.parentNode === shell.columns) shell.looseNode.replaceWith(node);
  else shell.columns.prepend(node);
  shell.looseNode = node;
}

function syncShell(view) {
  const shell = ensureShell();
  syncToolbar(shell);
  if (ui.form) {
    const wasHidden = shell.formWrap.hidden;
    shell.formWrap.hidden = false;
    const formNode = renderForm(ctx, { modal: true });
    if (formNode) shell.formWrap.replaceChildren(formNode);
    if (wasHidden) shell.formWrap.classList.add("modal-enter");
  } else {
    shell.formWrap.hidden = true;
    shell.formWrap.classList.remove("modal-enter");
    shell.formWrap.replaceChildren();
  }
  const needle = ui.search.trim();
  if (needle && view.count === 0 && view.loose.length === 0) {
    shell.boardHost.replaceChildren(makeNoMatch(needle));
    return;
  }
  if (shell.columns.parentNode !== shell.boardHost) shell.boardHost.replaceChildren(shell.columns);
  syncLoose(shell, view.loose);
  for (const stage of STAGES) syncColumnState(shell.states.get(stage), stage, view);
  syncComposerRow(shell, needle);
  syncFooter(shell);
}

function renderDialogOverlay() {
  if (ui.dialog) {
    const overlay = renderDialog();
    if (!overlay) {
      if (ui.dialogNode) ui.dialogNode.remove();
      ui.dialogNode = null;
      return;
    }
    if (ui.dialogNode && ui.dialogNode.parentNode) ui.dialogNode.replaceWith(overlay);
    else root.append(overlay);
    ui.dialogNode = overlay;
  } else if (ui.dialogNode) {
    ui.dialogNode.remove();
    ui.dialogNode = null;
  }
}

function focusAfterRender() {
  applyPendingFocus(ui);
  if (ui.focusDialog) {
    ui.focusDialog = false;
    const target = root.querySelector(".dialog [data-autofocus], .dialog select, .dialog button");
    if (target instanceof HTMLElement) target.focus();
  }
  if (ui.focusForm) {
    ui.focusForm = false;
    const formRoot = root.querySelector(".board-form-wrap:not([hidden]) .form-card");
    const target = formRoot && (
      formRoot.querySelector("[data-autofocus]")
      ?? formRoot.querySelector("input:not(:disabled), textarea:not(:disabled), select:not(:disabled)")
      ?? formRoot.querySelector("button:not(:disabled)")
    );
    if (target instanceof HTMLElement) target.focus();
  }
}

/** What had the focus is gone: stay near it, on a control where the board's letter keys still work. @param {any} saved */
function keepFocus(saved) {
  if (!saved || document.activeElement !== document.body) return;
  const near = (saved.inForm && root.querySelector(".form-card :is(input, textarea, select, button):not(:disabled)")) || (saved.ticketId && document.getElementById(`ticket:${saved.ticketId}`)) || document.getElementById("back-board") || document.getElementById("new-ticket");
  if (near instanceof HTMLElement) near.focus({ preventScroll: true });
}

/** @returns {Map<string, { left: number, top: number, column: string }>} */
function captureCardRects() {
  const rects = new Map();
  if (prefersReducedMotion(window)) return rects;
  for (const node of root.querySelectorAll(".ticket-card[data-ticket-id]")) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.classList.contains("card-gliding") || cardGlides.has(node)) continue;
    const id = node.dataset.ticketId;
    if (!id) continue;
    const rect = node.getBoundingClientRect();
    if (!rect) continue;
    if (!rect.left && !rect.top && !rect.right && !rect.bottom && !rect.width && !rect.height) continue;
    const column = node.closest(".column")?.getAttribute("data-column") ?? "";
    rects.set(id, { left: Number(rect.left) || 0, top: Number(rect.top) || 0, column });
  }
  return rects;
}

/** @param {HTMLElement} node */
function endCardGlide(node) {
  const entry = cardGlides.get(node);
  if (!entry) return;
  cardGlides.delete(node);
  if (entry.timer != null && typeof clearTimeout === "function") clearTimeout(entry.timer);
  node.classList.remove("card-gliding");
  node.style.removeProperty("--card-glide-x");
  node.style.removeProperty("--card-glide-y");
  if (entry.body && ![...cardGlides.values()].some((item) => item.body === entry.body)) {
    entry.body.classList.remove("glide-unclip");
  }
}

/** @param {Map<string, { left: number, top: number, column: string }>} before */
function playCardGlides(before) {
  if (!before.size || prefersReducedMotion(window)) return;
  for (const node of root.querySelectorAll(".ticket-card[data-ticket-id]")) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.classList.contains("card-gliding") || cardGlides.has(node)) continue;
    const id = node.dataset.ticketId;
    const old = id ? before.get(id) : null;
    if (!old) continue;
    const rect = node.getBoundingClientRect();
    const dx = old.left - (Number(rect.left) || 0);
    const dy = old.top - (Number(rect.top) || 0);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    const column = node.closest(".column")?.getAttribute("data-column") ?? "";
    if (old.column === column && node.dataset.transitionState !== "passed") continue;
    node.classList.remove("card-gliding");
    node.style.setProperty("--card-glide-x", `${dx}px`);
    node.style.setProperty("--card-glide-y", `${dy}px`);
    const body = node.closest(".column-body");
    body?.classList.add("glide-unclip");
    node.classList.add("card-gliding");
    const entry = { body, timer: null };
    cardGlides.set(node, entry);
    if (typeof setTimeout === "function") {
      const timer = setTimeout(() => endCardGlide(node), CARD_GLIDE_SETTLE_MS);
      entry.timer = timer;
      const handle = /** @type {any} */ (timer);
      if (handle && typeof handle.unref === "function") handle.unref();
    }
  }
}

function render() {
  if (!snapshot) {
    root.replaceChildren(el("div", "kagan-empty", bootError ? `Couldn't open the board: ${bootError}` : "Loading…"));
    return;
  }
  const savedFocus = captureFocus(root);
  const cardRects = captureCardRects();
  pruneCardCache();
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
  updateView();
  const loadingTicket = !snapshot.ticket && Boolean(ui.openingTicketId || snapshot.ticketId);
  const normalBoard = Boolean(snapshot.projectId && !snapshot.ticketId && !ui.openingTicketId && !snapshot.error && !snapshot.note);
  if (normalBoard) {
    for (const child of [...root.children]) {
      if (child.classList.contains("error-banner") || child.classList.contains("note-banner")) child.remove();
    }
    syncShell(ui.view);
  } else {
    ui.shell = null;
    ui.dialogNode = null;
    root.replaceChildren();
    if (snapshot.error) {
      const banner = el("div", "error-banner");
      banner.append(tiny(snapshot.error, "destructive grow"));
      banner.append(button({ id: "retry-board", label: "Retry", className: "small", onClick: () => ctx.retry() }));
      banner.append(button({ id: "dismiss-error", label: "Dismiss", className: "small", onClick: () => ctx.dismissError() }));
      root.append(banner);
    }
    if (snapshot.note) {
      const note = el("div", "note-banner");
      note.append(tiny(snapshot.note));
      root.append(note);
    }
    if (!snapshot.projectId) {
      const empty = el("div", "board-empty-center stack");
      empty.append(tiny("No project to show yet. Add a project in kagan, then retry."));
      empty.append(button({ id: "retry-empty", label: "Retry", className: "small", onClick: () => ctx.retry() }));
      root.append(empty);
    } else if (snapshot.ticketId && snapshot.ticket) {
      root.append(renderTicketView(ctx));
    } else if (loadingTicket) {
      root.append(renderTicketLoading());
    } else {
      syncShell(ui.view);
    }
  }
  renderDialogOverlay();
  for (const node of root.querySelectorAll("[data-scroll-key]")) {
    if (node instanceof HTMLElement && scrolls[node.dataset.scrollKey] != null) node.scrollTop = scrolls[node.dataset.scrollKey];
  }
  playCardGlides(cardRects);
  restoreFocus(savedFocus);
  focusAfterRender();
  keepFocus(savedFocus);
}

function renderTicketLoading() {
  const view = el("div", "ticket-view");
  const chrome = el("div", "sheet ticket-chrome stack");
  const header = el("div", "row ticket-header");
  header.append(textButton({
    id: "back-board",
    label: "← All tickets",
    onClick: () => ctx.closeTicket(),
  }));
  chrome.append(header);
  const body = el("div", "sheet ticket-body ticket-loading");
  body.setAttribute("role", "status");
  body.setAttribute("aria-live", "polite");
  body.append(tiny("Loading ticket…"));
  view.append(chrome, body);
  return view;
}

function renderBoardContentOnly() {
  if (!snapshot) return;
  const savedFocus = captureFocus(root);
  const cardRects = captureCardRects();
  updateView();
  if (ui.shell) {
    syncShell(ui.view);
    playCardGlides(cardRects);
    restoreFocus(savedFocus);
    applyPendingFocus(ui);
    keepFocus(savedFocus);
    return;
  }
  render();
}

/** @param {any} next */
function applyState(next) {
  if (!next) return;
  if (snapshot && next.rev < snapshot.rev) return;
  const firstState = !ui.hasState;
  snapshot = next;
  ui.hasState = true;
  ui.indexCache = null;
  ui.indexData = null;
  if (ui.transition && next.transitions && Object.prototype.hasOwnProperty.call(next.transitions, ui.transition.ticketId)) {
    const live = next.transitions[ui.transition.ticketId];
    if (live && Number(live.updatedAt ?? 0) >= Number(ui.transition.startedAt ?? 0)) ui.transition = null;
  }
  if (ui.openingTicketId && ((next.ticketId === ui.openingTicketId && next.ticket) || next.ticketId === null || next.ticketId !== ui.openingTicketId)) {
    ui.openingTicketId = null;
  }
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
    ui.pendingFocusId = "thread-prompt";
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
    prepare("start", request.ticketId);
  }
  render();
  if (ui.pendingMoveRequest) {
    const pending = ui.pendingMoveRequest;
    ui.pendingMoveRequest = null;
    moveFlow(pending.ticket, pending.stage);
  }
  void drainComposer();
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
      if (detail.closeForm) { closeForm(); return; }
      ui.form.repo = "";
    }
    render();
  } else if (detail.action === "importIssue" && detail.ok) {
    closeForm();
  } else if (!detail.ok) {
    render();
  }
}

function isNarrow() {
  const width = root.clientWidth || window.innerWidth || 1024;
  return width <= 352;
}

function openReposForm(opener = "repos") {
  ui.menu = null;
  ui.form = { kind: "repos", repo: "" };
  ui.formOpener = opener;
  ui.focusForm = true;
  ui.issues = [];
  ui.issuesError = "";
  ui.issuesLoading = false;
  render();
  void sendAction("maybeAutoLink", {});
}

function buildToolbarControls() {
  const s = snapshot;
  const group = el("div", "toolbar-group toolbar-left");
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
    ui.transition = null;
    ui.gatePopover = null;
    ui.orchestratorError = "";
    void sendAction("selectProject", { projectId: select.value });
  });
  group.append(select);
  const secondary = el("div", "toolbar-secondary");
  secondary.append(textButton({
    id: "repos",
    label: s.repos.length ? `Repos ${s.repos.length}` : "Repos",
    onClick: () => openReposForm("repos"),
  }));
  secondary.append(textButton({ id: "rules", label: "Rules", onClick: () => openRulesForm("rules") }));
  const narrow = isNarrow();
  ui.narrow = narrow;
  const shown = new Set(s.shown);
  const more = [];
  if (narrow) {
    more.push({
      label: s.repos.length ? `Repos ${s.repos.length}` : "Repos",
      id: "more-repos",
      onSelect: () => openReposForm("board-more"),
    });
    more.push({ label: "Rules", id: "more-rules", onSelect: () => openRulesForm("board-more") });
  }
  for (const project of s.projects) {
    if (project.id === s.projectId) continue;
    more.push({ id: `more-project:${project.id}`, label: `${shown.has(project.id) ? "Hide" : "Also show"} ${project.name}`, onSelect: () => void sendAction("toggleShown", { projectId: project.id }) });
  }
  if (more.length) {
    secondary.append(menuControl({
      key: "board-more",
      id: "board-more",
      label: "More",
      className: "text-action",
      items: more,
      ui,
      render,
    }));
  }
  group.append(el("span", "toolbar-divider"), secondary);
  return group;
}

/** @param {boolean} loose */
function attentionButtons(loose) {
  const fragment = document.createDocumentFragment();
  const s = snapshot;
  const shown = new Set(s.shown);
  const need = ui.waiting && ui.waiting.length ? ui.waiting : waitingTickets(s.data, s.projectId, shown);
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
        className: `loose-button${s.looseOpen ? " active" : ""}`,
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
  const waiting = boardView(snapshot.data, snapshot.projectId, shown, "").waiting;
  if (!waiting.length) return;
  ui.jumpIndex = (ui.jumpIndex + 1) % waiting.length;
  const target = waiting[ui.jumpIndex];
  ui.jumpId = target.id;
  if (!ticketMatches(target, ui.search)) setSearch("");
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

function openRulesForm(opener = "rules") {
  const rules = snapshot.rules[snapshot.projectId] ?? { ageWarnDays: AGE_WARN_DAYS, wipLimit: null };
  ui.menu = null;
  ui.form = {
    kind: "rules",
    warnDays: String(rules.ageWarnDays),
    wipLimit: rules.wipLimit == null ? "" : String(rules.wipLimit),
  };
  ui.formOpener = opener;
  ui.focusForm = true;
  render();
}

function openImportForm() {
  ui.menu = null;
  ui.form = { kind: "import" };
  ui.formOpener = "import-issue";
  ui.focusForm = true;
  ui.issues = [];
  ui.issuesError = "";
  ui.issuesLoading = false;
  requestIssues(ctx);
}

/** @param {boolean} [forceFocus] */
function closeForm(forceFocus = false) {
  ui.form = null;
  ui.pendingMove = null;
  ui.menu = null;
  // A form can close after its action ends, when the person is already typing somewhere else.
  const active = document.activeElement;
  if (ui.formOpener && (forceFocus || active === document.body || active?.closest(".form-card") || active?.closest(".board-form-backdrop"))) {
    ui.pendingFocusId = ui.formOpener;
  }
  ui.formOpener = null;
  render();
}

function closeTicket() {
  const id = ui.returnTicketId ?? snapshot?.ticketId ?? null;
  ui.openingTicketId = null;
  ui.form = null;
  ui.pendingMove = null;
  ui.menu = null;
  ui.pendingFocusId = id ? `ticket:${id}` : "new-ticket";
  void sendAction("closeTicket", {});
}

function beginEdit() {
  const ticket = snapshot.ticket;
  if (!ticket) return;
  ui.section = "overview";
  ui.form = { kind: "edit", title: ticket.title, description: ticket.description ?? "" };
  ui.formOpener = "edit-ticket";
  ui.pendingFocusId = "ticket-title-input";
  render();
}

/** @param {string} form @param {string} ticketId @param {object} [options] */
function prepare(form, ticketId, options = {}) {
  ui.menu = null;
  ui.formOpener = snapshot.ticketId === ticketId ? document.activeElement?.id || null : null;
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
  ui.returnTicketId = id;
  ui.openingTicketId = id;
  ui.pendingFocusId = "back-board";
  render();
  void sendAction("openTicket", { ticketId: id }).then((response) => {
    if (response && response.ok) return;
    ui.openingTicketId = null;
    if (response?.state) applyState(response.state);
    else render();
  });
}

function openUrl(url) {
  void sendAction("openUrl", { url });
}

function toast(message) {
  void sendAction("toast", { message });
}

/** @param {any} dialog */
function openDialog(dialog) {
  const active = document.activeElement;
  const id = active instanceof HTMLElement ? active.id : "";
  const card = dialog.ticketId ? `ticket:${dialog.ticketId}` : "";
  ui.dialogReturnFocusId = card && document.getElementById(card)
    ? card
    : id && !id.includes(":row") && !id.startsWith("row-action")
      ? id
      : snapshot?.ticketId ? "back-board" : "new-ticket";
  ui.menu = null;
  ui.dialog = dialog;
  ui.focusDialog = true;
  render();
}

function closeDialog() {
  ui.dialog = null;
  if (ui.dialogReturnFocusId) ui.pendingFocusId = ui.dialogReturnFocusId;
  ui.dialogReturnFocusId = null;
  render();
}

/** @param {string} ticketId @param {string} stage @param {string} [resolution] */
function finishMove(ticketId, stage, resolution) {
  ui.dialog = null;
  if (ui.dialogReturnFocusId) ui.pendingFocusId = ui.dialogReturnFocusId;
  ui.dialogReturnFocusId = null;
  const ticket = findTicket(ticketId) ?? (snapshot?.ticket && snapshot.ticket.id === ticketId ? snapshot.ticket : null);
  const from = ticket?.stage ?? null;
  if (snapshot && ticket && from && from !== stage) {
    ui.transition = beginGateTransition(snapshot, ticket, from, stage, resolution ?? "done");
  } else {
    ui.transition = null;
  }
  render();
  void finishMoveRequest(ticketId, stage, resolution, ui.transition);
}

/** @param {string} ticketId @param {string} stage @param {string | undefined} resolution @param {any} active */
async function finishMoveRequest(ticketId, stage, resolution, active) {
  const response = await sendAction("finishMove", { id: ticketId, stage, resolution });
  if (!active || ui.transition !== active) return;
  if (response && response.ok) {
    ui.transition = applyGateResponse(active, response);
  } else if (response && response.blocked) {
    ui.transition = applyGateResponse(active, response);
  } else {
    ui.transition = null;
  }
  render();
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
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(sheet.querySelectorAll("button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href]"), (node) => /** @type {HTMLElement} */ (node));
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  const addTitle = (text) => {
    const title = el("div", "dialog-title", text);
    title.id = "dialog-title";
    sheet.setAttribute("aria-labelledby", "dialog-title");
    sheet.append(title);
  };
  const addBody = (text) => sheet.append(el("div", "dialog-body", text));
  const actions = el("div", "dialog-actions");
  const cancel = (id, label = "Cancel") => {
    const node = textButton({ id, label, onClick: () => closeDialog() });
    node.dataset.autofocus = "true";
    return node;
  };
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
    const peers = linkChoices(snapshot.data.tickets, ticket, ctx.index().byId).parentChoices;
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

function openComposer() {
  if (ui.search.trim()) setSearch("");
  ui.menu = null;
  ui.form = null;
  ui.composerOpen = true;
  setComposer("");
  ui.pendingFocusId = "new-ticket-composer";
  render();
}

function submitComposer() {
  const title = ui.composer.trim();
  if (!title) return;
  setComposer("");
  // The board can show another project, or an error, by the time a waiting title is added.
  ui.composerQueue.push({ title, projectId: snapshot.projectId, waited: ui.composerPending || snapshot.busy });
  void drainComposer();
}

async function drainComposer() {
  // Another action is running: the state that ends it comes back here.
  if (ui.composerPending || snapshot.busy) { if (ui.composerQueue.length) render(); return; }
  ui.composerPending = true;
  try {
    while (ui.composerQueue.length && !snapshot.busy) {
      const next = ui.composerQueue[0];
      const { title } = next;
      const result = await sendAction("createTicket", next);
      if (result?.busy) { next.waited = true; continue; }
      ui.composerQueue.shift();
      if (!result || !result.ok) {
        const current = ui.composer;
        setComposer(current ? `${title} ${current}` : title);
        if (!ui.composerOpen) {
          ui.composerOpen = true;
          render();
        }
      }
    }
  } finally {
    ui.composerPending = false;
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
    const displayStatus = threadDisplayStatus(thread);
    row.append(statusMark(displayStatus));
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
    const ticket = ctx.index()?.byId.get(decision.id);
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
  const index = ctx.index();
  if (target.hasAttribute("data-ticket-id")) {
    const ticket = index?.byId.get(target.getAttribute("data-ticket-id"));
    if (!ticket) return null;
    const rect = target.getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const side = ratio < 0.25 ? "top" : ratio > 0.75 ? "bottom" : "middle";
    return { decision: dropOnCard(payload, side, ticket, tickets, snapshot.data.loose, index), id: ticket.id, side };
  }
  if (target.hasAttribute("data-column")) {
    const stage = target.getAttribute("data-column") ?? "";
    return { decision: dropOnColumn(payload, stage, tickets, index), id: `column:${stage}`, side: null };
  }
  if (target.hasAttribute("data-loose")) {
    return { decision: dropOnLoose(payload, tickets, index), id: "loose", side: null };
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
  target.addEventListener("dragend", onDragEnd, { once: true });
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
  index: () => dataIndex(),
  transitionFor: (ticketId) => {
    const live = snapshot?.transitions && typeof snapshot.transitions === "object" ? snapshot.transitions[ticketId] : null;
    const local = ui.transition && ui.transition.ticketId === ticketId ? ui.transition : null;
    if (local && live && Number(local.startedAt ?? 0) >= Number(live.updatedAt ?? 0)) return local;
    if (live) return live;
    return local;
  },
  reboundFor: (ticketId, transition) => {
    const stamp = String(transition?.updatedAt ?? "");
    if (ui.reboundTransitions.get(ticketId) === stamp) return false;
    ui.reboundTransitions.set(ticketId, stamp);
    return true;
  },
  dismissTransition: (ticketId) => {
    if (ui.transition && ui.transition.ticketId === ticketId) ui.transition = null;
    render();
    void sendAction("dismissTransition", { ticketId });
  },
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
  closeTicket,
  beginEdit,
  openParentDialog,
  openRankDialog,
  confirmDeleteTicket,
  confirmDeleteComment,
  retry: () => { void sendAction("retry", {}); },
  dismissError: () => { void sendAction("dismissError", {}); },
};

// Persistent listeners.
root.addEventListener("click", (event) => {
  if (ui.gatePopover && !(event.target instanceof Element && event.target.closest(".column-checks, .column-gates-popover"))) {
    ui.gatePopover = null;
    render();
  }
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
  if (event.key === "Escape" && ui.gatePopover && !ui.menu && !ui.dialog) {
    event.preventDefault();
    const stage = ui.gatePopover;
    ui.gatePopover = null;
    ui.pendingFocusId = `column-checks:${stage}`;
    render();
    return;
  }
  if (event.key === "Escape" && ui.form && !ui.menu && !ui.dialog) {
    event.preventDefault();
    closeForm(true);
    return;
  }
  if (event.key === "Escape" && ui.orchestratorOpen && !ui.menu && !ui.dialog) {
    event.preventDefault();
    ui.orchestratorOpen = false;
    ui.orchestratorSetupOpen = false;
    ui.pendingFocusId = "orchestrator-toggle";
    render();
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
  if ((event.key === "c" || event.key === "C") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (!snapshot || !snapshot.projectId || snapshot.ticketId) return;
    event.preventDefault();
    openComposer();
  }
});

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => {
    const narrow = isNarrow();
    if (narrow !== ui.narrow) {
      ui.narrow = narrow;
      if (snapshot) render();
    }
  }).observe(root);
}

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

// @ts-check
// Board card renderers.
import { AGE_WARN_DAYS, daysInStage } from "../rules.js";
import { criteriaLine, needsYou, openBlockers, pendingMoveControls, subTicketLine, threadStatusLine } from "../model.js";
import { HANDING_OFF, cardPreview, statusWord } from "../view-model.js";
import { button, chip, el, menuControl, statusMark, textButton, tiny } from "./dom.js";

const STAGE_TITLES = { backlog: "Backlog", "in-progress": "In progress", review: "Review", done: "Done" };
const STAGES = ["backlog", "in-progress", "review", "done"];

/** @param {any} ctx @param {any} t @param {string} prefix */
export function renderPendingMove(ctx, t, prefix) {
  const spec = pendingMoveControls(t, prefix);
  if (!spec) return null;
  const box = el("div", "pending-move");
  box.append(tiny(spec.prompt));
  const actions = el("div", "card-actions");
  for (const action of spec.actions) {
    actions.append(textButton({
      id: action.id,
      label: action.label,
      onClick: () => {
        if (action.kind === "accept") ctx.moveFlow(t, t.pendingStage);
        else if (action.kind === "dismiss") ctx.sendAction("dismissMove", { id: t.id });
        else if (action.kind === "wont-do") ctx.moveFlow(t, "done", "wont-do");
      },
    }));
  }
  box.append(actions);
  return box;
}

/** @param {any} ctx @param {any} t @param {string} prefix */
export function renderHandoffState(ctx, t, prefix) {
  const job = t.handoff;
  if (!job) return null;
  if (HANDING_OFF.has(String(job.status))) {
    const progress = job.consolidate && job.total ? ` ${job.done ?? 0} of ${job.total}` : "";
    const row = el("div", "handoff-state");
    row.append(el("span", "primary-dot"), tiny(`${job.consolidate ? "Consolidating" : "Handing off"}${progress}…`));
    return row;
  }
  if (job.status === "awaiting-archive") {
    const box = el("div", "handoff-state stack");
    if (job.error) box.append(tiny(String(job.error), "destructive"));
    const row = el("div", "card-actions");
    row.append(tiny("Some handoff sources are still live. Archive them when the new thread has what it needs.", "grow"));
    row.append(textButton({
      id: `${prefix}:archive-sources`,
      label: "Archive sources",
      onClick: () => ctx.sendAction("archiveSources", { id: t.id }),
    }));
    box.append(row);
    return box;
  }
  if (job.status !== "failed" && !job.error) return null;
  const box = el("div", "handoff-state stack");
  box.append(tiny(job.consolidate ? "Couldn't consolidate" : "Handoff failed", "destructive strong"));
  if (job.error) box.append(tiny(String(job.error), "destructive"));
  const row = el("div", "card-actions");
  row.append(textButton({ id: `${prefix}:retry-handoff`, label: "Retry", onClick: () => ctx.sendAction("retryHandoff", { id: t.id }) }));
  row.append(textButton({
    id: `${prefix}:start-anyway`,
    label: job.consolidate ? "Start anyway" : "Start without handoff",
    onClick: () => ctx.sendAction("startWithoutHandoff", { id: t.id }),
  }));
  box.append(row);
  return box;
}

/** @param {any} ctx @param {any} t */
export function ticketMenuItems(ctx, t) {
  const items = [];
  items.push({ label: "Open", onSelect: () => ctx.openTicket(t.id) });
  if (!t.proposed) {
    for (const stage of STAGES.filter(item => item !== t.stage)) {
      items.push({ label: `Move to ${STAGE_TITLES[stage]}`, onSelect: () => ctx.moveFlow(t, stage) });
    }
    if (t.stage === "done" && t.threads.length) {
      items.push({ label: "Move to Done again", onSelect: () => ctx.finishMove(t.id, "done", t.resolution) });
    }
    if (!(t.stage === "done" && t.resolution === "wont-do")) {
      items.push({ label: "Won't do", onSelect: () => ctx.moveFlow(t, "done", "wont-do") });
    }
    if (t.stage !== "done") {
      items.push({ label: "Start thread…", onSelect: () => ctx.prepare("start", t.id) });
    }
    items.push({ label: "Set parent…", onSelect: () => ctx.openParentDialog(t) });
  }
  if (t.stage === "backlog") {
    items.push({ label: "Top of Backlog", onSelect: () => ctx.sendAction("rank", { id: t.id, place: { top: true } }) });
    items.push({ label: "Bottom of Backlog", onSelect: () => ctx.sendAction("rank", { id: t.id, place: { bottom: true } }) });
    items.push({ label: "Rank above…", onSelect: () => ctx.openRankDialog(t, "before") });
    items.push({ label: "Rank below…", onSelect: () => ctx.openRankDialog(t, "after") });
  }
  items.push({ label: "Delete ticket…", onSelect: () => ctx.confirmDeleteTicket(t) });
  return items;
}

/** @param {any} ctx @param {any} t @param {boolean} isProposed */
function metaRow(ctx, t, isProposed) {
  const row = el("div", "card-meta");
  row.append(tiny(`#${t.number}`));
  if (t.stage === "backlog" && needsYou(t) && !t.proposed) {
    const need = el("span", "needs");
    need.append(el("span", "primary-dot"), tiny("Needs you", "strong"));
    row.append(need);
  }
  if (t.kind) row.append(chip(t.kind));
  if (t.stage === "done" && t.resolution === "wont-do") row.append(chip("won't do"));
  const count = criteriaLine(t.description, t.kind);
  if (count) row.append(tiny(count));
  const age = t.stage === "in-progress" || t.stage === "review" ? daysInStage(t.stageAt) : null;
  if (age !== null) {
    const warn = ctx.snapshot.rules[t.projectId]?.ageWarnDays ?? AGE_WARN_DAYS;
    row.append(tiny(`${age}d`, age > warn ? "warn" : ""));
  }
  if (t.projectId !== ctx.snapshot.projectId) {
    const project = ctx.snapshot.projects.find((p) => p.id === t.projectId);
    if (project) row.append(tiny(project.name));
  }
  return row;
}

/** @param {any} ctx @param {any} t */
function cardDetails(ctx, t) {
  const rows = [];
  const parent = t.parentId ? ctx.snapshot.data.tickets.find((p) => p.id === t.parentId) : null;
  if (parent) {
    const open = textButton({
      id: `parent:${t.id}`,
      label: `↳ #${parent.number} ${parent.title}`,
      ariaLabel: `Sub-ticket of #${parent.number} ${parent.title}`,
      className: "truncate grow",
      onClick: () => ctx.openTicket(parent.id),
    });
    rows.push(open);
  }
  const subs = subTicketLine(ctx.snapshot.data.tickets.filter((c) => c.parentId === t.id));
  if (subs) rows.push(tiny(subs));
  const blockers = openBlockers(t);
  if (blockers.length && t.stage !== "done") {
    const row = el("div", "card-detail-row");
    row.append(tiny("Blocked"));
    for (const blocker of blockers) {
      row.append(textButton({ id: `blocked:${t.id}:${blocker.id}`, label: `#${blocker.number}`, onClick: () => ctx.openTicket(blocker.id) }));
    }
    rows.push(row);
  }
  if (t.issue) {
    rows.push(textButton({
      id: `open-issue:${t.id}`,
      label: `${t.issue.repo}#${t.issue.number}`,
      onClick: () => ctx.openUrl(t.issue.url),
    }));
  }
  return rows;
}

/** @param {any} ctx @param {any} t */
function cardThreads(ctx, t) {
  if (!t.threads.length) {
    return textButton({
      id: `start-card:${t.id}`,
      label: "+ Start a thread",
      onClick: () => ctx.prepare("start", t.id),
    });
  }
  const open = ctx.ui.openThreads.has(t.id);
  const toggle = textButton({
    id: `threads:${t.id}`,
    label: `${open ? "▾" : "▸"} ${t.threads.length} thread${t.threads.length === 1 ? "" : "s"}`,
    onClick: () => {
      if (open) ctx.ui.openThreads.delete(t.id);
      else ctx.ui.openThreads.add(t.id);
      ctx.render();
    },
  });
  if (!open) return toggle;
  const list = el("div", "card-thread-list");
  list.append(toggle);
  for (const thread of t.threads) {
    const row = el("div", "card-thread-row");
    row.dataset.drag = `thread:${thread.id}`;
    row.draggable = true;
    if (ctx.ui.drag && ctx.ui.drag.kind === "thread" && ctx.ui.drag.id === thread.id) row.classList.add("dimmed");
    row.append(statusMark(thread.status, statusWord(thread.status)));
    row.append(textButton({
      id: `card-thread:${thread.id}`,
      label: thread.title,
      title: thread.title,
      className: "truncate grow",
      onClick: () => ctx.sendAction("openThread", { threadId: thread.id }),
    }));
    list.append(row);
  }
  return list;
}

/** @param {any} ctx @param {any} t */
function hoverMenu(ctx, t) {
  return menuControl({
    key: `ticket-menu:${t.id}`,
    id: `card-menu:${t.id}`,
    label: "···",
    title: "Ticket actions",
    ariaLabel: `Ticket actions for #${t.number} ${t.title}`,
    items: ticketMenuItems(ctx, t),
    ui: ctx.ui,
    render: ctx.render,
    className: "icon-button always-visible",
  });
}

/** @param {any} ctx @param {any} t */
export function renderCard(ctx, t) {
  if (t.proposed) return renderProposedCard(ctx, t);
  const over = ctx.ui.over && ctx.ui.over.id === t.id ? ctx.ui.over : null;
  const card = el("div", "ticket-card");
  card.id = `ticket:${t.id}`;
  card.dataset.ticketId = t.id;
  card.dataset.drag = `ticket:${t.id}`;
  card.draggable = true;
  card.tabIndex = 0;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", `#${t.number} ${t.title}`);
  if (ctx.ui.jumpId === t.id) card.classList.add("jump-target");
  if (ctx.ui.drag && ctx.ui.drag.kind === "ticket" && ctx.ui.drag.id === t.id) card.classList.add("dimmed");
  if (over) {
    card.classList.add("drop-active");
    if (over.side === "top") card.classList.add("drop-top");
    if (over.side === "bottom") card.classList.add("drop-bottom");
  }
  const openFromCard = (event) => {
    if (event.target && event.target.closest && event.target.closest("button, a, input, select, textarea")) return;
    ctx.openTicket(t.id);
  };
  card.addEventListener("click", openFromCard);
  card.addEventListener("keydown", (event) => {
    if (event.target !== card) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      ctx.openTicket(t.id);
    }
  });
  const header = el("div", "card-head");
  header.append(el("div", "card-title", t.title));
  header.append(hoverMenu(ctx, t));
  card.append(header);
  card.append(metaRow(ctx, t, false));
  for (const row of cardDetails(ctx, t)) card.append(row);
  const job = renderHandoffState(ctx, t, `card:${t.id}`);
  if (job) card.append(job);
  if (t.pendingStage) {
    const pending = renderPendingMove(ctx, t, `card:${t.id}`);
    if (pending) card.append(pending);
  }
  const statusLine = threadStatusLine(t.threads);
  if (statusLine) card.append(tiny(statusLine.replace("Thread status · ", "")));
  card.append(cardThreads(ctx, t));
  return card;
}

/** @param {any} ctx @param {any} t */
export function renderProposedCard(ctx, t) {
  const over = ctx.ui.over && ctx.ui.over.id === t.id ? ctx.ui.over : null;
  const card = el("div", "ticket-card proposed");
  card.id = `ticket:${t.id}`;
  card.dataset.ticketId = t.id;
  card.dataset.drag = `ticket:${t.id}`;
  card.draggable = true;
  card.tabIndex = 0;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", `Proposed ticket #${t.number} ${t.title}`);
  if (ctx.ui.drag && ctx.ui.drag.kind === "ticket" && ctx.ui.drag.id === t.id) card.classList.add("dimmed");
  if (over) card.classList.add("drop-active");
  card.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
    ctx.openTicket(t.id);
  });
  card.addEventListener("keydown", (event) => {
    if (event.target !== card) return;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); ctx.openTicket(t.id); }
  });
  const shown = new Set(ctx.snapshot.shown);
  const projectName = ctx.snapshot.projects.find((p) => p.id === t.projectId)?.name ?? "";
  card.append(tiny(`Proposed by an agent${shown.has(t.projectId) ? ` in ${projectName}` : ""}`));
  card.append(el("div", "card-title", t.title));
  const preview = cardPreview(t.description);
  if (preview) card.append(tiny(preview, "multiline"));
  const actions = el("div", "card-actions");
  actions.append(button({
    id: `accept:${t.id}`,
    label: "Accept",
    className: "primary small",
    onClick: () => ctx.sendAction("acceptTicket", { id: t.id }),
  }));
  actions.append(textButton({
    id: `dismiss:${t.id}`,
    label: "Dismiss",
    onClick: () => ctx.sendAction("dismissTicket", { id: t.id }),
  }));
  card.append(actions);
  return card;
}

// @ts-check
// Board card renderers.
import { AGE_WARN_DAYS, daysInStage } from "../rules.js";
import { criteriaLine, needsYou, openBlockers, pendingMoveControls, subTicketLine, threadDisplayStatus, threadIsWorking, threadStatusLine } from "../model.js";
import { HANDING_OFF, cardPreview, statusWord } from "../view-model.js";
import { button, el, menuControl, statusMark, svgIcon, textButton, tiny } from "./dom.js";
import { renderGateTransition, renderHandoffTransition } from "./gate-transition.js";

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
  const status = String(job.status);
  if (HANDING_OFF.has(status) || status === "awaiting-archive") {
    const box = el("div", status === "awaiting-archive" ? "handoff-state stack" : "handoff-state");
    const inset = renderHandoffTransition(job, { id: t.id, error: status === "awaiting-archive" ? job.error ?? null : null });
    if (inset) box.append(inset);
    if (status === "awaiting-archive") {
      const row = el("div", "card-actions");
      row.append(tiny("Some handoff sources are still live. Archive them when the new thread has what it needs.", "grow"));
      row.append(textButton({
        id: `${prefix}:archive-sources`,
        label: "Archive sources",
        onClick: () => ctx.sendAction("archiveSources", { id: t.id }),
      }));
      box.append(row);
    }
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

/** @param {any} ctx @param {any} t @param {boolean} [card] */
export function ticketMenuItems(ctx, t, card = false) {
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
  if (card) {
    const parent = t.parentId ? ctx.index()?.byId.get(t.parentId) : null;
    if (parent) items.push({ label: `Open parent #${parent.number}`, onSelect: () => ctx.openTicket(parent.id) });
    for (const blocker of openBlockers(t)) {
      if (t.stage !== "done") items.push({ label: `Open blocker #${blocker.number}`, onSelect: () => ctx.openTicket(blocker.id) });
    }
    if (t.issue) items.push({ label: `Open issue ${t.issue.repo}#${t.issue.number}`, onSelect: () => ctx.openUrl(t.issue.url) });
    if (t.pr?.url) items.push({ label: `Open PR #${t.pr.number}`, onSelect: () => ctx.openUrl(t.pr.url) });
    if (t.threads.length) {
      const open = ctx.ui.openThreads.has(t.id);
      items.push({
        label: open ? "Hide threads" : `Show ${t.threads.length} thread${t.threads.length === 1 ? "" : "s"}`,
        onSelect: () => {
          if (open) ctx.ui.openThreads.delete(t.id);
          else ctx.ui.openThreads.add(t.id);
        },
      });
    }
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

/**
 * Compact card overflow menu: stage-switcher pills, primary actions, then close/destructive actions.
 * @param {any} ctx @param {any} t
 */
function cardMenuItems(ctx, t) {
  const items = [];
  if (!t.proposed) {
    const stages = STAGES.filter((stage) => stage !== t.stage).map((stage) => ({
      stage,
      label: STAGE_TITLES[stage],
      id: `card-stage:${t.id}:${stage}`,
      onSelect: () => ctx.moveFlow(t, stage),
    }));
    if (stages.length) {
      items.push({
        kind: "stages",
        label: "Move to",
        ariaLabel: `Move #${t.number} to another stage`,
        stages,
      });
    }
  }
  const primary = [];
  primary.push({ label: "Open", onSelect: () => ctx.openTicket(t.id) });
  if (!t.proposed) {
    if (t.stage === "done" && t.threads.length) {
      primary.push({ label: "Move to Done again", onSelect: () => ctx.finishMove(t.id, "done", t.resolution) });
    }
    if (t.stage !== "done") {
      primary.push({ label: "Start thread…", onSelect: () => ctx.prepare("start", t.id) });
    }
  }
  const parent = t.parentId ? ctx.index()?.byId.get(t.parentId) : null;
  if (parent) primary.push({ label: `Open parent #${parent.number}`, onSelect: () => ctx.openTicket(parent.id) });
  if (!t.proposed) {
    for (const blocker of openBlockers(t)) {
      if (t.stage !== "done") primary.push({ label: `Open blocker #${blocker.number}`, onSelect: () => ctx.openTicket(blocker.id) });
    }
  }
  if (t.issue) primary.push({ label: `Open issue ${t.issue.repo}#${t.issue.number}`, onSelect: () => ctx.openUrl(t.issue.url) });
  if (t.pr?.url) primary.push({ label: `Open PR #${t.pr.number}`, onSelect: () => ctx.openUrl(t.pr.url) });
  if (t.threads.length) {
    const open = ctx.ui.openThreads.has(t.id);
    primary.push({
      label: open ? "Hide threads" : `Show ${t.threads.length} thread${t.threads.length === 1 ? "" : "s"}`,
      onSelect: () => {
        if (open) ctx.ui.openThreads.delete(t.id);
        else ctx.ui.openThreads.add(t.id);
      },
    });
  }
  if (!t.proposed && t.stage === "backlog") {
    primary.push({ label: "Move to top", onSelect: () => ctx.sendAction("rank", { id: t.id, place: { top: true } }) });
  }
  if (primary.length) {
    if (items.length) items.push({ separator: true });
    items.push(...primary);
  }
  const bottom = [];
  if (!t.proposed && !(t.stage === "done" && t.resolution === "wont-do")) {
    bottom.push({ label: "Won't do", onSelect: () => ctx.moveFlow(t, "done", "wont-do") });
  }
  bottom.push({ label: "Delete ticket…", tone: "danger", onSelect: () => ctx.confirmDeleteTicket(t) });
  if (items.length) items.push({ separator: true });
  items.push(...bottom);
  return items;
}

/** @param {any} ctx @param {any} t @param {boolean} isProposed */
function metaRow(ctx, t, isProposed) {
  const row = el("div", "card-meta");
  row.append(tiny(`#${t.number}`, "card-number"));
  if (needsYou(t) && !t.proposed) {
    const need = el("span", "needs");
    need.append(el("span", "needs-dot"), tiny("Needs you", "strong"));
    row.append(need);
  }
  if (t.kind) {
    const kind = el("span", "card-kind");
    kind.dataset.kind = String(t.kind).toLowerCase();
    const dot = el("span", "card-kind-dot");
    dot.setAttribute("aria-hidden", "true");
    kind.append(dot, el("span", "card-kind-label", String(t.kind)));
    row.append(kind);
  }
  const blockers = openBlockers(t);
  if (blockers.length && t.stage !== "done") {
    const mark = el("span", "card-blocker", blockers.length === 1 ? `Blocked #${blockers[0].number}` : `Blocked ${blockers.length}`);
    mark.title = `Blocked by ${blockers.map((blocker) => `#${blocker.number}`).join(", ")}`;
    row.append(mark);
  }
  if (t.stage === "done" && t.resolution === "wont-do") {
    row.append(el("span", "card-resolution", "won't do"));
  }
  const children = ctx.index()?.children.get(t.id) ?? [];
  const subs = subTicketLine(children);
  if (subs) row.append(tiny(subs, "card-subs"));
  const count = criteriaLine(t.description, t.kind, t.acceptanceCriteria);
  if (count) {
    const match = count.match(/(\d+)\s*\/\s*(\d+)/);
    const doneCount = match ? Number(match[1]) : 0;
    const totalCount = match ? Number(match[2]) : 0;
    const shortText = match ? `${doneCount}/${totalCount}` : count.replace(/^AC\s+/i, "");
    const ac = el("span", "tiny card-ac");
    ac.dataset.complete = String(totalCount > 0 && doneCount >= totalCount);
    ac.title = match ? `Acceptance criteria: ${doneCount} of ${totalCount} done` : count;
    ac.append(svgIcon("check-circle", "card-ac-icon"), el("span", "card-ac-text", shortText));
    row.append(ac);
  }
  const age = t.stage === "in-progress" || t.stage === "review" ? daysInStage(t.stageAt) : null;
  if (age !== null) {
    const warn = ctx.snapshot.rules[t.projectId]?.ageWarnDays ?? AGE_WARN_DAYS;
    if (age >= 1 || age > warn) {
      row.append(tiny(`${age}d`, age > warn ? "card-age warn" : "card-age"));
    }
  }
  if (t.projectId !== ctx.snapshot.projectId) {
    const project = ctx.snapshot.projects.find((p) => p.id === t.projectId);
    if (project) row.append(tiny(project.name, "card-repo truncate"));
  }
  return row;
}

/** @param {any} ctx @param {any} t */
function cardThreads(ctx, t) {
  if (!t.threads.length) return null;
  const statusLine = threadStatusLine(t.threads);
  const runLine = statusLine
    ? statusLine.replace("Thread status · ", "").split(" · ").filter((part) => !/^\d+ needs? you$/.test(part)).join(" · ")
    : "";
  const open = ctx.ui.openThreads.has(t.id);
  if (!runLine && !open) return null;
  const hasWorking = t.threads.some(threadIsWorking);
  const container = el("div", "card-threads");
  container.dataset.open = String(open);
  const toggle = el("button", "kagan-button text-action card-thread-toggle");
  toggle.type = "button";
  toggle.id = `threads:${t.id}`;
  toggle.title = open ? "Hide threads" : "Show threads";
  toggle.setAttribute("aria-expanded", String(open));
  const dot = el("span", "card-thread-dot");
  dot.dataset.active = String(hasWorking);
  dot.setAttribute("aria-hidden", "true");
  const label = el(
    "span",
    "card-thread-label",
    open ? `${t.threads.length} thread${t.threads.length === 1 ? "" : "s"}` : runLine,
  );
  toggle.append(dot, label, svgIcon("chevron-right", "card-thread-chevron"));
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    if (open) ctx.ui.openThreads.delete(t.id);
    else ctx.ui.openThreads.add(t.id);
    ctx.render();
  });
  container.append(toggle);
  if (!open) return container;
  const list = el("div", "card-thread-list");
  for (const thread of t.threads) {
    const row = el("div", "card-thread-row");
    row.dataset.drag = `thread:${thread.id}`;
    row.draggable = true;
    if (ctx.ui.drag && ctx.ui.drag.kind === "thread" && ctx.ui.drag.id === thread.id) row.classList.add("dimmed");
    const displayStatus = threadDisplayStatus(thread);
    row.append(statusMark(displayStatus, statusWord(displayStatus)));
    row.append(textButton({
      id: `card-thread:${thread.id}`,
      label: thread.title,
      title: thread.title,
      className: "truncate grow",
      onClick: () => ctx.sendAction("openThread", { threadId: thread.id }),
    }));
    list.append(row);
  }
  container.append(list);
  return container;
}

/** @param {any} checks */
function prCheckNameLists(checks) {
  if (!checks) return { failedNames: [], pendingNames: [] };
  if (Array.isArray(checks.failedNames) || Array.isArray(checks.pendingNames)) {
    return {
      failedNames: Array.isArray(checks.failedNames) ? checks.failedNames : [],
      pendingNames: Array.isArray(checks.pendingNames) ? checks.pendingNames : [],
    };
  }
  const failedNames = [];
  const pendingNames = [];
  for (const item of checks.items ?? []) {
    if (item.state === "failed") failedNames.push(item.name);
    else if (item.state === "pending") pendingNames.push(item.name);
  }
  return { failedNames, pendingNames };
}

/**
 * Compute concise PR & CI summary text, tone, tooltip, and progress fraction.
 * @param {any} pr
 */
export function prStatusSummary(pr) {
  const checks = pr?.checks ?? {};
  const total = Number(checks.total ?? 0);
  const passed = Number(checks.passed ?? 0);
  const pending = Number(checks.pending ?? 0);
  const failed = Number(checks.failed ?? 0);
  const skipped = Number(checks.skipped ?? 0);
  const completed = passed + failed + skipped;
  const percent = total > 0 ? Math.max(4, Math.min(100, Math.round((completed / total) * 100))) : 0;
  const state = String(pr?.state ?? "OPEN").toUpperCase();
  const isDraft = Boolean(pr?.isDraft);
  let text = "Open";
  /** @type {"pending" | "failed" | "passed" | "muted"} */
  let tone = "muted";
  if (total === 0) {
    if (state === "MERGED") { text = "Merged"; tone = "passed"; }
    else if (isDraft) { text = "Draft"; tone = "muted"; }
    else if (state === "CLOSED") { text = "Closed"; tone = "muted"; }
    else { text = "Open"; tone = "muted"; }
  } else if (pending > 0) {
    if (failed > 0) {
      text = `${completed}/${total} · ${failed} failed`;
      tone = "failed";
    } else {
      text = `${completed}/${total} checks`;
      tone = "pending";
    }
  } else if (failed > 0) {
    text = `${failed} failed`;
    tone = "failed";
  } else {
    text = "Checks passed";
    tone = "passed";
  }
  const { failedNames, pendingNames } = prCheckNameLists(checks);
  const lines = [];
  const stateSuffix = isDraft ? " (Draft)" : state === "MERGED" ? " (Merged)" : state === "CLOSED" ? " (Closed)" : "";
  lines.push(`PR #${pr.number}${pr.title ? ` · ${pr.title}` : ""}${stateSuffix}`);
  if (total > 0) {
    const parts = [];
    if (passed) parts.push(`${passed} passed`);
    if (pending) parts.push(`${pending} pending`);
    if (failed) parts.push(`${failed} failed`);
    if (skipped) parts.push(`${skipped} skipped`);
    if (parts.length) lines.push(parts.join(" · "));
    if (failedNames.length) lines.push(`Failed: ${failedNames.join(", ")}`);
    if (pendingNames.length) lines.push(`Pending: ${pendingNames.join(", ")}`);
  }
  return { text, tone, tooltip: lines.join("\n"), percent, total, passed, pending, failed, skipped, completed };
}

/** @param {any} ctx @param {any} t */
function renderCardPr(ctx, t) {
  const pr = t.pr;
  if (!pr) return null;
  const info = prStatusSummary(pr);
  const strip = el("div", "card-pr");
  strip.dataset.ciTone = info.tone;
  if (pr.isDraft) strip.dataset.draft = "true";
  strip.title = info.tooltip;

  const row = el("div", "card-pr-row");
  const link = el("button", "kagan-button text-action card-pr-link");
  link.type = "button";
  link.id = `card-pr:${t.id}`;
  link.title = `Open PR #${pr.number}${pr.title ? ` — ${pr.title}` : ""}`;
  link.setAttribute("aria-label", `Open PR #${pr.number}`);
  link.append(svgIcon("git-pr", "card-pr-icon"), el("span", "card-pr-number", `PR #${pr.number}`));
  if (pr.isDraft) link.append(el("span", "card-pr-draft", "Draft"));
  link.addEventListener("click", (event) => {
    event.stopPropagation();
    if (pr.url) ctx.openUrl(pr.url);
  });

  const status = el("span", "card-pr-status");
  status.dataset.tone = info.tone;
  status.title = info.tooltip;
  const dot = el("span", "card-pr-dot");
  dot.setAttribute("aria-hidden", "true");
  status.append(dot, el("span", "card-pr-summary", info.text));

  row.append(link, status);
  strip.append(row);

  if (info.pending > 0 && info.total > 0) {
    const bar = el("div", "card-pr-progress");
    bar.dataset.tone = info.tone;
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(info.total));
    bar.setAttribute("aria-valuenow", String(info.completed));
    bar.setAttribute("aria-label", `CI checks: ${info.text}`);
    const fill = el("div", "card-pr-progress-fill");
    fill.style.width = `${info.percent}%`;
    bar.append(fill);
    strip.append(bar);
  }
  return strip;
}

/** @param {any} ctx @param {any} t */
function hoverMenu(ctx, t) {
  return menuControl({
    key: `ticket-menu:${t.id}`,
    id: `card-menu:${t.id}`,
    label: "···",
    title: "Ticket actions",
    ariaLabel: `Ticket actions for #${t.number} ${t.title}`,
    items: () => cardMenuItems(ctx, t),
    ui: ctx.ui,
    render: ctx.render,
    className: "icon-button card-menu-trigger",
    menuClassName: "card-menu",
  });
}

/** @param {any} ctx @param {any} t */
export function cardSignature(ctx, t) {
  const s = ctx.snapshot;
  const index = ctx.index();
  if (t.proposed) {
    const projectName = s.projects.find((p) => p.id === t.projectId)?.name ?? "";
    const over = ctx.ui.over && ctx.ui.over.id === t.id ? ctx.ui.over.side : "";
    return [t.id, t.number, t.title, t.proposed, t.projectId, projectName, s.shown.includes(t.projectId) ? "shown" : "hidden", t.preview !== undefined ? t.preview : t.description, over, ctx.ui.drag?.kind === "ticket" && ctx.ui.drag.id === t.id ? "drag" : ""].join("|");
  }
  const parent = t.parentId ? index.byId.get(t.parentId) : null;
  const children = index.children.get(t.id) ?? [];
  const threads = t.threads.map((thread) => `${thread.id}:${thread.status}:${thread.busy ? "1" : "0"}:${thread.title}:${thread.indicator ?? ""}:${thread.lastReadAt ?? ""}:${thread.latestAttentionAt ?? ""}`).join(",");
  const blockers = openBlockers(t).map((blocker) => `${blocker.id}:${blocker.number}`).join(",");
  const criteria = criteriaLine(t.description, t.kind, t.acceptanceCriteria) ?? "";
  const handoff = t.handoff ? `${t.handoff.status}:${t.handoff.error ?? ""}:${t.handoff.done ?? ""}:${t.handoff.total ?? ""}:${t.handoff.consolidate ?? ""}` : "";
  const age = t.stage === "in-progress" || t.stage === "review" ? daysInStage(t.stageAt) : null;
  const rules = s.rules[t.projectId]?.ageWarnDays ?? AGE_WARN_DAYS;
  const project = t.projectId !== s.projectId ? (s.projects.find((p) => p.id === t.projectId)?.name ?? "") : "";
  const over = ctx.ui.over && ctx.ui.over.id === t.id ? ctx.ui.over.side ?? "" : "";
  const expanded = ctx.ui.openThreads.has(t.id) ? "open" : "";
  const menu = ctx.ui.menu === `ticket-menu:${t.id}` ? "menu" : "";
  const drag = ctx.ui.drag?.kind === "ticket" && ctx.ui.drag.id === t.id ? "drag" : "";
  const jump = ctx.ui.jumpId === t.id ? "jump" : "";
  const parentText = parent ? `${parent.id}:${parent.number}:${parent.title}` : "";
  const childrenText = children.map((child) => `${child.id}:${child.stage}:${child.resolution}`).join(",");
  const issue = t.issue ? `${t.issue.repo}#${t.issue.number}:${t.issue.url}` : "";
  const archived = (t.archivedByDone ?? []).map((thread) => String(thread.id)).join(",");
  const start = t.startProblem ?? "";
  const unknown = t.threadsUnknown ? "unknown" : "";
  const live = ctx.transitionFor ? ctx.transitionFor(t.id) : (ctx.ui.transition && ctx.ui.transition.ticketId === t.id ? ctx.ui.transition : null);
  const transition = live
    ? [live.stage, live.from, live.to, live.actor ?? "", live.error, ...(live.checks ?? []).map((check) => `${check.gate}:${check.status}:${check.detail ?? ""}:${check.durationMs ?? ""}`)].join(":")
    : "";
  const prNames = t.pr ? prCheckNameLists(t.pr.checks) : null;
  const pr = t.pr
    ? [
      t.pr.number, t.pr.url ?? "", t.pr.state ?? "", t.pr.isDraft ? "1" : "0",
      t.pr.checks?.total ?? 0, t.pr.checks?.passed ?? 0, t.pr.checks?.pending ?? 0, t.pr.checks?.failed ?? 0, t.pr.checks?.skipped ?? 0,
      prNames?.failedNames.join(",") ?? "", prNames?.pendingNames.join(",") ?? "",
    ].join(":")
    : "";
  return [t.id, t.number, t.title, t.stage, t.kind, t.resolution, t.pendingStage, t.projectId, project, rules, parentText, childrenText, threads, blockers, criteria, handoff, age, issue, archived, start, unknown, over, expanded, menu, drag, jump, transition, pr].join("|");
}

/** @param {any} ctx @param {any} t */
export function renderCard(ctx, t) {
  if (t.proposed) return renderProposedCard(ctx, t);
  const over = ctx.ui.over && ctx.ui.over.id === t.id ? ctx.ui.over : null;
  const card = el("div", "ticket-card");
  card.id = `ticket:${t.id}`;
  card.dataset.ticketId = t.id;
  card.dataset.stage = t.stage;
  card.dataset.drag = `ticket:${t.id}`;
  card.draggable = true;
  card.tabIndex = 0;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", `#${t.number} ${t.title}`);
  const liveTransition = ctx.transitionFor ? ctx.transitionFor(t.id) : (ctx.ui.transition && ctx.ui.transition.ticketId === t.id ? ctx.ui.transition : null);
  if (liveTransition) {
    card.dataset.transitionState = String(liveTransition.stage ?? "running");
    if (liveTransition.stage === "running") card.classList.add("transition-running");
    else if (liveTransition.stage === "passed") card.classList.add("transition-passed");
    else if (liveTransition.stage === "blocked") {
      card.classList.add("transition-blocked");
      if (!ctx.reboundFor || ctx.reboundFor(t.id, liveTransition)) card.classList.add("card-rebound");
    }
  }
  if (ctx.ui.jumpId === t.id) card.classList.add("jump-target");
  if (ctx.ui.menu === `ticket-menu:${t.id}`) card.classList.add("menu-open");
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
  const job = renderHandoffState(ctx, t, `card:${t.id}`);
  if (job) card.append(job);
  if (t.pendingStage) {
    const pending = renderPendingMove(ctx, t, `card:${t.id}`);
    if (pending) card.append(pending);
  }
  if (liveTransition) {
    const gateNode = renderGateTransition(liveTransition, {
      onDismiss: () => {
        if (ctx.dismissTransition) ctx.dismissTransition(t.id);
        else {
          ctx.ui.transition = null;
          ctx.render();
        }
      },
    });
    if (gateNode) card.append(gateNode);
  }
  const threads = cardThreads(ctx, t);
  if (threads) card.append(threads);
  const prStrip = renderCardPr(ctx, t);
  if (prStrip) card.append(prStrip);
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
  const proposed = el("div", "row");
  proposed.append(el("span", "needs-dot"), tiny(`Proposed by an agent${shown.has(t.projectId) ? ` in ${projectName}` : ""}`));
  card.append(proposed);
  card.append(el("div", "card-title", t.title));
  const preview = t.preview !== undefined ? t.preview : cardPreview(t.description);
  if (preview) card.append(tiny(preview, "multiline"));
  const actions = el("div", "card-actions");
  actions.append(button({
    id: `accept:${t.id}`,
    label: "Accept",
    className: "small",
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

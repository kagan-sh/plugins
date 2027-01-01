// @ts-check
// The ticket page inside the board panel.
import { KINDS, USER_STORY_WARNING, kindWord, looksLikeUserStory, startProblem } from "../rules.js";
import { TITLES, commentWhen, criteriaLine, descriptionPreview, linkChoices, threadDisplayStatus, threadStatusLine } from "../model.js";
import { HANDING_OFF, STATUS_WORD, commentAuthor, stamp, statusWord } from "../view-model.js";
import { ago, threadTree } from "../ui-model.js";
import { button, el, menuControl, statusMark, svgIcon, textButton, tiny, warning } from "./dom.js";
import { prStatusSummary, renderHandoffState, renderPendingMove, ticketMenuItems } from "./cards-view.js";
import { renderForm } from "./forms-view.js";
import { markdownView } from "./markdown.js";

const SECTIONS = ["overview", "activity", "reviews"];

export function renderTicketView(ctx) {
  const t = ctx.snapshot.ticket;
  const ui = ctx.ui;
  const root = el("div", "ticket-view");
  const chrome = el("div", "sheet ticket-chrome stack");
  const header = el("div", "row ticket-header");
  header.append(textButton({
    id: "back-board",
    label: "← All tickets",
    onClick: () => ctx.closeTicket(),
  }));
  header.append(el("span", "spacer"));
  header.append(ctx.attentionButtons(false));
  header.append(menuControl({
    key: `ticket-menu:${t.id}`,
    id: `ticket-menu:${t.id}`,
    label: "···",
    title: "Ticket actions",
    ariaLabel: `Ticket actions for #${t.number} ${t.title}`,
    items: ticketMenuItems(ctx, t),
    ui,
    render: ctx.render,
    className: "icon-button",
  }));
  chrome.append(header);
  const title = el("button", "ticket-title");
  title.type = "button";
  title.id = "edit-title";
  title.setAttribute("aria-label", `Edit title of #${t.number}`);
  title.append(el("span", "ticket-number", `#${t.number}`), el("span", "ticket-title-text", t.title));
  title.addEventListener("click", () => ctx.beginEdit());
  chrome.append(title);
  chrome.append(metaRow(ctx, t));
  const tabs = el("div", "section-tabs");
  for (const name of SECTIONS) {
    const selected = ui.section === name;
    const tab = el("button", `kagan-button tab${selected ? " selected" : ""}`);
    tab.type = "button";
    tab.id = `tab-${name}`;
    tab.textContent = sectionLabel(ctx, t, name);
    tab.setAttribute("aria-pressed", String(selected));
    tab.addEventListener("click", () => {
      if (name === "overview") ui.form = null;
      ui.section = name;
      if (name === "reviews") void ctx.sendAction("loadReviews", { ticketId: t.id });
      ctx.render();
    });
    tabs.append(tab);
  }
  chrome.append(tabs, el("div", "hairline"));
  root.append(chrome);
  const scroll = el("div", "ticket-scroll");
  scroll.dataset.scrollKey = "ticket";
  const body = el("div", "sheet ticket-body");
  const content = ui.section === "activity" ? renderComments(ctx, t) : ui.section === "reviews" ? renderReviews(ctx, t) : renderOverview(ctx, t);
  body.append(content);
  scroll.append(body);
  root.append(scroll);
  return root;
}

/** @param {any} ctx @param {any} t @param {string} name */
function sectionLabel(ctx, t, name) {
  if (name === "activity" && t.comments.length) return `Activity · ${t.comments.length}`;
  if (name === "reviews" && ctx.snapshot.pulls.length) return `Reviews · ${ctx.snapshot.pulls.length}`;
  return name[0].toUpperCase() + name.slice(1);
}

/** @param {any} ctx @param {any} t */
function metaRow(ctx, t) {
  const row = el("div", "ticket-meta");
  const kind = menuControl({
    key: `ticket-kind:${t.id}`,
    id: "ticket-kind",
    label: t.kind ? kindWord(t.kind) : "No kind",
    items: [
      { label: "No kind", onSelect: () => ctx.sendAction("editTicket", { id: t.id, fields: { kind: null } }) },
      ...KINDS.map((value) => ({ label: kindWord(value), onSelect: () => ctx.sendAction("editTicket", { id: t.id, fields: { kind: value } }) })),
    ],
    ui: ctx.ui,
    render: ctx.render,
    className: "small",
  });
  row.append(kind);
  const facts = [TITLES[t.stage]];
  if (t.stage === "done" && t.resolution === "wont-do") facts.push("won't do");
  const ac = criteriaLine(t.description, t.kind, t.acceptanceCriteria);
  if (ac) facts.push(ac);
  if (t.pendingStage) facts.push(`Move to ${TITLES[t.pendingStage]} awaiting approval`);
  row.append(tiny(facts.join(" · "), "grow"));
  if (!t.proposed && t.stage !== "done") {
    row.append(button({
      id: "start-thread",
      label: "Start thread",
      className: "primary small",
      onClick: () => ctx.prepare("start", t.id),
    }));
  }
  return row;
}

/** @param {any} ctx */
function renderOverview(ctx, t) {
  const ui = ctx.ui;
  const body = el("div", "ticket-section stack");
  if (looksLikeUserStory(t.title)) body.append(warning(USER_STORY_WARNING, "title-note"));
  if (t.proposed) {
    const row = el("div", "row");
    row.append(button({
      id: "accept-ticket",
      label: "Accept ticket",
      className: "primary small",
      onClick: () => ctx.sendAction("acceptTicket", { id: t.id }),
    }));
    row.append(button({
      id: "dismiss-ticket",
      label: "Dismiss",
      onClick: () => ctx.sendAction("dismissTicket", { id: t.id, close: true }),
    }));
    body.append(row);
  }
  if (t.pendingStage) {
    const pending = renderPendingMove(ctx, t, "detail");
    if (pending) body.append(pending);
  }
  const job = renderHandoffState(ctx, t, "detail");
  if (job) body.append(job);
  if (ctx.snapshot.briefing) body.append(renderBriefing(ctx, t));
  if (t.proposed) {
    body.append(tiny(descriptionPreview(t.description) ?? "No description"));
    return body;
  }
  const held = t.stage === "backlog" ? startProblem(t) : null;
  if (held) body.append(warning(`Can't leave Backlog yet: ${held}.`, "start-gate"));
  if (ui.form && ui.form.kind === "edit") body.append(renderForm(ctx));
  else body.append(renderDescription(ctx, t));
  if (ui.form && ui.form.kind !== "edit" && ui.form.kind !== "attach") body.append(renderForm(ctx));
  const pull = renderPullRequest(ctx, t);
  if (pull) body.append(pull);
  const relationships = renderRelationships(ctx, t);
  if (relationships) body.append(relationships);
  body.append(renderThreads(ctx, t));
  return body;
}

/** @param {any} ctx @param {any} t */
function renderDescription(ctx, t) {
  const block = el("div", "stack description-block");
  if (!t.description) {
    block.append(textButton({ id: "edit-ticket", label: "+ Add a description", onClick: () => ctx.beginEdit() }));
    if (t.kind === "story") block.append(tiny("Put the story here, including a ## Acceptance criteria checklist."));
    else if (t.kind === "bug") block.append(tiny("Fill in steps to reproduce, expected, and actual."));
    return block;
  }
  block.append(markdownView(t.description, (url) => ctx.openUrl(url)));
  block.append(textButton({ id: "edit-ticket", label: "Edit description", onClick: () => ctx.beginEdit() }));
  return block;
}

/** @param {any} ctx @param {any} t */
function renderBriefing(ctx, t) {
  const b = ctx.snapshot.briefing;
  const card = el("div", "kagan-card briefing-card stack");
  const head = el("div", "row");
  head.append(el("span", "strong", "Since you were here"), tiny(ago(ctx.snapshot.seenAt)), el("span", "spacer"));
  head.append(button({
    id: "dismiss-briefing",
    label: "Got it",
    className: "small",
    onClick: () => ctx.sendAction("dismissBriefing", { ticketId: t.id }),
  }));
  card.append(head);
  if (b.you) {
    card.append(tiny(`You last said · ${ago(b.you.at)}`));
    card.append(el("div", "briefing-text", b.you.text));
  }
  for (const note of b.notes) {
    card.append(tiny(`${note.persona ?? "A thread"} handed off · ${ago(note.at)}`));
    for (const line of note.done) card.append(tiny(`• ${line}`));
    for (const line of note.verified) card.append(tiny(`✓ ${line}`));
    if (note.unverified.length) {
      card.append(tiny("Not verified"));
      for (const line of note.unverified) card.append(tiny(`• ${line}`));
    }
  }
  if (b.blocked) {
    card.append(tiny("Blocked", "destructive"));
    card.append(el("div", "briefing-text", b.blocked));
  }
  if (b.waiting) {
    const box = el("div", "briefing-waiting stack");
    box.append(tiny(`${STATUS_WORD[b.waiting.attention] ?? "Needs you"} · ${b.waiting.title}`));
    box.append(button({
      id: "briefing-open",
      label: "Open thread",
      className: "small",
      onClick: () => ctx.sendAction("openThread", { threadId: b.waiting.id }),
    }));
    card.append(box);
  } else if (b.next) {
    const row = el("div", "row baseline");
    row.append(tiny("Next"), el("div", "briefing-text", b.next));
    card.append(row);
  }
  return card;
}

/**
 * @param {any} ctx @param {any} ticket @param {string} openId @param {string | null} unlinkId
 * @param {string} [unlinkTip] @param {(() => void) | null} [unlink]
 */
function linkedTicket(ctx, ticket, openId, unlinkId, unlinkTip, unlink) {
  const stage = `${TITLES[ticket.stage] ?? ""}${ticket.resolution === "wont-do" ? " · won't do" : ""}`;
  const row = el("div", "row linked-row");
  row.append(textButton({
    id: openId,
    label: `#${ticket.number} ${ticket.title}`,
    title: `#${ticket.number} ${ticket.title}`,
    className: "grow truncate",
    onClick: () => ctx.openTicket(ticket.id),
  }));
  row.append(tiny(stage));
  if (unlinkId && unlink) {
    row.append(textButton({ id: unlinkId, label: "Remove", title: unlinkTip, onClick: unlink }));
  }
  return row;
}

const CHECK_ORDER = { failed: 0, pending: 1, passed: 2, skipped: 3 };

/** @param {any} ctx @param {any} t */
function renderPullRequest(ctx, t) {
  const pr = t.pr;
  if (!pr) return null;
  const info = prStatusSummary(pr);
  const section = el("div", "ticket-surface ticket-pr-surface stack");
  const head = el("div", "row");
  head.append(el("div", "section-heading", "Pull request"), el("span", "spacer"));
  const status = el("span", "card-pr-status");
  status.dataset.tone = info.tone;
  status.title = info.tooltip;
  const dot = el("span", "card-pr-dot");
  dot.setAttribute("aria-hidden", "true");
  status.append(dot, el("span", "card-pr-summary", info.text));
  head.append(status);
  section.append(head);

  const linkRow = el("div", "row ticket-pr-row");
  const link = el("button", "kagan-button text-action ticket-pr-link grow truncate");
  link.type = "button";
  link.id = "ticket-pr-link";
  link.title = `${pr.repo ? `${pr.repo}#${pr.number}` : `PR #${pr.number}`}${pr.title ? ` ${pr.title}` : ""}`;
  link.append(
    svgIcon("git-pr", "card-pr-icon"),
    el("span", "ticket-pr-number", `PR #${pr.number}`),
    ...(pr.title ? [el("span", "ticket-pr-title truncate", pr.title)] : []),
  );
  link.addEventListener("click", (event) => {
    event.stopPropagation();
    if (pr.url) ctx.openUrl(pr.url);
  });
  linkRow.append(link);
  const stateLabel = pr.isDraft ? "Draft" : pr.state === "MERGED" ? "Merged" : pr.state === "CLOSED" ? "Closed" : "Open";
  linkRow.append(tiny(stateLabel));
  section.append(linkRow);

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
    section.append(bar);
  }

  const items = Array.isArray(pr.checks?.items) ? [...pr.checks.items] : [];
  if (items.length) {
    items.sort((a, b) => (CHECK_ORDER[a.state] ?? 4) - (CHECK_ORDER[b.state] ?? 4) || String(a.name).localeCompare(String(b.name)));
    const list = el("div", "ticket-pr-checks");
    for (const item of items) {
      const row = el("div", "ticket-pr-check");
      row.dataset.state = String(item.state);
      const mark = el("span", "ticket-pr-check-dot");
      mark.setAttribute("aria-hidden", "true");
      const name = el("span", "ticket-pr-check-name truncate", String(item.name));
      name.title = String(item.name);
      const state = el("span", "ticket-pr-check-state", String(item.state));
      row.append(mark, name, state);
      list.append(row);
    }
    section.append(list);
  }
  return section;
}

/** @param {any} ctx @param {any} t */
function renderRelationships(ctx, t) {
  const data = ctx.snapshot.data;
  const choices = linkChoices(data.tickets, t, ctx.index()?.byId);
  const parentChoices = choices.parentChoices;
  const childChoices = choices.childChoices;
  const blockerChoices = choices.blockerChoices;
  const subs = t.subTickets ?? [];
  const blockedBy = t.blockedBy ?? [];
  const blocks = t.blocks ?? [];
  if (!t.parent && !subs.length && !blockedBy.length && !blocks.length && !t.issue && !parentChoices.length && !childChoices.length && !blockerChoices.length) return null;
  const section = el("div", "ticket-surface stack");
  section.append(el("div", "section-heading", "Relationships"));
  const pickers = [];
  const heading = (label) => el("div", "section-label", label);

  if (t.parent) {
    section.append(heading("Parent"));
    section.append(linkedTicket(ctx, t.parent, `parent-open:${t.parent.id}`, `unparent:${t.id}`, "Take it out of its parent", () => ctx.sendAction("setParent", { id: t.id, parentId: null })));
  }
  if (parentChoices.length) {
    pickers.push(menuControl({
      key: `parent-ticket:${t.id}`,
      id: "parent-ticket",
      label: "+ Set parent",
      items: () => parentChoices.map((choice) => ({
        label: `#${choice.number} ${choice.title}`,
        onSelect: () => ctx.sendAction("setParent", { id: t.id, parentId: choice.id }),
      })),
      ui: ctx.ui,
      render: ctx.render,
    }));
  }
  if (subs.length) {
    section.append(heading("Sub-tickets"));
    for (const child of subs) {
      section.append(linkedTicket(ctx, child, `sub:${child.id}`, `unsub:${child.id}`, "Take it out of this ticket", () => ctx.sendAction("setParent", { id: child.id, parentId: null })));
    }
  }
  if (childChoices.length) {
    pickers.push(menuControl({
      key: `add-sub:${t.id}`,
      id: "add-sub",
      label: "+ Add sub-ticket",
      items: () => childChoices.map((choice) => ({
        label: `#${choice.number} ${choice.title}`,
        onSelect: () => ctx.sendAction("setParent", { id: choice.id, parentId: t.id }),
      })),
      ui: ctx.ui,
      render: ctx.render,
    }));
  }
  if (blockedBy.length) {
    section.append(heading("Blocked by"));
    for (const blocker of blockedBy) {
      section.append(linkedTicket(ctx, blocker, `open-blocker:${blocker.id}`, `remove-blocker:${blocker.id}`, "Remove blocker", () => ctx.sendAction("unblockTicket", { id: t.id, blockerId: blocker.id })));
    }
  }
  if (blockerChoices.length) {
    pickers.push(menuControl({
      key: `add-blocker:${t.id}`,
      id: "add-blocker",
      label: "+ Add blocker",
      items: () => blockerChoices.map((choice) => ({
        label: `#${choice.number} ${choice.title}`,
        onSelect: () => ctx.sendAction("blockTicket", { id: t.id, blockerId: choice.id }),
      })),
      ui: ctx.ui,
      render: ctx.render,
    }));
  }
  if (blocks.length) {
    section.append(heading("Blocks"));
    for (const blocked of blocks) section.append(linkedTicket(ctx, blocked, `blocks:${blocked.id}`, null));
  }
  if (pickers.length) {
    const row = el("div", "picker-row");
    for (const picker of pickers) row.append(picker);
    section.append(row);
  }
  if (t.issue) {
    section.append(textButton({
      id: "open-issue",
      label: `Copied from ${t.issue.repo}#${t.issue.number}`,
      onClick: () => ctx.openUrl(t.issue.url),
    }));
  }
  return section;
}

/** @param {any} ctx @param {any} t */
function renderThreads(ctx, t) {
  const ui = ctx.ui;
  const section = el("div", "ticket-surface stack");
  const head = el("div", "row");
  head.append(el("div", "section-heading", "Threads"), el("span", "spacer"));
  const quiet = threadStatusLine(t.threads);
  if (quiet) head.append(tiny(quiet.replace("Thread status · ", "")));
  else if (t.threads.length > 0) head.append(tiny(String(t.threads.length)));
  section.append(head);
  const archived = (t.archivedByDone ?? []).filter((thread) => !t.threads.some((live) => live.id === thread.id));
  if (archived.length) section.append(tiny(`${archived.length} archived by Done. Moving out of Done brings them back.`));
  if (!t.threads.length) section.append(tiny(t.stage === "done" ? "Done archived the threads on this ticket." : "Nothing is working on this yet."));
  const projectsById = new Map(ctx.snapshot.projects.map((project) => [project.id, project]));
  const linksById = new Map((t.links ?? []).map((item) => [item.threadId, item]));
  for (const [thread, depth] of threadTree(t.threads)) {
    const project = projectsById.get(thread.projectId);
    const joined = linksById.get(thread.id);
    const row = el("div", "row ticket-thread-row");
    row.style.paddingLeft = `calc(${depth} * 0.75rem)`;
    const displayStatus = threadDisplayStatus(thread);
    row.append(statusMark(displayStatus, statusWord(displayStatus)));
    row.append(textButton({
      id: `ticket-thread:${thread.id}`,
      label: `${thread.title}${thread.projectId !== t.projectId ? ` · ${project?.name ?? thread.projectId}` : ""}${joined?.persona ? ` · ${joined.persona}` : ""}`,
      title: thread.title,
      className: "grow truncate",
      onClick: () => ctx.sendAction("openThread", { threadId: thread.id }),
    }));
    row.append(menuControl({
      key: `thread-menu:${thread.id}`,
      id: `thread-menu:${thread.id}`,
      label: "···",
      title: "Thread actions",
      ariaLabel: `Thread actions for ${thread.title}`,
      className: "icon-button",
      items: [
        { label: thread.pinned ? "Unpin" : "Pin", onSelect: () => ctx.sendAction("setPinned", { threadId: thread.id, pinned: !thread.pinned }) },
        { label: "Remove from ticket", onSelect: () => ctx.sendAction("detachThread", { threadId: thread.id }) },
        { label: "Archive thread", onSelect: () => ctx.sendAction("archiveThread", { threadId: thread.id }) },
      ],
      ui,
      render: ctx.render,
    }));
    section.append(row);
  }
  if (ui.form && ui.form.kind === "attach") section.append(renderForm(ctx));
  if (t.stage !== "done") {
    const loose = ctx.snapshot.data.loose.filter((thread) => thread.projectId === t.projectId);
    const actions = el("div", "thread-actions");
    if (loose.length) {
      actions.append(textButton({
        id: "attach-thread",
        label: loose.length === 1 ? "Attach a thread" : `Attach a thread · ${loose.length}`,
        onClick: () => { ui.form = { kind: "attach" }; ctx.render(); },
      }));
    }
    const idle = !t.proposed && !(t.handoff && HANDING_OFF.has(String(t.handoff.status)));
    if (idle && t.handoffSources.length > 0) {
      actions.append(textButton({ id: "handoff-thread", label: "Hand off…", onClick: () => ctx.prepare("handoff", t.id) }));
      actions.append(textButton({ id: "consolidate-threads", label: "Consolidate…", onClick: () => ctx.prepare("consolidate", t.id) }));
    }
    if (loose.length || t.handoffSources.length) section.append(actions);
  }
  return section;
}

/** @param {any} ctx @param {any} t @param {boolean} editing */
function commentComposer(ctx, t, editing) {
  const ui = ctx.ui;
  const wrapper = el("div", "comment-composer stack");
  const area = el("textarea", "kagan-field");
  area.id = "comment-input";
  area.rows = 3;
  area.setAttribute("aria-label", editing ? "Edit comment" : "Add a comment");
  area.value = ui.commentDraft;
  const reason = el("div", "tiny form-reason");
  reason.id = editing ? "edit-comment-reason" : "comment-reason";
  const row = el("div", "row end");
  if (editing) {
    row.append(textButton({
      id: "cancel-comment",
      label: "Cancel",
      onClick: () => { ui.editCommentId = null; ui.commentDraft = ""; ctx.render(); },
    }));
  }
  const save = button({
    id: "save-comment",
    label: editing ? "Save" : "Comment",
    className: "primary small",
    onClick: async () => {
      const body = ui.commentDraft;
      const result = editing
        ? await ctx.sendAction("editComment", { id: ui.editCommentId, body })
        : await ctx.sendAction("addComment", { ticketId: t.id, body });
      if (result && result.ok) {
        ui.editCommentId = null;
        ui.commentDraft = "";
        ctx.render();
      }
    },
  });
  save.setAttribute("aria-describedby", reason.id);
  const updateSave = () => {
    const why = ctx.snapshot.busy
      ? "Wait for the current action to finish."
      : !area.value.trim()
        ? (editing ? "Write a comment to save." : "Write a comment to post.")
        : "";
    save.disabled = Boolean(why);
    reason.textContent = why;
    reason.hidden = !why;
  };
  area.addEventListener("input", () => {
    ui.commentDraft = area.value;
    updateSave();
  });
  updateSave();
  row.append(save);
  wrapper.append(area, reason, row);
  return wrapper;
}

/** @param {any} ctx @param {any} t */
function renderComments(ctx, t) {
  const ui = ctx.ui;
  const section = el("div", "ticket-section stack comments");
  if (!t.comments.length) section.append(tiny("No comments yet."));
  for (const comment of t.comments) {
    const editing = ui.editCommentId === comment.id;
    const head = el("div", "row comment-head");
    head.append(tiny(commentAuthor(comment), "strong"));
    if (comment.threadId) {
      head.append(textButton({ id: `comment-thread:${comment.id}`, label: "Open thread", onClick: () => ctx.sendAction("openThread", { threadId: comment.threadId }) }));
    }
    const when = commentWhen(comment.createdAt);
    if (when) head.append(tiny(when));
    if (comment.updatedAt !== comment.createdAt) head.append(tiny("· edited"));
    head.append(el("span", "spacer"));
    head.append(textButton({
      id: `comment-edit:${comment.id}`,
      label: "Edit",
      onClick: () => { ui.editCommentId = comment.id; ui.commentDraft = comment.body; ctx.render(); },
    }));
    head.append(textButton({
      id: `comment-delete:${comment.id}`,
      label: "Delete",
      onClick: () => ctx.confirmDeleteComment(comment),
    }));
    const block = el("div", "stack comment-block");
    block.append(head);
    if (editing) block.append(commentComposer(ctx, t, true));
    else block.append(markdownView(comment.body, (url) => ctx.openUrl(url)));
    section.append(block);
  }
  if (!ui.editCommentId) section.append(commentComposer(ctx, t, false));
  return section;
}

/** @param {any} ctx @param {any} t */
function renderReviews(ctx, t) {
  const ui = ctx.ui;
  const section = el("div", "ticket-section stack reviews");
  section.append(el("div", "section-heading", "Changes"));
  if (ctx.snapshot.reviewsLoading && !ctx.snapshot.changes.length) section.append(tiny("Loading changes…"));
  else if (!ctx.snapshot.changes.length) section.append(tiny("No changed repo is readable for this ticket's threads."));
  for (const change of ctx.snapshot.changes) {
    const row = el("div", "row");
    row.append(textButton({
      id: `change:${change.threadId}`,
      label: change.title,
      title: change.title,
      className: "grow truncate",
      onClick: () => ctx.sendAction("openThread", { threadId: change.threadId }),
    }));
    row.append(tiny(`+${change.added} −${change.removed}`));
    if (change.base) row.append(tiny(`vs ${change.base}`));
    section.append(row);
  }
  section.append(el("div", "section-heading spaced", "Repos"));
  if (ui.form && ui.form.kind === "link") {
    section.append(renderForm(ctx));
  } else if (ctx.snapshot.reviewsLoading && !ctx.snapshot.ticketRepos.length) {
    section.append(tiny("Loading repos…"));
  } else {
    const row = el("div", "row");
    row.append(ctx.snapshot.ticketRepos.length ? el("span", "spacer") : tiny("No repo is linked.", "grow"));
    row.append(textButton({
      id: "link-repos",
      label: ctx.snapshot.ticketRepos.length ? "+ Link another" : "+ Link a repo",
      onClick: () => {
        ui.form = { kind: "link", repo: "" };
        ctx.render();
        void ctx.sendAction("maybeAutoLink", {});
      },
    }));
    section.append(row);
  }
  for (const repo of ctx.snapshot.ticketRepos) {
    const row = el("div", "row");
    row.append(tiny(repo, "grow strong"));
    row.append(button({
      id: `unlink:${repo}`,
      label: "Unlink",
      className: "small",
      onClick: () => ctx.sendAction("unlinkRepo", { projectId: t.projectId, repo }),
    }));
    section.append(row);
  }
  section.append(el("div", "section-heading spaced", "Pull requests"));
  if (ctx.snapshot.pullsError) {
    section.append(tiny(`Couldn't read pull requests: ${ctx.snapshot.pullsError}`, "destructive"));
  } else if (ctx.snapshot.reviewsLoading && !ctx.snapshot.pulls.length) {
    section.append(tiny("Checking pull requests…"));
  } else if (!ctx.snapshot.pulls.length) {
    section.append(tiny("No pull request for this ticket's branch."));
  }
  for (const pull of ctx.snapshot.pulls) {
    const row = el("div", "row");
    row.append(textButton({
      id: `pull:${pull.url}`,
      label: `${pull.repo.split("/").at(-1)}#${pull.number} ${pull.title}`,
      title: `${pull.repo}#${pull.number} ${pull.title}`,
      className: "grow truncate",
      onClick: () => ctx.openUrl(pull.url),
    }));
    row.append(tiny(`${pull.isDraft ? "Draft" : pull.state}${pull.mergedAt ? " · merged" : ""}`));
    const checks = `${pull.checks.passed} passed${pull.checks.failed ? ` · ${pull.checks.failed} failed` : ""}${pull.checks.pending ? ` · ${pull.checks.pending} pending` : ""}`;
    row.append(tiny(checks, pull.checks.failed ? "destructive" : ""));
    section.append(row);
  }
  section.append(el("div", "section-heading spaced", "Stage history"));
  for (const entry of t.stageHistory ?? []) {
    const row = el("div", "row baseline");
    row.append(tiny(TITLES[entry.stage] ?? entry.stage, "strong"));
    if (entry.resolution === "wont-do") row.append(tiny("won't do"));
    row.append(tiny(stamp(entry.at)));
    section.append(row);
  }
  return section;
}


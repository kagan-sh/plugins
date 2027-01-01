// @ts-check
// The board's and ticket's in-page forms.
import { USER_STORY_WARNING, looksLikeUserStory } from "../rules.js";
import { button, el, svgIcon, textButton, tiny, warning } from "./dom.js";

/** @param {Element} form @param {any} ctx @param {boolean} modal */
function formShell(form, ctx, modal) {
  form.className = "kagan-card form-card";
  if (modal) {
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-modal", "true");
  }
  form.addEventListener("keydown", (event) => {
    if (!(event instanceof KeyboardEvent) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    ctx.closeForm(true);
  });
  return form;
}

/** @param {Element} shell @param {any} ctx @param {string} text @param {boolean} modal */
function appendFormHeader(shell, ctx, text, modal) {
  const title = el("div", "form-title", text);
  if (!modal) {
    shell.append(title);
    return;
  }
  title.id = "form-dialog-title";
  shell.setAttribute("aria-labelledby", title.id);
  const header = el("div", "form-header");
  const close = el("button", "form-close");
  close.type = "button";
  close.id = "close-form";
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.append(svgIcon("x"));
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    ctx.closeForm(true);
  });
  header.append(title, close);
  shell.append(header);
}

/** @param {string} label @param {string} value @param {(value: string) => void} onInput @param {object} [attrs] */
function input(label, value, onInput, attrs = {}) {
  const node = el("input", "kagan-field");
  node.type = "text";
  node.value = value ?? "";
  node.setAttribute("aria-label", label);
  if (attrs.id) node.id = attrs.id;
  if (attrs.placeholder) node.placeholder = attrs.placeholder;
  if (attrs.maxWidth) node.style.maxWidth = attrs.maxWidth;
  node.addEventListener("input", () => onInput(node.value));
  return node;
}

/** @param {string} label @param {string} value @param {(value: string) => void} onInput @param {object} [attrs] */
function textarea(label, value, onInput, attrs = {}) {
  const node = el("textarea", "kagan-field");
  node.rows = attrs.rows ?? 4;
  node.value = value ?? "";
  node.setAttribute("aria-label", label);
  if (attrs.id) node.id = attrs.id;
  node.addEventListener("input", () => onInput(node.value));
  return node;
}

/** @param {any} ctx */
function closeButton(ctx) {
  return textButton({ id: "cancel-form", label: "Cancel", onClick: () => ctx.closeForm(true) });
}

/** @param {any} ctx @param {{ modal?: boolean }} [options] */
export function renderForm(ctx, options = {}) {
  const ui = ctx.ui;
  const form = ui.form;
  if (!form) return null;
  const modal = Boolean(options.modal);
  const shell = formShell(el("div"), ctx, modal);
  if (form.kind === "edit") editFields(shell, ctx, modal);
  else if (["start", "handoff", "consolidate"].includes(form.kind)) threadFields(shell, ctx, modal);
  else if (form.kind === "attach") attachFields(shell, ctx);
  else if (form.kind === "rules") rulesFields(shell, ctx, modal);
  else if (form.kind === "repos" || form.kind === "import" || form.kind === "link") repoFields(shell, ctx, modal);
  else shell.append(tiny(`Unknown form ${form.kind}`));
  return shell;
}

/** @param {Element} shell @param {any} ctx @param {boolean} modal */
function editFields(shell, ctx, modal) {
  const form = ctx.ui.form;
  const ticket = ctx.snapshot.ticket;
  appendFormHeader(shell, ctx, "Edit ticket", modal);
  shell.append(tiny("Ticket title"));
  const titleWarning = warning(USER_STORY_WARNING, "title-warning");
  titleWarning.hidden = !looksLikeUserStory(form.title);
  const titleInput = input("Ticket title", form.title, (value) => {
    form.title = value;
    titleWarning.hidden = !looksLikeUserStory(value);
    updateSave();
  }, { id: "ticket-title-input" });
  const descriptionInput = textarea("Description", form.description, (value) => { form.description = value; }, { id: "ticket-description-input", rows: 6 });
  const save = button({
    id: "save-ticket",
    label: "Save",
    className: "primary small",
    onClick: async () => {
      const result = await ctx.sendAction("editTicket", { id: ticket.id, fields: { title: form.title, description: form.description } });
      if (result && result.ok) ctx.closeForm();
    },
  });
  titleInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!save.disabled) save.click();
  });
  const reason = el("div", "tiny form-reason");
  reason.id = "save-ticket-reason";
  save.setAttribute("aria-describedby", reason.id);
  const updateSave = () => {
    const trimmed = form.title.trim();
    const why = ctx.snapshot.busy
      ? "Wait for the current action to finish."
      : !trimmed.length
        ? "Enter a ticket title to save."
        : trimmed.length > 200
          ? "Keep the title to 200 characters or fewer."
          : "";
    save.disabled = Boolean(why);
    reason.textContent = why;
    reason.hidden = !why;
  };
  updateSave();
  shell.append(titleInput, titleWarning);
  shell.append(tiny("Description. A story needs a ## Acceptance criteria checklist to leave Backlog."));
  shell.append(descriptionInput);
  const actions = el("div", "form-actions");
  actions.append(reason, closeButton(ctx), save);
  shell.append(actions);
}

/** @param {Element} shell @param {any} ctx @param {boolean} modal */
function threadFields(shell, ctx, modal) {
  const ui = ctx.ui;
  const form = ui.form;
  const ticket = ctx.snapshot.ticket;
  const take = form.kind === "handoff" || form.kind === "consolidate";
  appendFormHeader(shell, ctx, form.kind === "start" ? "Start thread" : form.kind === "consolidate" ? "Consolidate threads" : "Hand off", modal);
  shell.append(tiny(take
    ? "The board asks each selected thread for a handoff, saves it as a comment, then starts one new thread from them."
    : "Pick a persona and an optional prompt. The thread reads the ticket and its comments."));
  shell.append(textarea("Prompt for the new thread", form.prompt ?? "", (value) => { form.prompt = value; }, { id: "thread-prompt" }));
  const row = el("div", "row");
  const label = el("label", "tiny", "Persona");
  label.htmlFor = "persona";
  const select = el("select", "kagan-select");
  select.id = "persona";
  select.setAttribute("aria-label", "Persona");
  const none = el("option", "", "No persona");
  none.value = "none";
  select.append(none);
  for (const name of ui.personas) {
    const option = el("option", "", name);
    option.value = name;
    select.append(option);
  }
  select.value = ui.persona || "none";
  select.addEventListener("change", () => { ui.persona = select.value === "none" ? "" : select.value; });
  row.append(label, select);
  shell.append(row);
  if (take) {
    const sources = ticket?.handoffSources ?? [];
    for (const thread of sources) {
      shell.append(button({
        id: `source:${thread.id}`,
        label: `${ui.sourceIds.has(thread.id) ? "✓ " : ""}${thread.title}`,
        className: "source-button",
        onClick: () => {
          if (form.kind === "handoff") ui.sourceIds = new Set([thread.id]);
          else if (ui.sourceIds.has(thread.id)) ui.sourceIds.delete(thread.id);
          else ui.sourceIds.add(thread.id);
          ctx.render();
        },
      }));
    }
  }
  const actions = el("div", "form-actions");
  actions.append(closeButton(ctx));
  if (ui.pendingMove) {
    actions.append(textButton({
      id: "just-move",
      label: "Move without starting a thread",
      onClick: () => {
        const pending = ui.pendingMove;
        ui.pendingMove = null;
        ui.form = null;
        ctx.finishMove(pending.id, pending.stage, "done");
      },
    }));
  }
  const canSubmit = form.kind === "start" || ui.sourceIds.size > 0;
  const why = ctx.snapshot.busy
    ? "Wait for the current action to finish."
    : canSubmit
      ? ""
      : `Select at least one thread to ${form.kind === "consolidate" ? "consolidate" : "hand off"}.`;
  const submit = button({
    id: "submit-thread",
    label: form.kind === "start" ? "Start thread" : form.kind === "consolidate" ? "Consolidate" : "Hand off",
    className: "primary small",
    disabled: Boolean(why),
    onClick: () => submitThread(ctx, take),
  });
  const reason = el("div", "tiny form-reason");
  reason.id = "submit-thread-reason";
  reason.textContent = why;
  reason.hidden = !why;
  submit.setAttribute("aria-describedby", reason.id);
  actions.append(reason, submit);
  shell.append(actions);
}

/** @param {any} ctx @param {boolean} take */
async function submitThread(ctx, take) {
  const ui = ctx.ui;
  const form = ui.form;
  const ticket = ctx.snapshot.ticket;
  if (!form || !ticket) return;
  const options = { persona: ui.persona || null, prompt: form.prompt ?? "" };
  let payload;
  if (!take) {
    payload = { ticketId: ticket.id, ...options };
  } else {
    payload = {
      ticketId: ticket.id,
      ...options,
      sourceThreadIds: [...ui.sourceIds],
      consolidate: form.kind === "consolidate",
      pendingMove: ui.pendingMove ?? null,
    };
  }
  const result = await ctx.sendAction(!take ? "startThread" : "startHandoff", payload);
  // A failed start keeps its prompt, and a form opened meanwhile is not this one's to close.
  if (result?.ok && ui.form === form) ctx.closeForm();
}

/** @param {Element} shell @param {any} ctx */
function attachFields(shell, ctx) {
  const ticket = ctx.snapshot.ticket;
  const loose = ctx.snapshot.data.loose.filter((thread) => thread.projectId === ticket.projectId);
  for (const thread of loose) {
    shell.append(button({
      id: `attach:${thread.id}`,
      label: thread.title,
      className: "source-button",
      onClick: async () => {
        const result = await ctx.sendAction("attach", { ticketId: ticket.id, threadId: thread.id });
        if (result && result.ok) ctx.closeForm();
      },
    }));
  }
  if (!loose.length) shell.append(tiny("No threads without a ticket in this project"));
  const actions = el("div", "form-actions");
  actions.append(closeButton(ctx));
  shell.append(actions);
}

/** @param {Element} shell @param {any} ctx @param {boolean} modal */
function rulesFields(shell, ctx, modal) {
  const form = ctx.ui.form;
  appendFormHeader(shell, ctx, "Board rules", modal);
  shell.append(tiny("For this project's tickets only."));
  const row1 = el("div", "form-row");
  row1.append(tiny("Days in a column before a warning"));
  row1.append(input("Warning days", form.warnDays, (value) => { form.warnDays = value; }, { id: "rule-warn-days", maxWidth: "5rem" }));
  shell.append(row1);
  const row2 = el("div", "form-row");
  row2.append(tiny("Most tickets in In progress"));
  row2.append(input("Work in progress limit", form.wipLimit, (value) => { form.wipLimit = value; }, { id: "rule-wip-limit", maxWidth: "5rem", placeholder: "Off" }));
  shell.append(row2);
  const actions = el("div", "form-actions");
  actions.append(closeButton(ctx));
  actions.append(button({
    id: "save-rules",
    label: "Save",
    className: "primary small",
    onClick: async () => {
      const days = Number(form.warnDays);
      const raw = String(form.wipLimit ?? "").trim();
      const limit = raw === "" || raw.toLowerCase() === "off" ? null : Number(raw);
      const result = await ctx.sendAction("setBoardRules", { projectId: ctx.snapshot.projectId, ageWarnDays: days, wipLimit: limit });
      if (result && result.ok) ctx.closeForm();
    },
  }));
  shell.append(actions);
}

/** @param {any} ctx */
export function requestIssues(ctx) {
  const ui = ctx.ui;
  const token = ++ui.issuesToken;
  ui.issuesLoading = true;
  ui.issuesError = "";
  ctx.render();
  void ctx.sendAction("searchIssues", {
    token,
    query: ui.issueQuery,
    filters: { ...ui.issueFilters },
  });
}

/** @param {Element} shell @param {any} ctx */
function issueControls(shell, ctx) {
  const ui = ctx.ui;
  shell.append(input("Search open issues", ui.issueQuery, (value) => { ui.issueQuery = value; }, { id: "issue-query", placeholder: "Search open issues" }));
  for (const field of ["label", "assignee", "author"]) {
    const select = el("select", "kagan-select");
    select.id = `issue-${field}`;
    select.setAttribute("aria-label", `Filter by ${field}`);
    const all = el("option", "", `All ${field}s`);
    all.value = "";
    select.append(all);
    const values = new Set(ui.issues.flatMap((issue) => field === "label"
      ? (issue.labels ?? []).map((label) => label.name)
      : field === "assignee" ? (issue.assignees ?? []).map((user) => user.login) : [issue.author?.login]).filter(Boolean));
    for (const value of [...values].sort()) {
      const option = el("option", "", String(value));
      option.value = String(value);
      select.append(option);
    }
    select.value = ui.issueFilters[field] || "";
    select.addEventListener("change", () => {
      ui.issueFilters[field] = select.value;
    });
    shell.append(select);
  }
  shell.append(button({
    id: "search-issues",
    label: ui.issuesLoading ? "Searching…" : "Search issues",
    onClick: () => requestIssues(ctx),
  }));
  if (ui.issuesLoading) {
    const status = el("span", "kagan-status", "Searching issues");
    status.dataset.status = "starting";
    shell.append(status);
  }
  if (ui.issuesError) shell.append(tiny(`Couldn't list issues: ${ui.issuesError}`, "destructive"));
  for (const issue of ui.issues) {
    shell.append(textButton({
      id: `import:${issue.repo}:${issue.number}`,
      label: `${issue.repo}#${issue.number} · ${issue.title}`,
      className: "truncate",
      onClick: () => {
        void ctx.sendAction("importIssue", { repo: issue.repo, number: issue.number, closeForm: true });
      },
    }));
  }
}

/** @param {Element} shell @param {any} ctx @param {boolean} modal */
function repoFields(shell, ctx, modal) {
  const ui = ctx.ui;
  const form = ui.form;
  if (form.kind === "link") {
    appendFormHeader(shell, ctx, "Link a repo", modal);
    shell.append(tiny("Links a GitHub repo to this project. Import issues from the board."));
    const row = el("div", "row form-inline-row");
    row.append(input("Repo to link", form.repo ?? "", (value) => { form.repo = value; }, { id: "repo-input", placeholder: "owner/repo" }));
    row.append(button({
      id: "link-repo",
      label: "Link",
      onClick: () => submitLinkRepo(ctx, true),
    }));
    shell.append(row);
    const actions = el("div", "form-actions");
    actions.append(closeButton(ctx));
    shell.append(actions);
    return;
  }
  if (form.kind === "import") {
    appendFormHeader(shell, ctx, "Import issue", modal);
    shell.append(tiny("Copies the issue onto the bottom of Backlog. Nothing is written to GitHub."));
    issueControls(shell, ctx);
    const actions = el("div", "form-actions");
    actions.append(closeButton(ctx));
    shell.append(actions);
    return;
  }
  appendFormHeader(shell, ctx, "Linked repos", modal);
  shell.append(tiny("Issues from these GitHub repos can be imported as tickets."));
  for (const repo of ctx.snapshot.repos) {
    const row = el("div", "row");
    row.append(tiny(repo, "grow strong"));
    row.append(button({
      id: `unlink:${repo}`,
      label: "Unlink",
      className: "small",
      onClick: () => ctx.sendAction("unlinkRepo", { projectId: ctx.snapshot.projectId, repo }),
    }));
    shell.append(row);
  }
  const linkRow = el("div", "row form-inline-row");
  linkRow.append(input("Repo to link", form.repo ?? "", (value) => { form.repo = value; }, { id: "repo-input", placeholder: "owner/repo" }));
  linkRow.append(button({
    id: "link-repo",
    label: "Link",
    onClick: () => submitLinkRepo(ctx, false),
  }));
  shell.append(linkRow);
  issueControls(shell, ctx);
  const actions = el("div", "form-actions");
  actions.append(closeButton(ctx));
  shell.append(actions);
}

/** @param {any} ctx @param {boolean} closeForm */
function submitLinkRepo(ctx, closeForm) {
  const form = ctx.ui.form;
  if (!form) return;
  void ctx.sendAction("linkRepo", { repo: form.repo ?? "", projectId: ctx.snapshot.projectId, closeForm });
}


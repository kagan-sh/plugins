// @ts-check
// The Timeline tab beside a thread: the plan as a line of dots, each traceable to its decisions and sources.
// The plugin reads the file and answers page requests; this page only draws what it sends.
/** @typedef {import("../view.js").ViewModel} ViewModel */
/** @typedef {import("../view.js").NoticeModel} NoticeModel */
/** @typedef {import("../view.js").TimelineModel} TimelineModel */
/** @typedef {import("../view.js").StepModel} StepModel */
/** @typedef {import("../view.js").DecisionModel} DecisionModel */
/** @typedef {import("../view.js").TraceModel} TraceModel */
/** @typedef {import("../view.js").LinkModel} LinkModel */
/** @typedef {import("../view.js").Look} Look */

const header = /** @type {HTMLElement} */ (document.getElementById("header"));
const stage = /** @type {HTMLElement} */ (document.getElementById("stage"));

let serialized = "";
/** The timeline path shown by the last render, so scroll resets only when it changes. */
let shownPath = "";
/** @type {Promise<void>} */
let queue = Promise.resolve();

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {string} className
 * @param {string} text
 * @param {string} key
 * @param {string} label
 */
function button(className, text, key, label) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = className;
  node.textContent = text;
  node.dataset.focusKey = key;
  node.title = label;
  node.setAttribute("aria-label", label);
  return node;
}

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error @returns {NoticeModel} */
function errorModel(error) {
  return { kind: "error", path: shownPath, title: "Can't show the timeline", body: errorText(error) };
}

/**
 * @param {() => Promise<void>} task
 */
function serialize(task) {
  queue = queue.then(task, task);
  return queue;
}

/** @param {ViewModel} model */
function render(model) {
  const next = JSON.stringify(model);
  if (next === serialized) return;
  serialized = next;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.focusKey : undefined;
  const top = window.scrollY;
  const samePath = model.path === shownPath;
  shownPath = model.path;
  header.replaceChildren();
  stage.replaceChildren();
  if (model.kind !== "timeline") {
    header.hidden = true;
    stage.append(notice(model));
  } else {
    header.hidden = false;
    renderHeader(model);
    renderBody(model);
  }
  if (focused) {
    const restored = document.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`);
    if (restored instanceof HTMLElement) restored.focus({ preventScroll: true });
  }
  window.scrollTo(0, samePath ? top : 0);
}

/** @param {NoticeModel} model */
function notice(model) {
  const box = el("div", "notice");
  box.append(el("div", "notice-title", model.title), el("div", "notice-body", model.body));
  return box;
}

/** @param {TimelineModel} model */
function renderHeader(model) {
  const bar = el("div", "bar");
  for (const look of model.segments) bar.append(el("span", `seg ${look}`));
  header.append(
    el("div", "title", model.title),
    bar,
    el("div", "destination", `→ ${model.destination}`),
  );
}

/** @param {Look} look @param {boolean} last @param {HTMLElement} body */
function lineRow(look, last, body) {
  const row = el("div", "line-row");
  const rail = el("div", "rail");
  const dotBox = el("div", "dot-box");
  dotBox.append(el("span", `dot ${look}`));
  rail.append(dotBox);
  if (!last) rail.append(el("div", "rail-line"));
  const wrap = el("div", "line-body");
  wrap.append(body);
  row.append(rail, wrap);
  return row;
}

/**
 * @param {string} id
 * @param {string} key
 * @param {boolean} open
 * @param {string} label
 */
function chevron(id, key, open, label) {
  const node = button("kagan-button chevron", open ? "⌄" : "›", id, label);
  node.setAttribute("aria-expanded", String(open));
  node.addEventListener("click", () => {
    void toggle(key);
  });
  return node;
}

/** @param {TimelineModel} model */
function renderBody(model) {
  const content = el("div", "content");
  if (model.finished.steps.length > 0) {
    const head = el("div", "fold-row");
    head.append(
      el("div", "fold-summary", model.finished.summary),
      chevron("fold:finished", "finished", model.finished.open, "Show finished steps"),
    );
    content.append(lineRow("done", model.finished.last, head));
    if (model.finished.open) for (const step of model.finished.steps) content.append(stepNode(step));
  }
  for (const step of model.ahead) content.append(stepNode(step));
  if (model.decisions.count > 0) {
    const fold = el("div", "decisions");
    const head = el("div", "decisions-head");
    head.append(
      el("div", "decisions-count", `${model.decisions.count} decisions`),
      chevron("fold:decisions", "decisions", model.decisions.open, "Show every decision"),
    );
    fold.append(head);
    if (model.decisions.open) for (const item of model.decisions.items) fold.append(decisionNode(item));
    content.append(fold);
  }
  stage.append(content);
}

/** @param {StepModel} step */
function stepNode(step) {
  const body = el("div", "step-body");
  const top = el("div", "step-top");
  const name = `step-name${step.now ? " now" : ""}${step.quiet ? " quiet" : ""}${step.dropped ? " dropped" : ""}`;
  top.append(el("div", name, step.name));
  if (step.when) top.append(el("div", "step-when", step.when));
  top.append(chevron(`step:${step.id}`, step.id, step.open, `Why ${step.name}: decisions, sources, note`));
  body.append(top);
  if (step.waits) body.append(el("div", "waits", `waits on ${step.waits}`));
  if (step.open && step.trace) body.append(traceNode(step.trace));
  return lineRow(step.look, step.last, body);
}

/** @param {TraceModel} trace */
function traceNode(trace) {
  const box = el("div", "trace");
  if (trace.people) box.append(el("div", "trace-people", trace.people));
  for (const decision of trace.decisions) box.append(decisionNode(decision));
  for (const link of trace.links) box.append(linkNode(link));
  if (trace.note) box.append(el("div", "trace-note", trace.note));
  if (trace.empty) box.append(el("div", "trace-empty", "Nothing recorded yet."));
  return box;
}

/** @param {DecisionModel} decision */
function decisionNode(decision) {
  const row = el("div", "decision");
  row.append(el("div", "decision-id", decision.id));
  const body = el("div", "decision-body");
  body.append(el("div", `decision-title${decision.replaced ? " replaced" : ""}`, decision.title));
  if (decision.why) body.append(el("div", "decision-why", decision.why));
  if (decision.facts) body.append(el("div", "decision-facts", decision.facts));
  row.append(body);
  return row;
}

/** @param {LinkModel} link */
function linkNode(link) {
  if (link.kind === "url") {
    const node = button("kagan-button source-link", link.label, `link:${link.key}`, link.url);
    node.setAttribute("aria-label", `${link.label} (${link.url})`);
    node.addEventListener("click", () => {
      window.kagan.request({ type: "openUrl", url: link.url }).catch(() => {});
    });
    return node;
  }
  const box = el("div", "source-file");
  box.append(el("div", "source-label", link.label));
  const path = el("div", "source-path", link.path);
  path.title = link.path;
  box.append(path);
  return box;
}

/** @param {string} key */
async function toggle(key) {
  await serialize(async () => {
    try {
      const model = /** @type {ViewModel} */ (await window.kagan.request({ type: "toggle", id: key }));
      render(model);
    } catch (error) {
      render(errorModel(error));
    }
  });
}

async function refresh() {
  await serialize(async () => {
    try {
      const model = /** @type {ViewModel} */ (await window.kagan.request({ type: "state" }));
      render(model);
    } catch (error) {
      render(errorModel(error));
    }
  });
}

window.addEventListener("kagan", (event) => {
  const detail = /** @type {CustomEvent} */ (event).detail;
  if (detail && typeof detail === "object" && "kind" in detail) render(/** @type {ViewModel} */ (detail));
});

void refresh();

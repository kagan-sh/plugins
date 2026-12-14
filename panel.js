// @ts-check
// The Timeline tab beside a thread: the plan as a line of dots, each traceable to its decisions and sources.
// Shape carries status, so the words stay few: finished steps fold away, and only a wait is spelled out.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { KgButton, Scroll, ScrollbarHandle } from "gpui-component";
import { context, onContextChanged, openUrl } from "kagan/host";
import { basename } from "path";
import { overview, replacedBy } from "./timeline.js";
import { changedAt, linkOf, load } from "./store.js";

/** How often an open panel looks for edits to its file. Agents edit in place, so a short wait is enough. */
const POLL_MS = 2000;
const FINISHED = new Set(["done", "dropped"]);

/**
 * @typedef {import("./timeline.js").Timeline} Timeline
 * @typedef {import("./timeline.js").Step} Step
 * @typedef {import("./timeline.js").Decision} Decision
 * @typedef {import("./timeline.js").Link} Link
 * @typedef {import("gpui-kit").Context} Cx
 * @typedef {import("gpui-kit").Element} El
 * @typedef {"done" | "now" | "ready" | "next" | "blocked" | "dropped"} Look
 * @typedef {{ path: string, mtimeMs: number, timeline: Timeline | null, problems: string[] }} Shown
 * @typedef {{ timeline: Timeline, ready: Set<string>, decisions: Map<string, Decision>, replaced: Map<string, string> }} Facts
 */

export class TimelinePanel extends View {
  /** @type {Shown | null} */
  shown = null;
  error = "";
  /** @type {Set<string>} Open things by id: a step's trace, or the `finished` and `decisions` folds. */
  open = new Set();
  scroll = ScrollbarHandle();

  init(/** @type {unknown} */ _props, /** @type {import("gpui-kit").AsyncContext} */ cx) {
    cx.spawn(async cx => {
      for (;;) {
        if (await this.refresh()) cx.notify();
        await cx.sleep(POLL_MS);
      }
    });
    cx.spawn(async cx => {
      for (;;) {
        await onContextChanged();
        if (await this.refresh()) cx.notify();
      }
    });
  }

  /** Reads the thread's file again when the thread, the link or the file changed. Says whether anything did. */
  async refresh() {
    const before = `${this.error}|${this.shown?.path}|${this.shown?.mtimeMs}`;
    try {
      const threadId = threadOnScreen();
      const path = threadId ? await linkOf(threadId) : null;
      if (!path) {
        this.shown = null;
      } else if (path !== this.shown?.path || (await changedAt(path)) !== this.shown.mtimeMs) {
        const { mtimeMs, parsed } = await load(path);
        if (path !== this.shown?.path) this.open.clear();
        this.shown = parsed.ok
          ? { path, mtimeMs, timeline: parsed.timeline, problems: [] }
          : { path, mtimeMs, timeline: null, problems: parsed.errors };
      }
      this.error = "";
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
    return before !== `${this.error}|${this.shown?.path}|${this.shown?.mtimeMs}`;
  }

  render(/** @type {Cx} */ cx) {
    const colors = cx.theme().colors;
    const page = v_flex().size_full().min_h_0().bg(colors.background).text_color(colors.foreground);
    if (this.error) return page.child(notice(cx, "Can't show the timeline", this.error));
    if (!this.shown) return page.child(notice(cx, "No timeline for this thread", "An agent writes timeline.json next to the plan, then runs kg timeline use <path> in this thread."));
    if (!this.shown.timeline) {
      return page.child(notice(cx, `${basename(this.shown.path)} has problems`, `${this.shown.problems.join("\n")}\n\nkg timeline check lists them too.`));
    }
    const timeline = this.shown.timeline;
    /** @type {Facts} */
    const facts = {
      timeline,
      ready: new Set(overview(timeline).ready.map(step => step.id)),
      decisions: new Map(timeline.decisions.map(d => [d.id, d])),
      replaced: replacedBy(timeline),
    };
    const finished = timeline.steps.filter(step => FINISHED.has(step.status));
    const ahead = timeline.steps.filter(step => !FINISHED.has(step.status));
    return page
      .child(header(cx, facts))
      .child(new Scroll(this.scroll).flex_1().min_h_0().child(
        v_flex().px_4().pt_4().pb_8()
          .when(finished.length > 0, el => el.child(this.finishedFold(cx, facts, finished, ahead.length === 0)))
          .children(ahead.map((step, ix) => this.stepRow(cx, facts, step, ix === ahead.length - 1)))
          .when(timeline.decisions.length > 0, el => el.child(this.decisionFold(cx, facts))),
      ));
  }

  toggle(/** @type {string} */ id, /** @type {Cx} */ cx) {
    if (!this.open.delete(id)) this.open.add(id);
    cx.notify();
  }

  /** A chevron that opens or closes one thing. Buttons hold one line, so text sits beside them, never inside. */
  chevron(/** @type {string} */ id, /** @type {string} */ tooltip) {
    const key = id.slice(id.indexOf(":") + 1);
    // kagan calls a click handler with (event, cx); the declared type names only cx. Kanban reads it the same way.
    const onClick = /** @type {(cx: Cx) => void} */ (/** @type {unknown} */ ((/** @type {unknown} */ _event, /** @type {Cx} */ cx) => this.toggle(key, cx)));
    return new KgButton(id).label(this.open.has(key) ? "⌄" : "›").ghost().compact().size("xsmall").flex_none()
      .tooltip(tooltip)
      .on_click(onClick);
  }

  /** Done and dropped steps, folded to one row so the eye lands on what is left. */
  finishedFold(/** @type {Cx} */ cx, /** @type {Facts} */ facts, /** @type {Step[]} */ steps, /** @type {boolean} */ last) {
    const colors = cx.theme().colors;
    const done = steps.filter(step => step.status === "done").length;
    const dropped = steps.length - done;
    const summary = [`${done} done`, dropped ? `${dropped} dropped` : ""].filter(Boolean).join(" · ");
    const row = line(cx, "done", last && !this.open.has("finished"),
      h_flex().w_full().gap_2().items_center()
        .child(div().flex_1().text_size(12).text_color(colors.muted_foreground).child(summary))
        .child(this.chevron("fold:finished", "Show finished steps")));
    return v_flex().child(row).when(this.open.has("finished"), el =>
      el.children(steps.map((step, ix) => this.stepRow(cx, facts, step, last && ix === steps.length - 1))));
  }

  /**
   * One step: a dot on the line and its name. A blocked step also says what it waits on.
   * The chevron opens the decisions, sources and note behind it.
   */
  stepRow(/** @type {Cx} */ cx, /** @type {Facts} */ facts, /** @type {Step} */ step, /** @type {boolean} */ last) {
    const colors = cx.theme().colors;
    const look = lookOf(step, facts.ready);
    const quiet = look === "done" || look === "dropped";
    const name = div().flex_1().min_w_0().whitespace_normal().text_size(13)
      .font_weight(look === "now" ? 600 : 400)
      .text_color(quiet ? colors.muted_foreground : colors.foreground)
      .when(look === "dropped", el => el.line_through())
      .child(step.name);
    const waits = look === "blocked" ? step.waitsOn : undefined;
    const body = v_flex().w_full().gap_0p5()
      .child(h_flex().w_full().gap_2().items_start()
        .child(name)
        .when(Boolean(step.when) && !quiet, el => el.child(div().flex_none().pt_0p5().text_size(11).text_color(colors.muted_foreground).child(step.when ?? "")))
        .child(this.chevron(`step:${step.id}`, "Why this step: decisions, sources, note")))
      .when(Boolean(waits), el => el.child(div().text_size(11).whitespace_normal().text_color(colors.destructive).child(`waits on ${waits}`)))
      .when(this.open.has(step.id), el => el.child(trace(cx, facts, step)));
    return line(cx, look, last, body);
  }

  /** Every decision, newest first, as wayfinder's "decisions so far". Folded: the trace is where they are read. */
  decisionFold(/** @type {Cx} */ cx, /** @type {Facts} */ facts) {
    const colors = cx.theme().colors;
    const list = [...facts.timeline.decisions].reverse();
    return v_flex().gap_2().mt_4().pt_3().border_t_1().border_color(colors.border)
      .child(h_flex().w_full().items_center()
        .child(div().flex_1().text_size(12).text_color(colors.muted_foreground).child(`${list.length} decisions`))
        .child(this.chevron("fold:decisions", "Show every decision")))
      .when(this.open.has("decisions"), el => el.children(list.map(d => decision(cx, d, facts.replaced.get(d.id)))));
  }
}

function threadOnScreen() {
  const now = context();
  const props = /** @type {{ threadId?: unknown } | undefined} */ (now.props);
  return typeof props?.threadId === "string" ? props.threadId : now.threadId ?? null;
}

function notice(/** @type {Cx} */ cx, /** @type {string} */ title, /** @type {string} */ body) {
  return v_flex().gap_2().p_4()
    .child(div().text_size(13).font_weight(600).child(title))
    .child(div().text_size(12).whitespace_normal().text_color(cx.theme().colors.muted_foreground).child(body));
}

/** A `next` step whose `after` steps are finished reads as ready: wayfinder's frontier. */
function lookOf(/** @type {Step} */ step, /** @type {Set<string>} */ ready) {
  return /** @type {Look} */ (step.status === "next" && ready.has(step.id) ? "ready" : step.status);
}

/** Title, a bar with one segment per step, and the destination: where the plan stands, in one look. */
function header(/** @type {Cx} */ cx, /** @type {Facts} */ facts) {
  const colors = cx.theme().colors;
  const steps = facts.timeline.steps.filter(step => step.status !== "dropped");
  /** @type {Record<Look, (el: El) => El>} */
  const fill = {
    done: el => el.bg(colors.muted_foreground),
    now: el => el.bg(colors.primary),
    ready: el => el.bg(colors.primary).opacity(0.35),
    next: el => el.bg(colors.border),
    blocked: el => el.bg(colors.destructive),
    dropped: el => el,
  };
  return v_flex().gap_2().px_4().pt_3().pb_3().border_b_1().border_color(colors.border)
    .child(div().text_size(14).font_weight(600).whitespace_normal().child(facts.timeline.title))
    .child(h_flex().w_full().gap(2).h(4).children(steps.map(step => fill[lookOf(step, facts.ready)](div().flex_1().h_full().rounded(2)))))
    .child(div().text_size(12).whitespace_normal().text_color(colors.muted_foreground).child(`→ ${facts.timeline.destination}`));
}

/** A row hanging on the line: the dot's shape and colour say the status, so no word has to. */
function line(/** @type {Cx} */ cx, /** @type {Look} */ look, /** @type {boolean} */ last, /** @type {El} */ body) {
  const colors = cx.theme().colors;
  /** @type {Record<Look, El>} */
  const dots = {
    done: div().w(8).h(8).rounded(4).bg(colors.muted_foreground),
    now: div().w(12).h(12).rounded(6).bg(colors.primary).border_2().border_color(colors.ring),
    ready: div().w(10).h(10).rounded(5).border_2().border_color(colors.primary),
    next: div().w(10).h(10).rounded(5).border_2().border_color(colors.muted_foreground),
    blocked: div().w(10).h(10).rounded(5).border_2().border_color(colors.destructive),
    dropped: div().w(8).h(8).rounded(4).border_1().border_color(colors.muted_foreground),
  };
  return h_flex().w_full().gap_3().items_stretch()
    .child(v_flex().w(12).flex_none().items_center().pt(5)
      .child(div().h(12).flex_none().items_center().justify_center().flex().child(dots[look]))
      .when(!last, el => el.child(div().w(1).flex_1().bg(colors.border).mt_1())))
    .child(div().flex_1().min_w_0().pb_4().child(body));
}

/** The trace behind a step: its decisions, then its sources and note. */
function trace(/** @type {Cx} */ cx, /** @type {Facts} */ facts, /** @type {Step} */ step) {
  const colors = cx.theme().colors;
  const decisions = (step.decisions ?? []).map(id => /** @type {Decision} */ (facts.decisions.get(id)));
  const people = [step.who, step.when].filter(Boolean).join(" · ");
  return v_flex().gap_2().mt_2().pl_3().border_l_2().border_color(colors.border)
    .when(Boolean(people), el => el.child(div().text_size(11).text_color(colors.muted_foreground).child(people)))
    .children(decisions.map(d => decision(cx, d, facts.replaced.get(d.id))))
    .children((step.links ?? []).map((l, ix) => source(cx, `${step.id}:${ix}`, l)))
    .when(Boolean(step.note), el => el.child(div().text_size(12).whitespace_normal().text_color(colors.muted_foreground).child(step.note ?? "")))
    .when(!decisions.length && !step.links?.length && !step.note && !people, el => el.child(div().text_size(12).text_color(colors.muted_foreground).child("Nothing recorded yet.")));
}

function decision(/** @type {Cx} */ cx, /** @type {Decision} */ d, /** @type {string | undefined} */ replacedById) {
  const colors = cx.theme().colors;
  const facts = [d.by, d.date, replacedById && `replaced by ${replacedById}`].filter(Boolean).join(" · ");
  return h_flex().gap_2().items_start()
    .child(div().flex_none().w(28).text_size(11).font_weight(600).pt_0p5().text_color(colors.muted_foreground).child(d.id))
    .child(v_flex().flex_1().min_w_0().gap_0p5()
      .child(div().whitespace_normal().text_size(12)
        .when(Boolean(replacedById), el => el.line_through().text_color(colors.muted_foreground))
        .child(d.title))
      .when(Boolean(d.why), el => el.child(div().text_size(11).whitespace_normal().text_color(colors.muted_foreground).child(d.why ?? "")))
      .when(Boolean(facts), el => el.child(div().text_size(11).text_color(colors.muted_foreground).child(facts))));
}

/** A web source opens in the browser; a file source shows its name, with the full path on the line below. */
function source(/** @type {Cx} */ cx, /** @type {string} */ id, /** @type {Link} */ l) {
  if (l.url) {
    const url = l.url;
    return new KgButton(`link:${id}`).label(`↗ ${l.label}`).link().compact().size("xsmall").self_start().tooltip(url).on_click(() => { void openUrl(url); });
  }
  return v_flex()
    .child(div().text_size(12).child(`▤ ${l.label}`))
    .child(div().truncate().text_size(11).font_family(cx.theme().typography.mono).text_color(cx.theme().colors.muted_foreground).child(l.path ?? ""));
}

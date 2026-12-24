import type { Theme } from "../../../constants.ts";
import { drawBlocks } from "./blocks.ts";
import { sanitizeVisual } from "./sanitize.ts";

/** A press on something with `data-action`, with what the visual's named fields hold. */
export type Press = { action: string; value?: string; fields: Record<string, string | boolean> };

const BASE = `
:host { display: block; color: var(--ink); font-size: 14px; line-height: 1.5; }
* { box-sizing: border-box; }
a { color: var(--accent); }
img, svg { max-width: 100%; }
x-image img { display: block; width: 100%; }
pre, code { font-family: var(--font-mono, ui-monospace, Menlo, monospace); font-size: 12px; }
pre { overflow: auto; margin: 0; }
pre.shiki { padding: 10px 12px; border-radius: 6px; }
.line:is(.cv-added, .cv-removed) { display: inline-block; min-width: 100%; }
.line.cv-added { background: color-mix(in srgb, var(--added) 18%, transparent); }
.line.cv-removed { background: color-mix(in srgb, var(--failed) 18%, transparent); }
button { font: inherit; color: var(--ink); background: var(--raised); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
button:hover { background: var(--hover); }
input, select, textarea { font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px; }
[data-sent] { opacity: .6; }
.cv-block-error { color: var(--failed); white-space: pre-wrap; }
x-md, x-mermaid, x-vega, x-code, x-image { display: block; }
x-math[block] { display: block; }
`;

function sheet(css: string): CSSStyleSheet {
  const made = new CSSStyleSheet();
  made.replaceSync(css);
  return made;
}

/**
 * Inside a shadow root the page's rules still refuse style attributes in Chromium, though not in
 * WebKit. Both allow a style set from script, so each one is set again that way.
 */
function applyStyles(root: ParentNode): void {
  for (const el of root.querySelectorAll<HTMLElement | SVGElement>("[style]")) {
    const css = el.getAttribute("style") ?? "";
    el.removeAttribute("style");
    el.style.cssText = css;
  }
}

function fieldsOf(root: ShadowRoot): Press["fields"] {
  const fields: Press["fields"] = {};
  for (const el of root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input[name], select[name], textarea[name]")) {
    if (el.type === "checkbox") fields[el.name] = (el as HTMLInputElement).checked;
    else if (el.type !== "radio" || (el as HTMLInputElement).checked) fields[el.name] = el.value;
  }
  return fields;
}

/**
 * Draws one visual into its own shadow root, so its CSS stays inside it. The agent's code never
 * runs: `data-action` talks to the agent, `data-toggle` shows and hides. Returns the undo.
 */
export function mountVisual(root: ShadowRoot, visual: { html: string; css?: string }, theme: Theme, onPress: (press: Press) => void): () => void {
  const { fragment, css } = sanitizeVisual(visual.html);
  const sheets = [sheet(BASE)];
  const leaving: (() => void)[] = [];
  let gone = false;
  const addCss = (next: string | CSSStyleSheet) => {
    const made = typeof next === "string" ? sheet(next) : next;
    if (gone || sheets.includes(made)) return;
    sheets.push(made);
    root.adoptedStyleSheets = [...sheets];
  };
  root.adoptedStyleSheets = [...sheets];
  addCss(`${visual.css ?? ""}\n${css}`);
  applyStyles(fragment);
  root.replaceChildren(fragment);
  const onLeave = (run: () => void) => (gone ? run() : void leaving.push(run));
  void drawBlocks(root, { theme, addCss, onLeave }).then(() => {
    if (!gone) applyStyles(root);
  });

  const onClick = (event: Event) => {
    const target = event.composedPath().find((node): node is HTMLElement => node instanceof Element && node.matches("[data-action], [data-toggle], a"));
    if (target === undefined) return;
    if (target.localName === "a") event.preventDefault();
    const { toggle, action, value } = target.dataset;
    if (toggle) for (const el of root.querySelectorAll<HTMLElement>(toggle)) el.hidden = !el.hidden;
    if (!action) return;
    target.dataset.sent = "";
    setTimeout(() => delete target.dataset.sent, 1500);
    onPress({ action, ...(value === undefined ? {} : { value }), fields: fieldsOf(root) });
  };
  root.addEventListener("click", onClick);
  return () => {
    gone = true;
    root.removeEventListener("click", onClick);
    for (const run of leaving) run();
  };
}

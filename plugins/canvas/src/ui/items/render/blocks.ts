import type { Theme } from "../../../constants.ts";
import { imageUrl } from "./image.ts";
import { sanitizeDiagram, sanitizeMarkup } from "./sanitize.ts";

// The named blocks an agent may put in a visual. Each library loads the first time a visual uses
// it. The page forbids eval and WebAssembly, so Vega runs its expression interpreter and Shiki its
// JavaScript regex engine.

export type BlockContext = {
  theme: Theme;
  /** Adds rules, or a sheet that visuals share, to this visual only. */
  addCss(css: string | CSSStyleSheet): void;
  /** Runs when the visual leaves the page or is drawn again. */
  onLeave(run: () => void): void;
};
type Upgrade = (el: HTMLElement, context: BlockContext) => Promise<void>;

const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const source = (el: HTMLElement) => el.textContent ?? "";

const markdown: Upgrade = async (el) => {
  const { marked } = await import("marked");
  el.innerHTML = sanitizeMarkup(await marked.parse(source(el)));
};

let diagrams = 0;
const mermaid: Upgrade = async (el, { theme, addCss }) => {
  const { default: library } = await import("mermaid");
  library.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "default",
    fontFamily: getComputedStyle(document.body).fontFamily,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
  });
  const { svg } = await library.render(`cv-mermaid-${++diagrams}`, source(el));
  const { fragment, css } = sanitizeDiagram(svg);
  addCss(css);
  el.replaceChildren(fragment);
};

const vega: Upgrade = async (el, { onLeave }) => {
  const [library, lite, { expressionInterpreter }] = await Promise.all([import("vega"), import("vega-lite"), import("vega-interpreter")]);
  const spec = JSON.parse(source(el) || "{}");
  const [ink, muted, line] = [cssVar("--ink"), cssVar("--muted"), cssVar("--line")];
  const config = {
    background: undefined,
    font: getComputedStyle(document.body).fontFamily,
    axis: { labelColor: muted, titleColor: ink, domainColor: line, gridColor: line, tickColor: line },
    legend: { labelColor: muted, titleColor: ink },
    title: { color: ink },
    text: { fill: ink },
    view: { stroke: null },
  };
  const isLite = String(spec.$schema ?? "").includes("vega-lite") || ["mark", "layer", "facet", "concat", "hconcat", "vconcat", "repeat"].some((key) => key in spec);
  const runtime = isLite ? library.parse(lite.compile(spec, { config }).spec, undefined, { ast: true }) : library.parse(spec, config, { ast: true });
  el.replaceChildren();
  const view = new library.View(runtime, { expr: expressionInterpreter, renderer: "svg", container: el, hover: true });
  onLeave(() => view.finalize());
  await view.runAsync();
};

const LANGUAGES = {
  tsx: () => import("@shikijs/langs/tsx"),
  json: () => import("@shikijs/langs/json"),
  python: () => import("@shikijs/langs/python"),
  rust: () => import("@shikijs/langs/rust"),
  go: () => import("@shikijs/langs/go"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  html: () => import("@shikijs/langs/html"),
  css: () => import("@shikijs/langs/css"),
  sql: () => import("@shikijs/langs/sql"),
  yaml: () => import("@shikijs/langs/yaml"),
  markdown: () => import("@shikijs/langs/markdown"),
  diff: () => import("@shikijs/langs/diff"),
  swift: () => import("@shikijs/langs/swift"),
  java: () => import("@shikijs/langs/java"),
} as const;
type Language = keyof typeof LANGUAGES;
const ALIASES: Record<string, Language> = {
  js: "tsx", jsx: "tsx", ts: "tsx", javascript: "tsx", typescript: "tsx", py: "python", rs: "rust",
  sh: "shellscript", bash: "shellscript", shell: "shellscript", zsh: "shellscript", yml: "yaml", md: "markdown",
};

const highlighter = (() => {
  const make = async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([import("shiki/core"), import("shiki/engine/javascript")]);
    return createHighlighterCore({ themes: [import("@shikijs/themes/github-dark"), import("@shikijs/themes/github-light")], langs: [], engine: createJavaScriptRegexEngine() });
  };
  let made: ReturnType<typeof make> | undefined;
  return () => (made ??= make());
})();

const code: Upgrade = async (el, { theme }) => {
  const shiki = await highlighter();
  const asked = (el.getAttribute("lang") ?? "").toLowerCase();
  const lang = ALIASES[asked] ?? (asked in LANGUAGES ? (asked as Language) : undefined);
  if (lang !== undefined) await shiki.loadLanguage(LANGUAGES[lang]());
  el.innerHTML = shiki.codeToHtml(source(el).replace(/^\n/, "").trimEnd(), { lang: lang ?? "text", theme: theme === "dark" ? "github-dark" : "github-light" });
  if (lang !== "diff") return;
  // Whole lines in the theme's colors, as a diff view shows them, not only the letters.
  for (const line of el.querySelectorAll(".line")) {
    const text = line.textContent ?? "";
    if (/^\+(?!\+\+ )/.test(text)) line.classList.add("cv-added");
    else if (/^-(?!-- )/.test(text)) line.classList.add("cv-removed");
  }
};

/** KaTeX's rules as one sheet the maths visuals share. Its fonts stay on the page, where @font-face works. */
let mathRules: CSSStyleSheet | undefined;
let mathLoading: Promise<CSSStyleSheet> | undefined;
let mathLink: Promise<void> | undefined;

function loadMathCss(): Promise<void> {
  if (mathLink === undefined) {
    const link = document.createElement("link");
    link.id = "katex-css";
    link.rel = "stylesheet";
    link.href = "katex.css";
    const pending = new Promise<void>((resolve, reject) => {
      link.onload = () => resolve();
      link.onerror = () => {
        link.remove();
        mathLink = undefined;
        reject(new Error("KaTeX styles did not load."));
      };
    });
    mathLink = pending;
    document.head.appendChild(link);
  }
  return mathLink;
}

function mathSheet(): Promise<CSSStyleSheet> {
  if (mathRules !== undefined) return Promise.resolve(mathRules);
  mathLoading ??= (async () => {
    try {
      await loadMathCss();
      const sheet = new CSSStyleSheet();
      const page = document.querySelector<HTMLLinkElement>("#katex-css")?.sheet;
      if (page) sheet.replaceSync([...page.cssRules].filter((rule) => !(rule instanceof CSSFontFaceRule)).map((rule) => rule.cssText).join("\n"));
      mathRules = sheet;
      return sheet;
    } finally {
      mathLoading = undefined;
    }
  })();
  return mathLoading;
}

const math: Upgrade = async (el, { addCss }) => {
  const [{ default: katex }, sheet] = await Promise.all([import("katex"), mathSheet()]);
  addCss(sheet);
  katex.render(source(el), el, { displayMode: el.hasAttribute("block"), throwOnError: false });
};

const picture: Upgrade = async (el) => {
  const image = new Image();
  image.alt = el.getAttribute("alt") ?? "";
  image.src = await imageUrl(el.getAttribute("file") ?? "");
  await image.decode();
  el.replaceChildren(image);
};

const UPGRADES: Record<string, Upgrade> = { "x-md": markdown, "x-mermaid": mermaid, "x-vega": vega, "x-code": code, "x-math": math, "x-image": picture };

/** Draws every block under `root`. A block that fails shows why, in its own place. */
export async function drawBlocks(root: ShadowRoot, context: BlockContext): Promise<void> {
  await Promise.all(
    [...root.querySelectorAll<HTMLElement>(Object.keys(UPGRADES).join(","))].map(async (el) => {
      try {
        await UPGRADES[el.localName]!(el, context);
      } catch (error) {
        const message = document.createElement("pre");
        message.className = "cv-block-error";
        message.textContent = `${el.localName}: ${error instanceof Error ? error.message : String(error)}`;
        el.replaceChildren(message);
      }
    }),
  );
}

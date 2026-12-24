import type { Card } from "./cards.ts";
import { itemUnder } from "./attach.ts";
import { isItem } from "./blocks.ts";
import { arrowLabelRect, arrowPoints, contentBounds, elementBounds, exportText } from "./diagram.ts";
import type { Point, Rect } from "./layout.ts";
import type { Doc, Element } from "./model.ts";
import { layoutSteps } from "./route.ts";

// The canvas as text, so an agent sees what is where without a screenshot: a picture in
// box-drawing characters, then one line per element. One cell stands for a block of canvas units.

const MAX_COLS = 120;
const MAX_ROWS = 100;
/** Canvas units per column at the closest zoom, about one letter wide. A row is twice that. */
const LETTER = 8;
/** The most HTML read for its words, so a big page cannot use up the plugin's time. */
const HTML_READ = 20_000;

const [UP, RIGHT, DOWN, LEFT] = [1, 2, 4, 8];
/** The line that joins the arms of a cell, by the sum of its arms. */
const LINES = " │─└││┌├─┘─┴┐┤┬┼";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };

/** The words of an agent's HTML in reading order, one block per line. */
export function htmlWords(html: string): string {
  return html
    .slice(0, HTML_READ)
    .replace(/<!--[\s\S]*?-->|<style[\s\S]*?<\/style>/gi, "")
    .replace(/<x-image\b[^>]*?\balt="([^"]*)"[^>]*>/gi, "\n[picture: $1]\n")
    .replace(/<\/?(?:p|div|section|header|footer|h[1-6]|li|ul|ol|tr|table|text|button|label|br|pre|x-[a-z]+)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "  ")
    .replace(/<[^>]*(?:>|$)/g, "")
    .replace(/&(amp|lt|gt|quot|nbsp);/g, (_, name: string) => ENTITIES[name]!)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
}

function cardWords(card: Card): string[] {
  switch (card.type) {
    case "plan":
      return [...card.steps.map((step) => `[${step.state ?? "todo"}] ${step.text}${step.note ? ` (${step.note})` : ""}`), ...(card.assumptions ?? []).map((text) => `assumes: ${text}`)];
    case "decision":
      return [card.question, ...card.options.map((o) => `(${card.answer?.pick === o.id ? "x" : " "}) ${o.label}${o.detail ? `: ${o.detail}` : ""}`), ...(card.answer?.text ? [`answer: ${card.answer.text}`] : [])];
    case "check":
      return [
        card.goal,
        ...card.items.map((item, i) => {
          const result = card.answer?.results.find((candidate) => candidate.item === i);
          return `[${result === undefined ? " " : result.works ? "works" : "broken"}] ${item.text}${result?.note ? ` (${result.note})` : ""}`;
        }),
      ];
    case "draft":
      return [`for ${card.for}:`, card.answer?.text ?? card.text];
    case "finding":
      return [card.claim, ...(card.evidence ?? []).map((entry) => `${entry.kind}: ${entry.text}`)];
  }
}

/** What an element says, under its id. */
function wordsOf(e: Exclude<Element, { type: "arrow" | "path" }>): string {
  switch (e.type) {
    case "box":
      return `${e.id} ${e.label ?? ""}`;
    case "text":
    case "note":
      return `${e.id} ${e.text}`;
    case "card":
      return [`${e.id} ${e.title ?? e.card.type}`, ...cardWords(e.card)].join("\n");
    case "visual":
      return `${e.id} ${e.title ?? "visual"}\n${htmlWords(e.html)}`;
  }
}

/** Wraps to a count of letters. An emoji is two cells wide and would push the line out, so it goes. */
function wrapped(text: string, cols: number, rows: number): string[] {
  // No more than can show, and one line over, which tells that words are missing.
  return text
    .slice(0, cols * (rows + 1))
    .split("\n", rows + 1)
    .join("\n")
    .replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "")
    .split("\n")
    .flatMap((paragraph) => {
      const lines = [""];
      for (const word of paragraph.trim().split(/\s+/)) {
        const line = lines.at(-1)!;
        if (line !== "" && line.length + 1 + word.length <= cols) lines[lines.length - 1] = `${line} ${word}`;
        else {
          if (line !== "") lines.push("");
          for (let at = 0; at < word.length; at += cols) {
            if (at > 0) lines.push("");
            lines[lines.length - 1] = word.slice(at, at + cols);
          }
        }
      }
      return lines;
    });
}

/** One number per cell, because kagan stops a plugin that computes for 50 ms. */
class Grid {
  /** Letters as code points, 0 for none, and the arms of the lines through each cell. */
  private readonly letters: Uint32Array;
  private readonly arms: Uint8Array;
  private readonly area: Rect;
  private readonly unit: number;
  readonly cols: number;
  readonly rows: number;

  constructor(area: Rect) {
    this.area = area;
    this.unit = Math.max(LETTER, area.w / (MAX_COLS - 1), area.h / 2 / (MAX_ROWS - 1));
    this.cols = Math.round(area.w / this.unit) + 1;
    this.rows = Math.round(area.h / 2 / this.unit) + 1;
    this.letters = new Uint32Array(this.cols * this.rows);
    this.arms = new Uint8Array(this.cols * this.rows);
  }

  at(point: Point): { c: number; r: number } {
    return { c: Math.round((point.x - this.area.x) / this.unit), r: Math.round((point.y - this.area.y) / 2 / this.unit) };
  }

  private holds(c: number, r: number): boolean {
    return c >= 0 && c < this.cols && r >= 0 && r < this.rows;
  }

  put(c: number, r: number, char: string): void {
    if (this.holds(c, r)) this.letters[r * this.cols + c] = char.codePointAt(0)!;
  }

  private arm(c: number, r: number, arm: number): void {
    if (this.holds(c, r)) this.arms[r * this.cols + c]! |= arm;
  }

  /** A line between two cells. One that is not level or upright is drawn in dots. */
  line(a: { c: number; r: number }, b: { c: number; r: number }): void {
    if (a.r === b.r) {
      for (let c = Math.max(-1, Math.min(a.c, b.c)); c < Math.min(this.cols, Math.max(a.c, b.c)); c++) {
        this.arm(c, a.r, RIGHT);
        this.arm(c + 1, a.r, LEFT);
      }
    } else if (a.c === b.c) {
      for (let r = Math.max(-1, Math.min(a.r, b.r)); r < Math.min(this.rows, Math.max(a.r, b.r)); r++) {
        this.arm(a.c, r, DOWN);
        this.arm(a.c, r + 1, UP);
      }
    } else {
      const steps = Math.min(MAX_COLS + MAX_ROWS, Math.max(Math.abs(b.c - a.c), Math.abs(b.r - a.r)));
      for (let i = 0; i <= steps; i++) this.put(Math.round(a.c + ((b.c - a.c) * i) / steps), Math.round(a.r + ((b.r - a.r) * i) / steps), "·");
    }
  }

  /** A frame with words in it. A filled one hides what is under it, as on the canvas. */
  frame(rect: Rect, words: string, filled: boolean): void {
    const a = this.at(rect);
    const b = this.at({ x: rect.x + rect.w, y: rect.y + rect.h });
    b.c = Math.max(b.c, a.c + 1);
    b.r = Math.max(b.r, a.r + 1);
    if (filled)
      for (let r = Math.max(0, a.r); r <= Math.min(this.rows - 1, b.r); r++) {
        const [from, to] = [r * this.cols + Math.max(0, a.c), r * this.cols + Math.min(this.cols - 1, b.c) + 1];
        this.letters.fill(0, from, to);
        this.arms.fill(0, from, to);
      }
    this.line(a, { c: b.c, r: a.r });
    this.line({ c: a.c, r: b.r }, b);
    this.line(a, { c: a.c, r: b.r });
    this.line({ c: b.c, r: a.r }, b);
    // A frame too flat for a line inside carries its id on its edge.
    const inside = b.r - a.r - 1;
    this.words({ c: a.c + 1, r: inside > 0 ? a.r + 1 : a.r }, words, b.c - a.c - 1, Math.max(1, inside));
  }

  words(at: { c: number; r: number }, text: string, cols: number, rows: number): void {
    if (cols < 1) return;
    const lines = wrapped(text, cols, rows);
    const shown = lines.slice(0, rows);
    if (lines.length > rows) shown[rows - 1] = `${shown[rows - 1]!.slice(0, cols - 1)}…`;
    shown.forEach((line, i) => [...line].forEach((char, j) => this.put(at.c + j, at.r + i, char)));
  }

  toString(): string {
    const lines: string[] = [];
    for (let start = 0; start < this.letters.length; start += this.cols) {
      const row = this.letters.subarray(start, start + this.cols);
      this.arms.subarray(start, start + this.cols).forEach((arms, c) => {
        if (row[c] === 0) row[c] = LINES.charCodeAt(arms);
      });
      lines.push(String.fromCodePoint(...row).trimEnd());
    }
    return lines.join("\n");
  }
}

function drawArrow(grid: Grid, arrow: Extract<Element, { type: "arrow" }>, elements: Element[]): void {
  const cells = arrowPoints(arrow, elements).map((point) => grid.at(point));
  cells.slice(1).forEach((cell, i) => grid.line(cells[i]!, cell));
  const head = (tip: { c: number; r: number }, from: { c: number; r: number } | undefined) => {
    if (from === undefined) return;
    const dx = Math.sign(tip.c - from.c);
    const dy = Math.sign(tip.r - from.r);
    const along = Math.abs(tip.c - from.c) >= Math.abs(tip.r - from.r);
    // One cell back, so the head does not break the frame it points at.
    grid.put(tip.c - (along ? dx : 0), tip.r - (along ? 0 : dy), along ? (dx < 0 ? "◄" : "►") : dy < 0 ? "▲" : "▼");
  };
  const heads = arrow.heads ?? "end";
  const differs = (tip: { c: number; r: number }) => (cell: { c: number; r: number }) => cell.c !== tip.c || cell.r !== tip.r;
  if (heads === "end" || heads === "both") head(cells.at(-1)!, cells.filter(differs(cells.at(-1)!)).at(-1));
  if (heads === "start" || heads === "both") head(cells[0]!, cells.find(differs(cells[0]!)));
  const label = arrowLabelRect(arrow, elements);
  if (label !== null && arrow.label) grid.words(grid.at({ x: label.x, y: label.y + label.h / 2 }), arrow.label, arrow.label.length, 1);
}

const touches = (a: Rect, b: Rect) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/** The whole canvas, or a closer look at the elements named and what lies on or between them. In small steps, as `layoutSteps`. */
export function* picture(doc: Doc, ids: string[] = []): Generator<void, string> {
  yield* layoutSteps(doc.elements);
  const named = doc.elements.filter((e) => ids.includes(e.id));
  const area = contentBounds(doc, ids.length === 0 ? doc.elements : [...named, ...named.flatMap((e) => itemUnder(e, doc.elements) ?? [])]);
  if (area === null) return exportText(doc);
  const drawn = doc.elements.filter((e) => touches(elementBounds(e, doc.elements), area));
  const grid = new Grid(area);
  // Cards and visuals lie under the ink.
  for (const e of [...drawn.filter(isItem), ...drawn.filter((each) => !isItem(each))]) {
    if (e.type === "arrow") drawArrow(grid, e, doc.elements);
    else if (e.type === "path") e.points.forEach(([x, y]) => { const { c, r } = grid.at({ x, y }); grid.put(c, r, "·"); });
    else if (e.type === "text") grid.words(grid.at(elementBounds(e, doc.elements)), wordsOf(e), grid.cols, grid.rows);
    else grid.frame(e, wordsOf(e), e.type !== "box");
    yield;
  }
  const kept = new Set(drawn.map((e) => e.id));
  const legend = exportText(doc).split("\n").filter((line) => kept.has(line.split(" ")[0]!));
  yield;
  return `${grid}\n\n${legend.join("\n")}`;
}

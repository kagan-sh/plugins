import { itemUnder, pointsBounds, shapeBounds } from "./attach.ts";
import type { Item } from "./blocks.ts";
import { cardSummary } from "./cards.ts";
import type { Point, Rect } from "./layout.ts";
import { layoutOf, type Note } from "./route.ts";
import type { Arrow, Doc, Element } from "./model.ts";

/** Right-angle route for a from/to arrow around the other boxes. A free arrow stays a straight line. */
export function arrowPoints(arrow: Arrow, elements: Element[]): Point[] {
  const layout = layoutOf(elements);
  return layout.owns(arrow) ? layout.routes.get(arrow.id)! : layout.route(arrow);
}

/** Where the arrow's label sits, or null when its line has no acceptable spot. A label that must cover another arrow is still returned; layout notes report it. */
export function arrowLabelRect(arrow: Arrow, elements: Element[]): Rect | null {
  const layout = layoutOf(elements);
  return layout.owns(arrow) ? (layout.labels.get(arrow.id) ?? null) : null;
}

export function arrowEnds(arrow: Arrow, elements: Element[]): { x1: number; y1: number; x2: number; y2: number } {
  const points = arrowPoints(arrow, elements);
  const start = points[0]!;
  const end = points[points.length - 1]!;
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}

export function elementBounds(e: Element, elements: Element[]): Rect {
  return e.type === "arrow" ? pointsBounds(arrowPoints(e, elements)) : shapeBounds(e);
}

/** The box these elements of the canvas fit in, or null for none. */
export function contentBounds(doc: Doc, shown: Element[] = doc.elements): Rect | null {
  const rects = shown.flatMap((element) => {
    // A label sits beside its line, so it can reach wider than either end.
    const label = element.type === "arrow" ? arrowLabelRect(element, doc.elements) : null;
    return [elementBounds(element, doc.elements), ...(label === null ? [] : [label])];
  });
  if (rects.length === 0) return null;
  return pointsBounds(rects.flatMap((b) => [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h }]));
}

const r = (n: number) => Math.round(n);

const place = (b: Rect) => `${r(b.x)},${r(b.y)} ${r(b.w)}x${r(b.h)}`;
const titled = ({ step, title }: Item) => `${step === undefined ? "" : ` step ${step}`}${title ? ` ${JSON.stringify(title)}` : ""}`;

/** One line per element. What the agent reads. */
export function exportText(doc: Doc): string {
  if (doc.elements.length === 0) return `(empty canvas "${doc.name}")`;
  const lines = doc.elements.map((element) => {
    const under = itemUnder(element, doc.elements);
    const on = under === undefined ? "" : ` on ${under.id}`;
    const tint = element.color && element.color !== "default" ? ` ${element.color}` : "";
    switch (element.type) {
      case "box":
        return `${element.id} box ${r(element.x)},${r(element.y)} ${r(element.w)}x${r(element.h)}${tint}${on}${element.label ? ` ${JSON.stringify(element.label)}` : ""}`;
      case "arrow": {
        const ends = arrowEnds(element, doc.elements);
        const link = element.from || element.to ? ` ${element.from ?? "?"}->${element.to ?? "?"}` : "";
        const kind = element.heads === "none" ? "line" : "arrow";
        // "line" already says there is no head, and "end" is the default.
        const heads =
          element.heads === undefined || element.heads === "end" || element.heads === "none"
            ? ""
            : ` heads ${element.heads}`;
        return `${element.id} ${kind} ${r(ends.x1)},${r(ends.y1)} -> ${r(ends.x2)},${r(ends.y2)}${link}${heads}${tint}${element.label ? ` ${JSON.stringify(element.label)}` : ""}`;
      }
      case "text":
        return `${element.id} text ${r(element.x)},${r(element.y)}${tint}${on} ${JSON.stringify(element.text)}`;
      case "path": {
        const xs = element.points.map((p) => p[0]);
        const ys = element.points.map((p) => p[1]);
        return `${element.id} freehand ${element.points.length} points, bounds ${r(Math.min(...xs))},${r(Math.min(...ys))} to ${r(Math.max(...xs))},${r(Math.max(...ys))}${tint}${on}`;
      }
      case "note":
        return `${element.id} note ${place(element)}${tint} from ${element.by === undefined ? "the person" : "an agent"}${on} ${JSON.stringify(element.text)}`;
      case "card":
        return `${element.id} card ${place(element)}${tint}${titled(element)} ${cardSummary(element.card)}`;
      case "visual":
        return `${element.id} visual ${place(element)}${element.guessed ? "?" : ""}${tint}${titled(element)} html ${element.html.length} characters`;
    }
  });
  return lines.join("\n");
}

/** Everything a person would see collide: text, boxes, lines, and labels. Nested boxes are allowed. */
export function layoutNotes(doc: Doc): Note[] {
  return layoutOf(doc.elements).notes;
}

export function layoutReport(notes: Note[]): string {
  return notes.length === 0 ? "" : `layout: ${notes.map((note) => note.text).join("; ")}`;
}

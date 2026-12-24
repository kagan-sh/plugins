import { arrayAt, each, fail, node, popPath, pushPath, recordAt, schema } from "./schema.ts";

import { isBound, translated } from "./attach.ts";
import { isBlock } from "./blocks.ts";
import { unanswered } from "./cards.ts";
import { arrowPoints, contentBounds } from "./diagram.ts";
import { elementSchema, emptyDoc, type Element, type ElementInput, type Op } from "./model.ts";

/** The chosen elements, ready to paste on any canvas. An arrow keeps its boxes only when
 * both boxes are copied too; otherwise it becomes a free arrow along its current route. */
export function copyElements(ids: string[], elements: Element[]): Element[] {
  const chosen = elements.filter((e) => ids.includes(e.id));
  const boxes = new Set(chosen.filter(isBlock).map((e) => e.id));
  return chosen.map((e) => {
    if (e.type !== "arrow" || !isBound(e)) return e;
    if (e.from !== undefined && e.to !== undefined && boxes.has(e.from) && boxes.has(e.to)) return e;
    const points = arrowPoints(e, elements);
    const { from: _from, to: _to, ...free } = e;
    const start = points[0]!;
    const end = points[points.length - 1]!;
    return { ...free, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
  });
}

/** The element as an op adds it. A pasted card is a new question outside any story, and it belongs to whoever pastes it. */
function asInput(e: Element): ElementInput {
  const { id: _id, ...element } = e;
  if (element.type === "note") {
    const { by: _by, ...note } = element;
    return note;
  }
  if (element.type !== "card" && element.type !== "visual") return element;
  const { by: _by, step: _step, fit, h, ...item } = element;
  const sized = fit ? item : { ...item, h };
  if (sized.type === "visual") {
    const { guessed: _guessed, ...visual } = sized;
    return visual;
  }
  return { ...sized, card: unanswered(sized.card) };
}

/** Ops that add the clip shifted by dx,dy. Arrows go last so they can name the new boxes.
 * A link to a box outside the clip is dropped: that id means another box on this canvas. */
export function pasteOps(clip: Element[], dx: number, dy: number): Op[] {
  const alias = (id: string) => `copy_${id}`;
  const boxes = new Set(clip.filter(isBlock).map((e) => e.id));
  const shapes = clip.filter((e) => e.type !== "arrow");
  const arrows = clip.filter((e) => e.type === "arrow");
  return [...shapes, ...arrows].map((e): Op => {
    if (e.type === "arrow") {
      const { id: _id, from, to, ...free } = e;
      if (from !== undefined && to !== undefined && boxes.has(from) && boxes.has(to))
        return { op: "add", element: { ...free, from: alias(from), to: alias(to) } };
      const moved = translated({ ...free, id: e.id }, dx, dy);
      const { id: _freeId, ...element } = moved;
      return { op: "add", element: element as ElementInput };
    }
    return { op: "add", as: alias(e.id), element: asInput(translated(e, dx, dy)) };
  });
}

export function clipCenter(clip: Element[]): { x: number; y: number } {
  const bounds = contentBounds({ ...emptyDoc(""), elements: clip });
  return bounds === null ? { x: 0, y: 0 } : { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
}

const clipSchema = schema((value) => {
  const o = recordAt(value, null);
  if (o.canvasClip !== 1) fail("canvasClip", "expected 1");
  const raw = arrayAt(o.elements, "elements", 1);
  pushPath("elements");
  const elements = each(raw, (item) => node(elementSchema, item));
  popPath();
  return { canvasClip: 1 as const, elements };
});

/** The clipboard holds this JSON. The `canvasClip: 1` tag lets decodeClip tell a copied clip from other text. */
export function encodeClip(clip: Element[]): string {
  return JSON.stringify({ canvasClip: 1, elements: clip });
}

export function decodeClip(text: string): Element[] | null {
  try {
    const parsed = clipSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.elements : null;
  } catch {
    return null;
  }
}

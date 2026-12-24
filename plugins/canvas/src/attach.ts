import { isBlock, isItem, type Item } from "./blocks.ts";
import { textBounds, type Point, type Rect } from "./layout.ts";
import type { Arrow, Element } from "./model.ts";

export const isBound = (e: Element) => e.type === "arrow" && (e.from !== undefined || e.to !== undefined);

export function pointsBounds(points: Point[]): Rect {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** The rectangle a shape fills. An arrow has none here: its route depends on the whole drawing. */
export function shapeBounds(e: Exclude<Element, Arrow>): Rect {
  switch (e.type) {
    case "text":
      return textBounds(e.x, e.y, e.text);
    case "path":
      return pointsBounds(e.points.map(([x, y]) => ({ x, y })));
    default:
      return { x: e.x, y: e.y, w: e.w, h: e.h };
  }
}

/** Whether the middle of `e` lies in `area`. An arrow held by a block follows that block, so it lies in nothing. */
export function centredIn(e: Element, area: Rect): boolean {
  if (isBound(e)) return false;
  const b = e.type === "arrow" ? pointsBounds([{ x: e.x1, y: e.y1 }, { x: e.x2, y: e.y2 }]) : shapeBounds(e);
  const x = b.x + b.w / 2;
  const y = b.y + b.h / 2;
  return x >= area.x && x <= area.x + area.w && y >= area.y && y <= area.y + area.h;
}

/** Marks drawn on a card or a visual: whatever came later and sits on it. They move with it. */
export function marksOn(item: Item, elements: Element[]): Element[] {
  return elements.slice(elements.indexOf(item) + 1).filter((e) => !isItem(e) && centredIn(e, item));
}

/** The card or visual a mark sits on, so an agent can tell what a note or a circle is about. */
export function itemUnder(mark: Element, elements: Element[]): Item | undefined {
  if (isItem(mark)) return undefined;
  return elements.slice(0, elements.indexOf(mark)).filter((e): e is Item => isItem(e) && centredIn(mark, e)).at(-1);
}

/** `ids` and the marks that move with them. */
export function withMarks(ids: string[], elements: Element[]): string[] {
  const marks = elements.filter((e): e is Item => isItem(e) && ids.includes(e.id)).flatMap((item) => marksOn(item, elements).map((e) => e.id));
  return [...new Set([...ids, ...marks])];
}

/** What to move so that everything in `ids` moves once: held arrows and marks follow on their own. */
export function moveRoots(ids: string[], elements: Element[]): string[] {
  const chosen = elements.filter((e) => ids.includes(e.id) && !isBound(e));
  const carried = new Set(chosen.filter(isItem).flatMap((item) => marksOn(item, elements).map((e) => e.id)));
  return chosen.filter((e) => !carried.has(e.id)).map((e) => e.id);
}

export function translated(e: Element, dx: number, dy: number): Element {
  if (isBlock(e) || e.type === "text") return { ...e, x: e.x + dx, y: e.y + dy };
  if (e.type === "path") return { ...e, points: e.points.map(([x, y]) => [x + dx, y + dy]) };
  // A held arrow stays put: it follows its blocks instead.
  return isBound(e) ? e : { ...e, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
}

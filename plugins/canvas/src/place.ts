import { centredIn, shapeBounds, translated } from "./attach.ts";
import { isBlock, type Block } from "./blocks.ts";
import type { Rect } from "./layout.ts";
import type { Element } from "./model.ts";

/** Space kept between things the canvas places by itself. */
export const GAP = 40;

export type Side = "right" | "below" | "left" | "above";

const crowds = (a: Rect, b: Rect) => a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP;

function beside(anchor: Rect, side: Side, size: { w: number; h: number }): Rect {
  switch (side) {
    case "right":
      return { ...size, x: anchor.x + anchor.w + GAP, y: anchor.y };
    case "left":
      return { ...size, x: anchor.x - size.w - GAP, y: anchor.y };
    case "below":
      return { ...size, x: anchor.x, y: anchor.y + anchor.h + GAP };
    case "above":
      return { ...size, x: anchor.x, y: anchor.y - size.h - GAP };
  }
}

/** A clear spot beside `near`, or under everything when there is no `near`. */
export function clearSpot(elements: Element[], size: { w: number; h: number }, near?: { element: Element; side: Side }): { x: number; y: number } {
  const shapes = elements.flatMap((e) => (e.type === "arrow" ? [] : [shapeBounds(e)]));
  if (near === undefined) {
    if (shapes.length === 0) return { x: 0, y: 0 };
    return { x: Math.round(Math.min(...shapes.map((s) => s.x))), y: Math.round(Math.max(...shapes.map((s) => s.y + s.h))) + GAP };
  }
  if (near.element.type === "arrow") throw new Error("near needs a shape, not an arrow");
  const spot = beside(shapeBounds(near.element), near.side, size);
  const taken = elements.filter(isBlock);
  // Each step lands past one block, always the same way, so it ends.
  for (let hit = taken.find((b) => crowds(spot, b)); hit !== undefined; hit = taken.find((b) => crowds(spot, b)))
    spot.y = near.side === "above" ? hit.y - spot.h - GAP : hit.y + hit.h + GAP;
  return { x: Math.round(spot.x), y: Math.round(spot.y) };
}

/** Gives a block its new height. Blocks under it slide down, with what is on them, and keep the gap they had, up to GAP. */
export function withHeight(elements: Element[], id: string, h: number): Element[] {
  const target = elements.find((e): e is Block => e.id === id && isBlock(e));
  if (target === undefined) return elements;
  const shifts = new Map<string, number>();
  const settled: { was: Rect; bottom: number }[] = [{ was: target, bottom: target.y + h }];
  const below = elements.filter((e): e is Block => isBlock(e) && e.y >= target.y + target.h).sort((a, b) => a.y - b.y || b.h - a.h);
  for (const block of below) {
    if (shifts.has(block.id)) continue;
    const needs = settled
      .filter(({ was }) => was.y + was.h <= block.y && was.x < block.x + block.w && block.x < was.x + was.w)
      .map(({ was, bottom }) => bottom + Math.min(GAP, block.y - was.y - was.h));
    const dy = Math.max(block.y, ...needs) - block.y;
    if (dy === 0) continue;
    for (const e of elements) if (e.id === block.id || (e.id !== id && centredIn(e, block))) shifts.set(e.id, dy);
    settled.push({ was: block, bottom: block.y + block.h + dy });
  }
  return elements.map((e) => (e.id === id ? { ...target, h } : shifts.has(e.id) ? translated(e, 0, shifts.get(e.id)!) : e));
}

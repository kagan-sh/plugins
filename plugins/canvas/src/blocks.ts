import type { Element } from "./model.ts";

/** Elements that fill a rectangle. An arrow can hold on to any of them. */
export type Block = Extract<Element, { type: "box" | "note" | "card" | "visual" }>;
/** Blocks the panel draws as HTML, under the ink. */
export type Item = Extract<Element, { type: "card" | "visual" }>;

/** Elements the panel draws as strokes and words, over the items. */
export type Ink = Exclude<Element, Item>;

export const isItem = (e: Element): e is Item => e.type === "card" || e.type === "visual";
export const isBlock = (e: Element): e is Block => e.type === "box" || e.type === "note" || isItem(e);

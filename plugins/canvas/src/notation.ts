import { CARD_TYPES } from "./cards.ts";
import { LABEL_FONT } from "./constants.ts";
import { boxHeightForLabel, textWidth } from "./layout.ts";
import { parseOps, type Op } from "./model.ts";

// The short way an agent writes ops, because it pays for every word: {"add":"plan","steps":[...]} for
// {"op":"add","element":{"type":"card","card":{"type":"plan","steps":[...]}}}. Each one becomes the
// full op, and parseOps checks that. A full op passes as it is.

type Fields = Record<string, unknown>;

const BOX_W = { min: 200, max: 320, pad: 40 };
const BOX_H = 80;

/** A box as wide as its label, so an agent need not measure words. */
function boxSize({ label, w }: Fields): Fields {
  const words = typeof label === "string" ? label : "";
  const width = typeof w === "number" ? w : Math.min(BOX_W.max, Math.max(BOX_W.min, Math.ceil(textWidth(words, LABEL_FONT) / 20) * 20 + BOX_W.pad));
  return { w: width, h: Math.max(BOX_H, boxHeightForLabel(width, words)) };
}

/** `"c1 below"` for `{"id":"c1","side":"below"}`. */
function nearOf(near: unknown): unknown {
  if (typeof near !== "string") return near;
  const [id, side] = near.trim().split(/\s+/);
  return { id, ...(side === undefined ? {} : { side }) };
}

function elementOf(kind: unknown, { near, ...fields }: Fields): Fields {
  const seat = near === undefined ? {} : { near: nearOf(near) };
  if ((CARD_TYPES as readonly unknown[]).includes(kind)) {
    const { title, step, x, y, w, h, color, ...card } = fields;
    const placed = Object.entries({ title, step, x, y, w, h, color }).filter(([, value]) => value !== undefined);
    return { type: "card", ...Object.fromEntries(placed), ...seat, card: { type: kind, ...card } };
  }
  if (kind === "box") return { type: kind, ...boxSize(fields), ...fields };
  // A bound end follows its element, so its numbers mean nothing.
  if (kind === "arrow" && fields.from !== undefined && fields.to !== undefined) return { type: kind, x1: 0, y1: 0, x2: 0, y2: 0, ...fields };
  return { type: kind, ...fields, ...seat };
}

function expanded(op: unknown): unknown[] {
  if (typeof op !== "object" || op === null || "op" in op) return [op];
  const fields = op as Fields;
  if ("add" in fields) {
    const { add, as, ...rest } = fields;
    return [{ op: "add", ...(as === undefined ? {} : { as }), element: elementOf(add, rest) }];
  }
  if ("update" in fields) {
    const { update, ...patch } = fields;
    return [{ op: "update", id: update, patch }];
  }
  if ("move" in fields) {
    const { move, ...by } = fields;
    return [{ op: "move", id: move, dx: 0, dy: 0, ...by }];
  }
  if ("delete" in fields) return [fields.delete].flat().map((id) => ({ op: "delete", id }));
  if (fields.clear === true) return [{ op: "clear" }];
  return [op];
}

/** Checks an agent's batch, short or full. Throws one plain message naming the first problem. */
export function readOps(batch: unknown): Op[] {
  return parseOps(Array.isArray(batch) ? batch.flatMap(expanded) : batch);
}

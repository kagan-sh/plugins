import { isBound, marksOn, translated } from "./attach.ts";
import { isBlock, isItem } from "./blocks.ts";
import { answerCard, cardInputSchema, cardSchema, guessCardHeight, isComparing, patchCard, type Card, type CardInput, type Given } from "./cards.ts";
import { COLORS, COMPARE_W, ITEM_W, NOTE_H, NOTE_W, VISUAL_H, WORLD_LIMIT, type Color } from "./constants.ts";
import { plainIssue } from "./errors.ts";
import { boxHeightForLabel } from "./layout.ts";
import { clearSpot, withHeight } from "./place.ts";
import { arrayAt, arraySchema, each, enumAt, fail, has, literalAt, node, numberAt, popPath, pushPath, recordAt, regexAt, schema, strict, stringAt, type Obj } from "./schema.ts";

const ID_RE = /^[batpncv]\d+$/;
const REF_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const HEADS = ["none", "start", "end", "both"] as const;
const SIDES = ["right", "below", "left", "above"] as const;
const PATH_MESSAGE = `needs 2 to 2000 [x, y] pairs between -${WORLD_LIMIT} and ${WORLD_LIMIT}`;

export type Heads = (typeof HEADS)[number];
export type Side = (typeof SIDES)[number];

function coordAt(value: unknown, key: string, positive = false): number {
  return numberAt(value, key, { finite: true, min: -WORLD_LIMIT, max: WORLD_LIMIT, ...(positive ? { positive: true } : {}) });
}
function colorAt(o: Obj): Color | undefined {
  return has(o, "color") ? enumAt(COLORS, o.color, "color") : undefined;
}
function optString(o: Obj, key: string, max: number, min = 0): string | undefined {
  return has(o, key) ? stringAt(o[key], key, min, max) : undefined;
}
function idAt(value: unknown, key: string): string {
  return regexAt(value, key, ID_RE, "must be an element id such as b1");
}
function refAt(value: unknown, key: string): string {
  return regexAt(value, key, REF_RE, "must be a letter followed by letters, digits, _ or -", 0, 60);
}
function aliasAt(value: unknown, key: string): string {
  const text = refAt(value, key);
  if (ID_RE.test(text)) fail(key, "An alias must not look like an id");
  return text;
}
function stepAt(value: unknown, key: string): number {
  return numberAt(value, key, { int: true, min: 1, max: 999 });
}
function pointsAt(value: unknown, key: string): [number, number][] {
  if (value === undefined) fail(key, "is missing");
  if (
    !Array.isArray(value) ||
    value.length < 2 ||
    value.length > 2000 ||
    !value.every((point) => Array.isArray(point) && point.length === 2 && point.every((n) => typeof n === "number" && Math.abs(n) <= WORLD_LIMIT))
  )
    fail(key, PATH_MESSAGE);
  return value as [number, number][];
}
function nearAt(v: unknown): { id: string; side?: Side } {
  const o = recordAt(v, null);
  strict(o, ["id", "side"]);
  const id = refAt(o.id, "id");
  const side = has(o, "side") ? enumAt(SIDES, o.side, "side") : undefined;
  return { id, ...(side === undefined ? {} : { side }) };
}
function optionalNear(o: Obj): { id: string; side?: Side } | undefined {
  if (!has(o, "near")) return undefined;
  pushPath("near");
  const near = nearAt(o.near);
  popPath();
  return near;
}
function optionalSeat(o: Obj): { x?: number; y?: number; w?: number; h?: number } {
  return {
    ...(has(o, "x") ? { x: coordAt(o.x, "x") } : {}),
    ...(has(o, "y") ? { y: coordAt(o.y, "y") } : {}),
    ...(has(o, "w") ? { w: coordAt(o.w, "w", true) } : {}),
    ...(has(o, "h") ? { h: coordAt(o.h, "h", true) } : {}),
  };
}

export type BoxInput = { type: "box"; x: number; y: number; w: number; h: number; label?: string; color?: Color };
export type ArrowInput = { type: "arrow"; x1: number; y1: number; x2: number; y2: number; heads?: Heads; from?: string; to?: string; label?: string; color?: Color };
export type TextInput = { type: "text"; x: number; y: number; text: string; color?: Color };
export type PathInput = { type: "path"; points: [number, number][]; color?: Color };
export type NoteInput = { type: "note"; text: string; color?: Color; x?: number; y?: number; w?: number; h?: number; near?: { id: string; side?: Side } };
export type CardElementInput = { type: "card"; title?: string; step?: number; card: CardInput; color?: Color; x?: number; y?: number; w?: number; h?: number; near?: { id: string; side?: Side } };
export type VisualInput = { type: "visual"; title?: string; step?: number; html: string; css?: string; color?: Color; x?: number; y?: number; w?: number; h?: number; near?: { id: string; side?: Side } };
export type ElementInput = BoxInput | ArrowInput | TextInput | PathInput | NoteInput | CardElementInput | VisualInput;
type SeatedInput = NoteInput | CardElementInput | VisualInput;

function parseBoxInput(v: unknown, withId: boolean): BoxInput & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x", "y", "w", "h", "label", "color"] : ["type", "x", "y", "w", "h", "label", "color"]);
  literalAt("box", o.type, "type");
  const x = coordAt(o.x, "x");
  const y = coordAt(o.y, "y");
  const w = coordAt(o.w, "w", true);
  const h = coordAt(o.h, "h", true);
  const label = optString(o, "label", 200);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : undefined;
  return {
    type: "box",
    ...(id === undefined ? {} : { id }),
    x,
    y,
    w,
    h,
    ...(label === undefined ? {} : { label }),
    ...(color === undefined ? {} : { color }),
  };
}
export type Box = BoxInput & { id: string };

function parseArrowInput(v: unknown, withId: boolean): ArrowInput & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x1", "y1", "x2", "y2", "heads", "from", "to", "label", "color"] : ["type", "x1", "y1", "x2", "y2", "heads", "from", "to", "label", "color"]);
  literalAt("arrow", o.type, "type");
  const x1 = coordAt(o.x1, "x1");
  const y1 = coordAt(o.y1, "y1");
  const x2 = coordAt(o.x2, "x2");
  const y2 = coordAt(o.y2, "y2");
  const heads = has(o, "heads") ? enumAt(HEADS, o.heads, "heads") : undefined;
  const from = has(o, "from") ? refAt(o.from, "from") : undefined;
  const to = has(o, "to") ? refAt(o.to, "to") : undefined;
  const label = optString(o, "label", 200);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : undefined;
  return {
    type: "arrow",
    ...(id === undefined ? {} : { id }),
    x1,
    y1,
    x2,
    y2,
    ...(heads === undefined ? {} : { heads }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(label === undefined ? {} : { label }),
    ...(color === undefined ? {} : { color }),
  };
}
export type Arrow = ArrowInput & { id: string };

function parseTextInput(v: unknown, withId: boolean): TextInput & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "x", "y", "text", "color"] : ["type", "x", "y", "text", "color"]);
  literalAt("text", o.type, "type");
  const x = coordAt(o.x, "x");
  const y = coordAt(o.y, "y");
  const text = stringAt(o.text, "text", 1, 500);
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : undefined;
  return { type: "text", ...(id === undefined ? {} : { id }), x, y, text, ...(color === undefined ? {} : { color }) };
}
export type TextElement = TextInput & { id: string };

function parsePathInput(v: unknown, withId: boolean): PathInput & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "points", "color"] : ["type", "points", "color"]);
  literalAt("path", o.type, "type");
  const points = pointsAt(o.points, "points");
  const color = colorAt(o);
  const id = withId ? idAt(o.id, "id") : undefined;
  return { type: "path", ...(id === undefined ? {} : { id }), points, ...(color === undefined ? {} : { color }) };
}
export type PathElement = PathInput & { id: string };

function parseNoteInput(v: unknown, withId: boolean): NoteInput & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "text", "by", "color", "x", "y", "w", "h"] : ["type", "text", "color", "x", "y", "w", "h", "near"]);
  literalAt("note", o.type, "type");
  const text = stringAt(o.text, "text", 1, 2000);
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return { type: "note", id, text, ...(by === undefined ? {} : { by }), ...(color === undefined ? {} : { color }), x, y, w, h };
  }
  const near = optionalNear(o);
  return { type: "note", text, ...(color === undefined ? {} : { color }), ...optionalSeat(o), ...(near === undefined ? {} : { near }) };
}
export type NoteElement = NoteInput & { id: string; x: number; y: number; w: number; h: number; by?: string };

function parseCardElement(v: unknown, withId: boolean): (CardElementInput | CardElement) & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "title", "step", "card", "fit", "by", "color", "x", "y", "w", "h"] : ["type", "title", "step", "card", "color", "x", "y", "w", "h", "near"]);
  literalAt("card", o.type, "type");
  const title = optString(o, "title", 120);
  const step = has(o, "step") ? stepAt(o.step, "step") : undefined;
  pushPath("card");
  const card = node(withId ? cardSchema : cardInputSchema, o.card);
  popPath();
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const fit = has(o, "fit") ? literalAt(true, o.fit, "fit") : undefined;
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return {
      type: "card",
      id,
      ...(title === undefined ? {} : { title }),
      ...(step === undefined ? {} : { step }),
      card,
      ...(fit === undefined ? {} : { fit }),
      ...(by === undefined ? {} : { by }),
      ...(color === undefined ? {} : { color }),
      x,
      y,
      w,
      h,
    };
  }
  const near = optionalNear(o);
  return { type: "card", ...(title === undefined ? {} : { title }), ...(step === undefined ? {} : { step }), card, ...(color === undefined ? {} : { color }), ...optionalSeat(o), ...(near === undefined ? {} : { near }) };
}
export type CardElement = { type: "card"; id: string; title?: string; step?: number; card: Card; fit?: true; by?: string; color?: Color; x: number; y: number; w: number; h: number };

function parseVisualInput(v: unknown, withId: boolean): (VisualInput | VisualElement) & { id?: string } {
  const o = recordAt(v, null);
  strict(o, withId ? ["type", "id", "title", "step", "html", "css", "fit", "guessed", "by", "color", "x", "y", "w", "h"] : ["type", "title", "step", "html", "css", "color", "x", "y", "w", "h", "near"]);
  literalAt("visual", o.type, "type");
  const title = optString(o, "title", 120);
  const step = has(o, "step") ? stepAt(o.step, "step") : undefined;
  const html = stringAt(o.html, "html", 1, 65_536);
  const css = optString(o, "css", 32_768);
  const color = colorAt(o);
  if (withId) {
    const id = idAt(o.id, "id");
    const fit = has(o, "fit") ? literalAt(true, o.fit, "fit") : undefined;
    const guessed = has(o, "guessed") ? literalAt(true, o.guessed, "guessed") : undefined;
    const by = optString(o, "by", 200);
    const x = coordAt(o.x, "x");
    const y = coordAt(o.y, "y");
    const w = coordAt(o.w, "w", true);
    const h = coordAt(o.h, "h", true);
    return {
      type: "visual",
      id,
      ...(title === undefined ? {} : { title }),
      ...(step === undefined ? {} : { step }),
      html,
      ...(css === undefined ? {} : { css }),
      ...(fit === undefined ? {} : { fit }),
      ...(guessed === undefined ? {} : { guessed }),
      ...(by === undefined ? {} : { by }),
      ...(color === undefined ? {} : { color }),
      x,
      y,
      w,
      h,
    };
  }
  const near = optionalNear(o);
  return { type: "visual", ...(title === undefined ? {} : { title }), ...(step === undefined ? {} : { step }), html, ...(css === undefined ? {} : { css }), ...(color === undefined ? {} : { color }), ...optionalSeat(o), ...(near === undefined ? {} : { near }) };
}
export type VisualElement = { type: "visual"; id: string; title?: string; step?: number; html: string; css?: string; fit?: true; guessed?: true; by?: string; color?: Color; x: number; y: number; w: number; h: number };

export type Element = Box | Arrow | TextElement | PathElement | NoteElement | CardElement | VisualElement;

function parseElementInput(v: unknown): ElementInput {
  const o = recordAt(v, null);
  if (o.type === undefined) fail("type", "is missing");
  switch (o.type) {
    case "box":
      return parseBoxInput(v, false);
    case "arrow":
      return parseArrowInput(v, false);
    case "text":
      return parseTextInput(v, false);
    case "path":
      return parsePathInput(v, false);
    case "note":
      return parseNoteInput(v, false);
    case "card":
      return parseCardElement(v, false) as CardElementInput;
    case "visual":
      return parseVisualInput(v, false) as VisualInput;
    default:
      fail("type", "must be one of: box, arrow, text, path, note, card, visual");
  }
}

function parseElement(v: unknown): Element {
  const o = recordAt(v, null);
  if (o.type === undefined) fail("type", "is missing");
  switch (o.type) {
    case "box":
      return parseBoxInput(v, true) as Box;
    case "arrow":
      return parseArrowInput(v, true) as Arrow;
    case "text":
      return parseTextInput(v, true) as TextElement;
    case "path":
      return parsePathInput(v, true) as PathElement;
    case "note":
      return parseNoteInput(v, true) as NoteElement;
    case "card":
      return parseCardElement(v, true) as CardElement;
    case "visual":
      return parseVisualInput(v, true) as VisualElement;
    default:
      fail("type", "must be one of: box, arrow, text, path, note, card, visual");
  }
}

export const elementInputSchema = schema(parseElementInput);
export const elementSchema = schema(parseElement);

export type Patch = Partial<{
  x: number; y: number; w: number; h: number | null; x1: number; y1: number; x2: number; y2: number;
  from: string | null; to: string | null; label: string; text: string; color: Color; heads: Heads; title: string;
  step: number | null; html: string; css: string; card: CardInput; set: Record<string, unknown>;
}>;

const PATCH_KEYS = ["x", "y", "w", "h", "x1", "y1", "x2", "y2", "from", "to", "label", "text", "color", "heads", "title", "step", "html", "css", "card", "set"];

function parsePatch(v: unknown): Patch {
  const o = recordAt(v, null);
  strict(o, PATCH_KEYS);
  const patch: Patch = {};
  if (has(o, "x")) patch.x = coordAt(o.x, "x");
  if (has(o, "y")) patch.y = coordAt(o.y, "y");
  if (has(o, "w")) patch.w = coordAt(o.w, "w", true);
  if (has(o, "h")) patch.h = o.h === null ? null : coordAt(o.h, "h", true);
  if (has(o, "x1")) patch.x1 = coordAt(o.x1, "x1");
  if (has(o, "y1")) patch.y1 = coordAt(o.y1, "y1");
  if (has(o, "x2")) patch.x2 = coordAt(o.x2, "x2");
  if (has(o, "y2")) patch.y2 = coordAt(o.y2, "y2");
  if (has(o, "from")) patch.from = o.from === null ? null : refAt(o.from, "from");
  if (has(o, "to")) patch.to = o.to === null ? null : refAt(o.to, "to");
  if (has(o, "label")) patch.label = stringAt(o.label, "label", 0, 200);
  if (has(o, "text")) patch.text = stringAt(o.text, "text", 1, 2000);
  if (has(o, "color")) patch.color = enumAt(COLORS, o.color, "color");
  if (has(o, "heads")) patch.heads = enumAt(HEADS, o.heads, "heads");
  if (has(o, "title")) patch.title = stringAt(o.title, "title", 0, 120);
  if (has(o, "step")) patch.step = o.step === null ? null : stepAt(o.step, "step");
  if (has(o, "html")) patch.html = stringAt(o.html, "html", 1, 65_536);
  if (has(o, "css")) patch.css = stringAt(o.css, "css", 0, 32_768);
  if (has(o, "card")) {
    pushPath("card");
    patch.card = node(cardInputSchema, o.card);
    popPath();
  }
  if (has(o, "set")) patch.set = recordAt(o.set, "set");
  return patch;
}

export type AddOp = { op: "add"; element: ElementInput; as?: string };
export type UpdateOp = { op: "update"; id: string; patch: Patch };
export type MoveOp = { op: "move"; id: string; dx: number; dy: number };
export type DeleteOp = { op: "delete"; id: string };
export type ClearOp = { op: "clear" };
export type Op = AddOp | UpdateOp | MoveOp | DeleteOp | ClearOp;

function parseOp(v: unknown): Op {
  const o = recordAt(v, null);
  if (o.op === undefined) fail("op", "is missing");
  switch (o.op) {
    case "add": {
      strict(o, ["op", "element", "as"]);
      pushPath("element");
      const element = node(elementInputSchema, o.element);
      popPath();
      const alias = has(o, "as") ? aliasAt(o.as, "as") : undefined;
      return { op: "add", element, ...(alias === undefined ? {} : { as: alias }) };
    }
    case "update": {
      strict(o, ["op", "id", "patch"]);
      const id = refAt(o.id, "id");
      pushPath("patch");
      const patch = parsePatch(o.patch);
      popPath();
      return { op: "update", id, patch };
    }
    case "move": {
      strict(o, ["op", "id", "dx", "dy"]);
      return { op: "move", id: refAt(o.id, "id"), dx: coordAt(o.dx, "dx"), dy: coordAt(o.dy, "dy") };
    }
    case "delete":
      strict(o, ["op", "id"]);
      return { op: "delete", id: refAt(o.id, "id") };
    case "clear":
      strict(o, ["op"]);
      return { op: "clear" };
    default:
      fail("op", "must be one of: add, update, move, delete, clear");
  }
}

export const opSchema = schema(parseOp);
const opsSchema = arraySchema(opSchema, 1, 500);

export type Doc = { name: string; rev: number; next: number; elements: Element[] };

function parseDoc(v: unknown): Doc {
  const o = recordAt(v, null);
  const name = stringAt(o.name, "name");
  const rev = numberAt(o.rev, "rev", { int: true });
  const next = numberAt(o.next, "next", { int: true });
  const raw = arrayAt(o.elements, "elements");
  pushPath("elements");
  const elements = each(raw, (item) => node(elementSchema, item));
  popPath();
  return { name, rev, next, elements };
}

export const docSchema = schema(parseDoc);

export function emptyDoc(name: string): Doc {
  return { name, rev: 0, next: 1, elements: [] };
}

const PREFIX = { box: "b", arrow: "a", text: "t", path: "p", note: "n", card: "c", visual: "v" } as const;

/** What `update` may set per type. A box with no label yet has no `label`
 * key, so testing the element for the key would silently drop the change. */
const PATCHABLE: Record<Element["type"], readonly string[]> = {
  box: ["x", "y", "w", "h", "label", "color"],
  arrow: ["x1", "y1", "x2", "y2", "label", "color", "heads"],
  text: ["x", "y", "text", "color"],
  path: ["color"],
  note: ["x", "y", "w", "h", "text", "color"],
  card: ["x", "y", "w", "h", "title", "step", "card", "set", "color"],
  visual: ["x", "y", "w", "h", "title", "step", "html", "css", "color"],
};

/** Checks a batch before anything in it runs. Throws one plain message naming the first problem. */
export function parseOps(batch: unknown): Op[] {
  const result = opsSchema.safeParse(batch);
  if (!result.success) throw new Error(plainIssue(result.error));
  return result.data;
}

/** Names the element a document-level range error belongs to. */
function rangeMessage(error: { issues: readonly { path: PropertyKey[]; message: string }[] }, elements: Element[]): string {
  const issue = error.issues[0]!;
  const index = issue.path[1];
  const id = issue.path[0] === "elements" && typeof index === "number" ? elements[index]?.id : undefined;
  const last = issue.path[issue.path.length - 1];
  if (id !== undefined && last === "text") return `${id} is a text; its text holds at most 500 characters. Use a note for more.`;
  if (id !== undefined)
    return `That change would move ${id} past the canvas edge. Coordinates stay between -${WORLD_LIMIT} and ${WORLD_LIMIT}.`;
  return `That change is not valid: ${issue.message}`;
}

/** Gives a note, card or visual the size and the spot its op left out. */
function seated({ near, ...input }: SeatedInput, elements: Element[], find: (reference: string) => Element, by: string | undefined) {
  if ((input.x === undefined) !== (input.y === undefined)) throw new Error('Give both "x" and "y", or neither');
  if (near !== undefined && input.x !== undefined) throw new Error('Give "near", or "x" and "y", not both');
  const usual = input.type === "note" ? NOTE_W : input.type === "card" && isComparing(input.card) ? COMPARE_W : ITEM_W;
  const w = input.w ?? usual;
  const guess = () => {
    if (input.type === "note") return Math.max(NOTE_H, boxHeightForLabel(w, input.text));
    return input.type === "card" ? guessCardHeight(input.card, w) : VISUAL_H;
  };
  const h = input.h ?? guess();
  const at =
    input.x !== undefined && input.y !== undefined
      ? { x: input.x, y: input.y }
      : clearSpot(elements, { w, h }, near && { element: find(near.id), side: near.side ?? "right" });
  const fits = input.type !== "note" && input.h === undefined;
  return { ...input, ...at, w, h, ...(fits ? { fit: true } : {}), ...(fits && input.type === "visual" ? { guessed: true } : {}), ...(by === undefined ? {} : { by }) };
}

/**
 * Applies every op or none. Returns the new doc and the ids of added elements.
 * The batch is checked first, and the result is checked before it is returned, so a bad batch
 * changes nothing: the caller saves only what this returns. `author` is the thread of the agent that
 * sent it, or nothing for the person.
 */
export function applyOps(doc: Doc, batch: Op[], author?: string): { doc: Doc; added: string[] } {
  return applyValidatedOps(doc, parseOps(batch), author);
}

/** Applies ops that already came through parseOps or the page's opSchema. */
export function applyValidatedOps(doc: Doc, ops: Op[], author?: string): { doc: Doc; added: string[] } {
  let elements = doc.elements.map((element) => ({ ...element }));
  let next = doc.next;
  const added: string[] = [];
  // An id only exists after the op runs, so a batch names what it creates.
  const aliases = new Map<string, string>();
  const resolve = (reference: string) => aliases.get(reference) ?? reference;
  const find = (elementId: string) => {
    const element = elements.find((candidate) => candidate.id === elementId);
    if (element === undefined) throw new Error(`no element ${elementId}`);
    return element;
  };
  const assertBlock = (elementId: string | null | undefined) => {
    if (elementId == null) return;
    if (!isBlock(find(elementId))) throw new Error(`${elementId} is not a box, note, card or visual`);
  };
  for (const op of ops) {
    switch (op.op) {
      case "add": {
        // Spread only the keys that are present: an explicit `from: undefined`
        // is not a JSON value and fails the RPC boundary on the way back out.
        const element =
          op.element.type === "arrow"
            ? {
                ...op.element,
                ...(op.element.from === undefined ? {} : { from: resolve(op.element.from) }),
                ...(op.element.to === undefined ? {} : { to: resolve(op.element.to) }),
              }
            : op.element.type === "note" || op.element.type === "card" || op.element.type === "visual"
              ? seated(op.element, elements, (reference) => find(resolve(reference)), author)
              : op.element;
        if (element.type === "arrow") {
          assertBlock(element.from);
          assertBlock(element.to);
          if (element.from !== undefined && element.from === element.to)
            throw new Error("arrow needs two different ends");
        }
        const elementId = `${PREFIX[element.type]}${next++}`;
        if (op.as !== undefined) {
          if (aliases.has(op.as)) throw new Error(`alias "${op.as}" is used twice`);
          aliases.set(op.as, elementId);
        }
        elements.push({ ...element, id: elementId } as Element);
        added.push(elementId);
        break;
      }
      case "update": {
        const element = find(resolve(op.id));
        const { from: rawFrom, to: rawTo, ...rest } = op.patch;
        if (element.type !== "arrow" && (rawFrom !== undefined || rawTo !== undefined))
          throw new Error(`${op.id} is a ${element.type}; only an arrow has "from" and "to"`);
        const from = rawFrom == null ? rawFrom : resolve(rawFrom);
        const to = rawTo == null ? rawTo : resolve(rawTo);
        if (element.type === "arrow") {
          assertBlock(from);
          assertBlock(to);
          if (from === null) delete element.from;
          else if (from !== undefined) element.from = from;
          if (to === null) delete element.to;
          else if (to !== undefined) element.to = to;
          if (element.from !== undefined && element.from === element.to)
            throw new Error("arrow needs two different ends");
        }
        for (const [key, value] of Object.entries(rest)) {
          if (!PATCHABLE[element.type].includes(key))
            throw new Error(`${op.id} is a ${element.type}; it has no "${key}"`);
          if (key !== "set" && !(key === "h" && value === null)) (element as Record<string, unknown>)[key] = value;
        }
        if (element.type === "card" && rest.set !== undefined) element.card = patchCard(element.card, rest.set);
        if (isItem(element)) {
          if (rest.step === null) delete element.step;
          if (rest.h === null) element.fit = true;
          else if (rest.h !== undefined) {
            delete element.fit;
            if (element.type === "visual") delete element.guessed;
          }
        } else if (rest.h === null) throw new Error(`${op.id} is a ${element.type}; its "h" is a number`);
        if (element.type === "note" && rest.h === undefined) element.h = Math.max(element.h, boxHeightForLabel(element.w, element.text));
        break;
      }
      case "move": {
        const element = find(resolve(op.id));
        if (isBound(element)) throw new Error(`${op.id} is attached to a box; move the box instead`);
        const moving = new Set([element, ...(isItem(element) ? marksOn(element, elements) : [])]);
        elements = elements.map((e) => (moving.has(e) ? translated(e, op.dx, op.dy) : e));
        break;
      }
      case "delete": {
        const target = resolve(op.id);
        find(target);
        elements = elements.filter(
          (element) =>
            element.id !== target &&
            !(element.type === "arrow" && (element.from === target || element.to === target)),
        );
        break;
      }
      case "clear":
        elements = [];
        break;
    }
  }
  const result: Doc = { ...doc, rev: doc.rev + 1, next, elements };
  const checked = docSchema.safeParse(result);
  if (!checked.success) throw new Error(rangeMessage(checked.error, elements));
  return { doc: result, added };
}

/** Saves the person's answer on its card. */
export function saveAnswer(doc: Doc, elementId: string, given: Given): Doc {
  const element = doc.elements.find((e) => e.id === elementId);
  if (element?.type !== "card") throw new Error(`${elementId} is not a card`);
  const card = answerCard(element.card, given);
  return { ...doc, rev: doc.rev + 1, elements: doc.elements.map((e) => (e === element ? { ...element, card } : e)) };
}

/** Takes the heights the panel measured. Returns the same doc when none is news. */
export function fitHeights(doc: Doc, sizes: { id: string; h: number }[]): Doc {
  const elements = sizes.reduce((current, size) => {
    const element = current.find((e) => e.id === size.id);
    if (element === undefined || !isItem(element) || element.fit !== true) return current;
    if (element.type === "visual" && element.guessed) {
      const { guessed: _guessed, ...drawn } = element;
      return withHeight(current.map((e) => (e === element ? drawn : e)), size.id, Math.round(size.h));
    }
    return Math.abs(element.h - size.h) < 2 ? current : withHeight(current, size.id, Math.round(size.h));
  }, doc.elements);
  return elements === doc.elements ? doc : { ...doc, rev: doc.rev + 1, elements };
}
